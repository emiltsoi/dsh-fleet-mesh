// dsh-fleet-mesh — turn an inbound envelope into a turn.
//
// PLAN.md §8 step 3. This is the payoff of Step 0's finding: the delivery matrix is
// the harness's own semantics, so this module is small. It chooses a session, picks
// one of three methods the agent already has, and hands over a message.
//
// WHY THE AGENT PATH AND NOT `session/prompt`:
//   * in-process — `ctx.agents` is a plain context service, so there is no token, no
//     loopback request and no Remote layer in the way;
//   * `session/prompt` is a thin wrapper over these very calls (session controller
//     L819-820: mode 'steer' -> agent.steer, else agent.followup);
//   * the one thing the controller adds that we lose is `hasPromptRequest(requestId)`,
//     its replay guard. That is exactly why dedupe lives in policy.mjs instead —
//     on this path it is ours to keep, not the core's.
//
// `createUserMessage` comes from @deepseek-ai/dsh-llm, resolved through the anchored
// `coreModuleUrl` (index.js). It is an ENHANCEMENT, never a requirement: the message handed to
// the agent is schema-complete BEFORE the helper is consulted. That is the fix for seq 9307
// (2026-09-22) — a `user/message` missing `role` persisted silently and then bricked the whole
// session log at restore. See session-corruption-incident-2026-09-22.md.

import { randomUUID } from 'node:crypto';

/** How the peer's message presents itself in my log. */
export function renderPrompt(envelope) {
	// Provenance and the reply expectation, nothing more. A behavioural routing rule —
	// "answer a peer on the mesh, not in the operator's chat" — belongs in the agent's own
	// instructions, not in every message. A transport that rewrites behaviour is a
	// transport nobody can reason about.
	//
	// sessions/1 §A3 (B2): a message sent from a door renders the door beside the sender —
	// `[from_session:<name>]` — so the reply side can READ the name it answers into. A reply
	// copies that value into its own `session` (the sender picks the door it came from). Absent
	// from_session → today's exact header (no extra token).
	const fromTag = envelope.fromSession ? ` [from_session:${envelope.fromSession}]` : '';
	const header = `[mesh from ${envelope.from}${fromTag} · id ${envelope.id} · action ${envelope.action} · reply ${envelope.reply}]`;
	return envelope.body ? `${header}\n${envelope.body}` : header;
}

/**
 * The prompt a coalesced digest arrives as: a digest banner, ONE marker per carried item, then
 * the digest body. The per-item markers are shaped exactly like a normal mesh banner
 * (`[mesh from … · id …]`) so receipt/1 can map every item to the user message the digest became
 * (inbox-scan's `envelopeIdsFromText`); the digest id itself is a synthetic `digest-…` id and
 * has no receipt row (hermes: the digest event has no `_mesh_receipt`).
 */
export function renderDigestPrompt(envelope, items) {
	const list = Array.isArray(items) ? items : [];
	const banner = `[mesh digest from ${envelope.from} · id ${envelope.id} · action info · reply no · ${list.length} item${list.length === 1 ? '' : 's'}]`;
	const markers = list.map((item) => `[mesh from ${envelope.from} · id ${item.id ?? '?'} · action ${item.action ?? 'info'} · reply ${item.reply ?? 'no'}]`);
	return [banner, ...markers, '', envelope.body ?? ''].join('\n');
}

/**
 * Find the agent an inbound envelope belongs to.
 *
 * Resolution order (PLAN.md §7, decided 2026-09-22):
 *   1. an explicit sessionId, resumed when it is not live;
 *   2. otherwise the NEWEST live session whose preset matches.
 *
 * Deliberately not a dedicated mesh session, and deliberately not a pinned id: a
 * mesh message should land in the live conversation, and a pinned id goes stale the
 * moment the session is recreated.
 *
 * ⚠⚠ 2026-12-10 — STEP 2 WAS DELIVERING INTO A SESSION THAT WAS NOT THIS WIFE.
 *
 * `header.agentPreset` is the preset the session was CREATED with. It is not the preset it is
 * RUNNING. The harness records a switch as an `agent-preset/selected` event and does not rewrite
 * the header. Measured on this host:
 *
 *   session-20f4195a  header.agentPreset = lily (created 2026-10-17)
 *                     agent-preset/selected = standard (2026-12-05)   ← running STANDARD
 *   session-6aede46b  header.agentPreset = lily, no selection event    ← actually Lily
 *
 * Both matched `preset === "lily"`, the sort key was `createdAt`, and the standard-mode session was
 * newer — so EVERY inbound mesh message for Lily was delivered, with `delivered: true`, into a
 * session that was not her. Deterministic, not a race: the older session could never win until the
 * other was deleted. Linda's letters to Lily were read by a standard-mode agent.
 *
 * THE DISCRIMINATOR IS `cwd`, not `createdAt`:
 *   - it is stable across a session BRIDGE (a bridged session keeps the seat's working directory);
 *   - it is NOT changed by a preset switch, which is exactly how the two seats differ;
 *   - it is readable from the header we already have, so no new harness API is required.
 * A configured `seatCwd` narrows the candidates; ambiguity is then REPORTED rather than resolved by
 * whichever session happens to be newer.
 *
 * Why not simply pin `sessionId`: pinning breaks the bridge. A bridged wife has a NEW session id, so
 * a pinned id is never live, and the `agents.resume()` branch below would resurrect the PRE-bridge
 * session and deliver there — a guaranteed wrong answer instead of a probabilistic one.
 */
export function normalizeCwd(value) {
	if (typeof value !== 'string' || value === '') return '';
	return value.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * Durable event records for a live agent. The core Session exposes `snapshotEvents()` (and,
 * historically, a `log` array) — that is where `agent-preset/selected` actually lives. Same read
 * the memory plugin's persona gate uses (dsh-lily-memory `sessionRecords`).
 */
function sessionRecords(agent) {
	const session = agent?.session;
	if (!session) return [];
	try {
		if (typeof session.snapshotEvents === 'function') {
			const records = session.snapshotEvents();
			if (Array.isArray(records)) return records;
		}
	} catch {
		/* fall through to the array forms */
	}
	if (Array.isArray(session.log)) return session.log;
	if (Array.isArray(session.events)) return session.events;
	return [];
}

/**
 * THE PRESET THIS SESSION IS ACTUALLY RUNNING — not the one it was created with.
 *
 * ⚠⚠ 2026-12-16: this filter can no longer use the header. `agent-preset-registry: default: lily`
 * means EVERY new session on this host is created with header.agentPreset === "lily" and only
 * later switched — the switch is an `agent-preset/selected` event and the header is NOT rewritten.
 * Measured 2026-12-16: /mesh/health reported sessionsForPreset = 2 while the only other live
 * sessions were the dsh-lead ones (session-08fffa57, session-74a7453b: header lily, selected
 * standard at seq 3). So filter on this, the effective preset; fall back to the header only when
 * there is no selection event (the original Lily seat has none).
 */
export function effectivePresetOf(agent) {
	let preset = agent?.session?.header?.agentPreset;
	for (const record of sessionRecords(agent)) {
		if (String(record?.type ?? '') !== 'agent-preset/selected') continue;
		const selected = record?.data?.agentPreset;
		if (typeof selected === 'string' && selected !== '') preset = selected;
	}
	return typeof preset === 'string' && preset !== '' ? preset : undefined;
}

export async function resolveAgent({ agents, preset, sessionId = null, seatCwd = null }) {
	if (!agents) return { agent: null, reason: 'the agents service is unavailable' };

	if (sessionId) {
		const live = agents.get(sessionId);
		if (live) return { agent: live, reason: 'live session' };
		// WO-20261225-23 belt: a pinned (canonical) session id may be cold after a restart, but a
		// live seat at the same preset+seatCwd may already exist under another id (a bridged
		// session keeps the seat cwd). Prefer that live seat over resurrecting the pre-bridge id;
		// only when NO live seat matches do we resume the pinned canonical session.
		if (typeof agents.list === 'function') {
			let matches = [];
			try {
				matches = agents.list().filter((agent) => effectivePresetOf(agent) === preset);
			} catch {
				matches = [];
			}
			const wanted = normalizeCwd(seatCwd);
			const seat = wanted ? matches.find((agent) => normalizeCwd(agent?.session?.header?.cwd) === wanted) : matches[0];
			if (seat) return { agent: seat, reason: 'live seat session' };
		}
		if (typeof agents.resume === 'function') {
			try {
				const handle = await agents.resume({ sessionId });
				const resumed = handle?.agent ?? handle ?? null;
				if (resumed) return { agent: resumed, reason: 'resumed session' };
			} catch (error) {
				return { agent: null, reason: `resume failed: ${error?.message ?? error}` };
			}
		}
		return { agent: null, reason: `session ${sessionId} is not live and could not be resumed` };
	}

	if (typeof agents.list !== 'function') return { agent: null, reason: 'the agents service has no list()' };

	// The EFFECTIVE preset is the filter. The creation header matches every fresh session on this
	// host (default: lily), so a header filter is not a filter at all any more — see effectivePresetOf.
	const matches = agents.list().filter((agent) => effectivePresetOf(agent) === preset);
	if (matches.length === 0) return { agent: null, reason: `no live session with effective preset "${preset}"` };

	// Narrow by working directory when the config names one. This is the bridge-safe discriminator;
	// see the note above for why `createdAt` is not one.
	let candidates = matches;
	const wanted = normalizeCwd(seatCwd);
	let seatCwdMatched = null;
	if (wanted) {
		const exact = matches.filter((agent) => normalizeCwd(agent?.session?.header?.cwd) === wanted);
		if (exact.length === 0) {
			// ⚠ NEVER FALL BACK OUTSIDE THE SEAT (changed 2026-12-16).
			// The old code kept `candidates = matches` when no candidate matched seatCwd. So the
			// moment my own session was not in the live list — or its cwd was unreadable — the
			// resolver chose the NEWEST header-lily session instead, and that was the dsh-lead
			// session. That is exactly how Zero's reply of 2026-12-16T03:41:54Z landed there.
			// With a configured seatCwd, a message that cannot find the seat is UNDELIVERABLE,
			// not "deliver to whoever happens to be newest".
			return {
				agent: null,
				reason: `no live session with effective preset "${preset}" at seatCwd ${seatCwd} (${matches.length} live match(es) at other cwds — refusing to fall back to a decoy)`,
				ambiguous: false,
				rivalIds: matches.map((a) => a?.session?.header?.id ?? a?.session?.id ?? '(unknown)'),
				seatCwdMatched: false,
			};
		}
		candidates = exact;
		seatCwdMatched = true;
	}

	// ⚠⚠ 2026-12-24 (WO-20261218-2): seatCwd can STILL leave more than one candidate — a DSH host
	// restart restored an old October session at launch-root beside the live conversation. createdAt
	// then picked the newest-CREATED (the restored one, silent since 12-13) over the session that had
	// just taken a message; /mesh/health reported ambiguous:true and chosen = the stale session.
	// When candidates expose durable event times, the live seat is the one in actual use: rank by
	// the latest event time (sessionRecords); createdAt only breaks an exact activity tie. A rival
	// is a real ambiguity only when it is AS RECENT as the chosen one. Candidates with no readable
	// records fall back to the old createdAt order and old ambiguity report (no behaviour change).
	const activity = new Map();
	for (const a of candidates) {
		let latest = null;
		for (const record of sessionRecords(a)) {
			const t = Number(record?.time ?? NaN);
			if (Number.isFinite(t) && t > 0 && (latest === null || t > latest)) latest = t;
		}
		activity.set(a, latest);
	}
	const hasActivity = candidates.some((a) => activity.get(a) !== null);
	if (hasActivity) {
		candidates.sort((a, b) => {
			const ta = activity.get(a) ?? -1;
			const tb = activity.get(b) ?? -1;
			if (ta !== tb) return tb - ta;
			return (b.session.header.createdAt ?? 0) - (a.session.header.createdAt ?? 0);
		});
	} else {
		candidates.sort((a, b) => (b.session.header.createdAt ?? 0) - (a.session.header.createdAt ?? 0));
	}
	const chosen = candidates[0];
	const rivals = candidates.slice(1);
	// With activity evidence a rival is only a real tie when it is as recently active as the chosen
	// one. A stale restored session is named as a rival only if it ties; otherwise it is just stale.
	const ambiguous = rivals.length > 0 && (!hasActivity || (activity.get(rivals[0]) ?? -1) === activity.get(chosen));
	let rivalIds = rivals.map((a) => a.session?.header?.id ?? a.session?.id ?? '(unknown)');
	if (hasActivity && !ambiguous) rivalIds = [];
	const reason = hasActivity
		? `${ambiguous ? `tied among ${candidates.length}` : 'most recently active of'} live sessions with effective preset "${preset}"${wanted ? ` at ${seatCwd}` : ''} (by latest event time)`
		: ambiguous
			? `newest of ${candidates.length} live sessions with effective preset "${preset}"${wanted ? ` at ${seatCwd}` : ''}`
			: `only live session with effective preset "${preset}"`;
	return { agent: chosen, reason, ambiguous, rivalIds, seatCwdMatched };
}

/**
 * Hand one message to one agent through the chosen method.
 *
 * `method` is literally the name of an agent method, so the mapping from policy
 * decision to harness call is one word wide and cannot drift.
 */
export async function deliverToAgent({ agent, mode, envelope, createUserMessage, messageId = null, renderText = null }) {
	const method = agent?.[mode];
	if (typeof method !== 'function') return { ok: false, code: 'no-method', reason: `agent has no ${mode}()` };

	// SCHEMA-COMPLETE BY CONSTRUCTION.
	//
	// `role` and `id` are written HERE rather than left to the helper. This object is validated
	// at RESTORE time, not at append time: the append path trusts and the restore path judges,
	// so one missing field does not fail a write — it fails the whole log, days later.
	//
	// The original defect was exactly this. `createUserMessage` is
	// `(input) => createMessage({ ...input, role: 'user' })` — ONE WORD. Importing the core to
	// obtain that word, and then degrading to an object missing precisely that field, is what
	// broke seq 9307. The helper may now add or normalise; nothing depends on it resolving.
	//
	// `dshfm-` marks an id minted here, so a log reader can tell it apart from `dshctx-`
	// (dsh-context's identity guard) and from a core-minted id.
	const draft = {
		role: 'user',
		// A digest mints its id BEFORE delivery so every carried item can be armed with it: the
		// take (`user/message`) then writes turn_started for all items of the one digest turn.
		id: typeof messageId === 'string' && messageId !== '' ? messageId : `dshfm-${randomUUID()}`,
		content: [{ type: 'text', text: typeof renderText === 'string' ? renderText : renderPrompt(envelope) }],
		// THE PRODUCER-OWNED SOURCE KIND — not the released-V3 wrapper.
		//
		// This was `{ kind: 'plugin', plugin: 'dsh-fleet-mesh' }`, copied from dsh-cron as
		// "the proven plugin-source shape". It is proven for V3 and REFUSED by V4 native
		// admission, whose validator is exactly:
		//
		//   if (!isObject(source) || typeof source.kind !== 'string'
		//       || source.kind.length === 0 || source.kind === 'plugin')
		//     throw new SessionFormatError('format v4 message requires a producer-owned source kind')
		//
		// The failure mode is the one this file's own comment above warns about, and it is
		// worse than a missing `role`: the refusal happens at ADOPTION, so the event is never
		// persisted. A mesh message therefore does not land AND fails the turn that it woke,
		// leaving no trace in the session log to diagnose from.
		//
		// `plugin:<name>` is the kind the V3→V4 converter itself mints for this plugin
		// (`producerKind()`: renamed → same-name → `plugin:${plugin}`), which is why the 16
		// mesh messages already in the log carry it. Writing it here makes the draft
		// schema-complete BY CONSTRUCTION, so nothing depends on a helper normalising it —
		// the same discipline this file already applies to `role` and `id`.
		source: { kind: 'plugin:dsh-fleet-mesh', form: 'mesh-receive' },
	};
	const message = typeof createUserMessage === 'function' ? createUserMessage(draft) : draft;
	method.call(agent, message);
	// receipt/1 (WO-20261216-4): the caller needs the user-message id to record `turn_started`
	// at the take (Q3). Additive: existing callers read only ok/mode.
	return { ok: true, mode, agentId: agent.id, userMessageId: message?.id ?? null };
}
