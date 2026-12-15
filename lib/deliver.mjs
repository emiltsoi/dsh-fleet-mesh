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
	const header = `[mesh from ${envelope.from} · id ${envelope.id} · action ${envelope.action} · reply ${envelope.reply}]`;
	return envelope.body ? `${header}\n${envelope.body}` : header;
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

export async function resolveAgent({ agents, preset, sessionId = null, seatCwd = null }) {
	if (!agents) return { agent: null, reason: 'the agents service is unavailable' };

	if (sessionId) {
		const live = agents.get(sessionId);
		if (live) return { agent: live, reason: 'live session' };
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
	const matches = agents.list().filter((agent) => agent?.session?.header?.agentPreset === preset);
	if (matches.length === 0) return { agent: null, reason: `no live session with preset "${preset}"` };

	// Narrow by working directory when the config names one. This is the bridge-safe discriminator;
	// see the note above for why `createdAt` is not one.
	let candidates = matches;
	const wanted = normalizeCwd(seatCwd);
	if (wanted) {
		const exact = matches.filter((agent) => normalizeCwd(agent?.session?.header?.cwd) === wanted);
		if (exact.length > 0) candidates = exact;
	}

	candidates.sort((a, b) => (b.session.header.createdAt ?? 0) - (a.session.header.createdAt ?? 0));
	const chosen = candidates[0];
	const ambiguous = candidates.length > 1;
	const rivalIds = candidates.slice(1).map((a) => a.session?.header?.id ?? a.session?.id ?? '(unknown)');
	return {
		agent: chosen,
		reason: ambiguous
			? `newest of ${candidates.length} live sessions with preset "${preset}"${wanted ? ` at ${seatCwd}` : ''}`
			: `only live session with preset "${preset}"`,
		ambiguous,
		rivalIds,
		seatCwdMatched: wanted ? candidates !== matches : null,
	};
}

/**
 * Hand one message to one agent through the chosen method.
 *
 * `method` is literally the name of an agent method, so the mapping from policy
 * decision to harness call is one word wide and cannot drift.
 */
export async function deliverToAgent({ agent, mode, envelope, createUserMessage }) {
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
		id: `dshfm-${randomUUID()}`,
		content: [{ type: 'text', text: renderPrompt(envelope) }],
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
	return { ok: true, mode, agentId: agent.id };
}
