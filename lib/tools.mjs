// dsh-fleet-mesh — the agent-facing tools.
//
// Five descriptors in `defineTool`'s own shape ({ name, description, parameters, output,
// execute }) but built WITHOUT importing the core, so this module is testable standalone and
// `index.js` is the only place that touches @deepseek-ai/dsh-tools. That split is deliberate:
// a test that cannot import the plugin is not a test.
//
// The names mirror hermes-mesh exactly, so muscle memory transfers between substrates:
//   mesh_list  mesh_send  mesh_sync  mesh_register  mesh_deregister
//
// Everything here is a thin adapter over libraries that were built and tested first
// (outbound.mjs, peers.mjs, registry.mjs). If a tool needs logic, the logic belongs in the
// library, not here.
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadPrivateKey, publicPemOf, signPayload } from './crypto.mjs';
import { buildSignedRequest, deliverTo } from './outbound.mjs';
import { queryPredecessor } from './receipt-client.mjs';
import { blockDecision, blockRefusal, predecessorView, resolveMaxAgeS } from './receipts.mjs';
import { NAME_RE, aboutParts } from './envelope.mjs';
import { FindingBudgetStore, canonicalPair, hasStandingAnswer, gateFindingSend } from './standing.mjs';
import { listPeers, readPeer } from './peers.mjs';
import { canonicalJson, createRegistry } from './registry.mjs';
import { createMeshStatus } from './status.mjs';
import { doorRefusal, doorlessView } from './doors.mjs';
import { PendingReplyStore } from './pending.mjs';

/** The configured outbound identity: the one agent whose key signs what we send. */
export function selfAgent(settings) {
	const names = Object.keys(settings.agents ?? {});
	const chosen = settings.self && names.includes(settings.self) ? settings.self : names[0];
	if (!chosen) return null;
	return { name: chosen, ...settings.agents[chosen] };
}

/** The pending-reply ledger for one settings object (beside receipts.jsonl by default). */
export function pendingStoreFor(settings) {
	return new PendingReplyStore(
		settings.pendingRepliesFile ?? join(dirname(settings.receiptsFile ?? 'receipts.jsonl'), 'pending-replies.json'),
	);
}

/**
 * The three-valued pending-reply view computed BEFORE a send (hermes 0.1.32):
 * `clear` | `pending` | `unknown`. No agent argument → unknown (the check did not run). Never
 * clear on a failed read. The view object is shared with the caller so an explicit override can
 * echo `overridden: true` on the record it actually wrote.
 */
export function pendingReplyView(settings, agentArg) {
	if (typeof agentArg !== 'string' || agentArg.trim() === '') {
		return { state: 'unknown', peer: '', note: 'no agent argument — pending-reply check did not run' };
	}
	try {
		return pendingStoreFor(settings).check(agentArg);
	} catch (error) {
		return { state: 'unknown', peer: String(agentArg).trim().toLowerCase(), note: `pending-reply check failed: ${error?.message ?? error} — this is NOT a clear` };
	}
}

// mesh_status services: one per settings object so the 45 s roster cache survives tool calls.
const statusServices = new WeakMap();
function statusServiceFor(settings) {
	let svc = statusServices.get(settings);
	if (!svc) {
		svc = createMeshStatus({ settings, self: selfAgent(settings) });
		statusServices.set(settings, svc);
	}
	return svc;
}

/** One registry client per call, wired to the configured signer. */
async function registryFor(settings, self) {
	const privateKey = loadPrivateKey(self.keyPath);
	return createRegistry({
		baseUrl: settings.registryUrl,
		timeoutMs: settings.registryTimeoutMs,
		// PR #4: the signed object is the DOMAIN ENVELOPE
		// {_domain:'mesh-registry/v1', _method, _path, _ts, _nonce, payload} — not the bare
		// registry-field subset. The same canonicalJson applies (compact, recursively sorted),
		// then Ed25519 over those bytes. `registryReplaySigning: 'legacy'` opts back to the
		// old bare-payload signature for a registry that has not taken PR #4 yet.
		replaySigning: settings.registryReplaySigning ?? 'domain',
		signJson: async (signedObject) => signPayload(privateKey, '', Buffer.from(canonicalJson(signedObject), 'utf8')),
	});
}

const text = (t) => [{ type: 'text', text: t }];

/**
 * Build the five tool descriptors.
 * @param settings - normalizeConfig() output
 * @param logger   - (level, message) => void; defaults to silence so tests need no logger
 */
export function createToolDescriptors(settings, logger = () => {}) {
	const descriptors = [
		// ---------------------------------------------------------------- list ----
		{
			name: 'mesh_list',
			description:
				'List the mesh peers this agent can reach. Reads the local identity store — which is the VERIFICATION path: peers verify you from their own copy of that store, so a registry row alone makes you discoverable but not verifiable, and their answer to an unverifiable sender is 401. Needs no registry and never touches the network. Read-only.',
			parameters: {
				reachableOnly: {
					type: 'boolean',
					description: 'Return only peers that are addressable (a receive URL and a public key). Default false.',
				},
			},
			output: {
				schema: {
					type: 'object',
					additionalProperties: false,
					properties: {
						count: { type: 'integer', required: true },
						peers: {
							type: 'array',
							required: true,
							items: {
								type: 'object',
								additionalProperties: true,
								properties: {},
							},
						},
						error: { type: 'string' },
					},
				},
				render: (_args, value) => {
					if (value.error) return text(value.error);
					if (value.count === 0) return text('No peers in the identity store.');
					const lines = value.peers.map((p) => {
						const role = p.role ? ` — ${p.role}` : '';
						const url = p.url ? `\n      ${p.url}` : '\n      (no receive URL — cannot be sent to)';
						return `  ${p.name}${role}${url}`;
					});
					return text(`${value.count} peer(s):\n${lines.join('\n')}`);
				},
			},
			async execute(args = {}) {
				const { peers, error } = await listPeers(settings.fleetRoot);
				if (error) return { count: 0, peers: [], error };
				const filtered = args.reachableOnly ? peers.filter((p) => p.url) : peers;
				return {
					count: filtered.length,
					peers: filtered.map((p) => ({
						name: p.name,
						role: p.role ?? null,
						platform: p.platform ?? null,
						url: p.url ?? null,
						reachable: Boolean(p.url),
						verified: Boolean(p.publicKey),
					})),
				};
			},
		},

		// ---------------------------------------------------------------- send ----
		{
			name: 'mesh_send',
			description:
				'THE LIVE CHANNEL — this starts a turn in the recipient\'s session. It is a prompt, not a notification, and it costs her a turn, so spend it on purpose. Durable mail is NOT this: write a file to your own vault outbox and mesh a short pointer to it instead. "delivered" means her plugin handed it to a session; it does NOT mean she read it — no read receipt exists anywhere in this system. For anything that matters, do both: file the artifact, then send the knock. The envelope is Ed25519-signed and POSTed to her receive endpoint; a failure is reported, never queued silently. sessions/1 doors: a peer whose pre-send receipt answer carries a `doors` roster must be addressed by name — no `session` refuses `door_required`, an unknown name `unknown_door` (nothing_sent: true; the refusal echoes the roster and ready session="<name>" calls; session="main" is always legal). Call mesh_sessions(agent) to see the roster first. Every response carries `pending_reply`: clear | pending {count, oldest, note} | unknown {note}, computed before this send — a reply=yes does not answer itself; pass override_pending=<reason> to record an explicit override.',
			parameters: {
				agent: { type: 'string', required: true, description: 'Recipient peer name, as it appears in mesh_list.' },
				message: { type: 'string', required: true, description: 'The message body.' },
				action: {
					type: 'string',
					enum: ['do', 'info'],
					description: 'do = the recipient should act; info = acknowledgement only (default info).',
				},
				reply: {
					type: 'string',
					enum: ['yes', 'no', 'end'],
					description: 'yes = a reply is wanted; no = none wanted (default); end = terminal, closes the thread.',
				},
				ref: { type: 'string', description: 'The envelope id being replied to, when continuing an existing thread.' },
				// ── standing/1 (WO-20261221-6) ────────────────────────────────────────────────────
				// The three tokens are added ONLY when the peer's pre-send `latest` answer advertises
				// standing/1; sent to a peer that has not implemented it, they are omitted and the
				// message goes out exactly as before (SPEC §A6). A message without these is not a
				// finding; collaboration never counts against the budget.
				about: { type: 'string', description: 'standing/1: the object this message is about — <repo-root-relative path>@<64 lowercase hex sha256 of the exact bytes you read>. Optional.' },
				claim: { type: 'string', description: 'standing/1: a claim id from fleet/registers/claims.jsonl, C-<16 lowercase hex>. Optional pointer.' },
				finding: { type: 'boolean', description: 'standing/1: true = this is a finding-class report; counts against the (pair, path) budget of 2. Omit for anything that is not a finding.' },
				finding_budget_reset: { type: 'string', description: 'standing/1: a WO id (WO-YYYYMMDD-N) for a WO row filed about this path — records the reset, zeroes that key\'s count, and lets the finding send proceed.' },
				// ── sessions/1 (WO-20261222-1 / hermes 0.1.35) ────────────────────────────────────
				session: { type: 'string', description: 'sessions/1: the door to address — a name from the peer\'s roster (mesh_sessions(agent)), or "main" for the default room (always legal). Required when the peer advertises a non-empty `doors` roster; ignored by a doorless peer.' },
				from_session: { type: 'string', description: 'sessions/1: the door THIS message is sent from (the sender\'s own door name). A reply copies the request\'s from_session into its own `session` so the answer lands in the door it came from. Rendered to the recipient as [from_session:<name>].' },
				// ── pending-reply marker (WO-20261215-2 / hermes 0.1.32) ─────────────────────────
				override_pending: { type: 'string', description: 'pending-reply: a non-empty reason records an explicit override in the ledger (append-only) and clears this peer\'s pending reply=yes obligations before sending. Whitespace/empty is not an override. Warns only — never an argument that bypasses any refusal.' },
			},
			output: {
				schema: {
					type: 'object',
					additionalProperties: false,
					properties: {
						state: { type: 'string', required: true, description: 'delivered or error.' },
						status: { type: 'string', required: true },
						message_id: { type: 'string', required: true },
						to: { type: 'string' },
						detail: { type: 'string' },
						// receipt/1 §A7: on an allowed send, the predecessor view; on a refusal the
						// named error object + nothing_sent:true (A8.1).
						predecessor: { type: 'object' },
						nothing_sent: { type: 'boolean' },
						// standing/1 §A4.3: the named finding-budget refusal, echoed top-level too.
						error: { type: 'string' },
						target_agent: { type: 'string' },
						path: { type: 'string' },
						key: { type: 'string' },
						count: { type: 'number' },
						limit: { type: 'number' },
						hint: { type: 'string' },
						// sessions/1: door refusals carry the roster + the bad name; sends carry the door tokens.
						doors: { type: 'array' },
						session: { type: 'string' },
						from_session: { type: 'string' },
						// pending-reply: three-valued view, on EVERY response (clear | pending | unknown).
						pending_reply: { type: 'object' },
					},
				},
				render: (_args, value) =>
					value.state === 'delivered'
						? text(`delivered to ${value.to} (id ${value.message_id})`)
						: text(`NOT delivered to ${value.to ?? '?'}: ${value.detail ?? value.status} (id ${value.message_id})`),
			},
			async execute(args = {}, pendingView = null) {
				const id = randomUUID();
				const self = selfAgent(settings);
				if (!self?.keyPath) {
					return { state: 'error', status: 'not-configured', message_id: id, detail: 'no outbound identity: set agents.<name>.keyPath' };
				}

				// ── argument validation (sessions/1) — BEFORE any pre-send refusal ────────────────
				// The envelope-token alphabet is the door-name grammar: [A-Za-z0-9_.:-]{1,128}.
				// Empty/null is "no token" (unnamed send / default room); anything malformed refuses
				// as an argument error, not as a door answer.
				const rawSession = args.session;
				const rawFromSession = args.from_session;
				if (rawSession !== undefined && rawSession !== null && rawSession !== '' && !(typeof rawSession === 'string' && NAME_RE.test(rawSession))) {
					return { state: 'error', status: 'invalid_session', error: 'invalid_session', message_id: id, to: args.agent, detail: `session must match [A-Za-z0-9_.:-]{1,128}: ${JSON.stringify(rawSession)}`, nothing_sent: true };
				}
				if (rawFromSession !== undefined && rawFromSession !== null && rawFromSession !== '' && !(typeof rawFromSession === 'string' && NAME_RE.test(rawFromSession))) {
					return { state: 'error', status: 'invalid_from_session', error: 'invalid_from_session', message_id: id, to: args.agent, detail: `from_session must match [A-Za-z0-9_.:-]{1,128}: ${JSON.stringify(rawFromSession)}`, nothing_sent: true };
				}
				const session = typeof rawSession === 'string' && rawSession !== '' ? rawSession : null;
				const fromSession = typeof rawFromSession === 'string' && rawFromSession !== '' ? rawFromSession : null;

				const peer = await readPeer(settings.fleetRoot, args.agent);
				if (!peer) {
					return { state: 'error', status: 'unknown-peer', message_id: id, to: args.agent, detail: `"${args.agent}" is not in the identity store` };
				}
				// Only the URL is needed to SEND — the peer's public key is what THEY use to
				// verify us, not the other way round.
				if (!peer.url) {
					return { state: 'error', status: 'unreachable', message_id: id, to: args.agent, detail: `"${args.agent}" has no receive URL` };
				}

				// ── receipt/1 · ONE pre-send `latest` query ────────────────────────────────────────
				// The answer carries the peer's doors roster (sessions/1 §A1) and the standing advert,
				// and is the predecessor for the §A8 block. The door check below is the FIRST refusal
				// (D1): it runs before any predecessor / budget check. `unknown` always passes.
				const key = loadPrivateKey(self.keyPath);
				const answer = await queryPredecessor({
					peerUrl: peer.url,
					targetAgent: peer.name,
					asker: self.name,
					privateKey: key,
				});

				// ── sessions/1 · the door check (§A2) — FIRST pre-send refusal ─────────────────────
				// Peer roster non-empty + no `session` → door_required; an unknown name → unknown_door;
				// `session="main"` is always legal; a doorless / unknown / absent-doors answer never
				// refuses (skew must not block). Both refusals are nothing_sent:true and echo the
				// roster + ready calls.
				const door = doorRefusal(peer.name, session, answer);
				if (door) {
					logger('warn', `mesh_send -> ${peer.name} (${id}) REFUSED: ${door.error}`);
					return {
						state: 'error',
						status: door.error,
						message_id: id,
						to: peer.name,
						detail: JSON.stringify(door),
						...door,
					};
				}

				// ── receipt/1 §A7/A8 — compose-time predecessor check (after the door check) ──────
				// A blocked send sends nothing and returns the named refusal; `unknown` always passes;
				// no bypass argument exists.
				const outgoing = { action: args.action ?? 'info', reply: args.reply ?? 'no', ref: args.ref ?? null };
				const maxAgeS = resolveMaxAgeS(settings.predecessorBlockMaxAgeS ?? 900);
				const decision = blockDecision({ outgoing, predecessor: answer, maxAgeS });
				if (decision.block) {
					const refusal = blockRefusal({ targetAgent: peer.name, predecessor: answer, maxAgeS });
					logger('warn', `mesh_send -> ${peer.name} (${id}) REFUSED: predecessor_unprocessed (${refusal.message_id})`);
					return {
						state: 'error',
						status: 'predecessor_unprocessed',
						message_id: id,
						to: peer.name,
						detail: JSON.stringify(refusal),
						predecessor: refusal,
						nothing_sent: true,
					};
				}
				const check = { allowed: true, predecessor: predecessorView(answer, peer.name), decision, answer };

				// ── standing/1 §A6 carrier + §A4 finding budget ──────────────────────────────────
				// The peer's pre-send `latest` answer is the carrier: only when it advertises
				// standing/1 do the three tokens travel. Absent / unknown / another value → omit
				// them (the message still goes out, unchanged from pre-standing days).
				const wantsStanding = hasStandingAnswer(check.answer);
				const about = wantsStanding && typeof args.about === 'string' && args.about !== '' ? args.about : null;
				const claim = wantsStanding && typeof args.claim === 'string' && args.claim !== '' ? args.claim : null;
				const finding = wantsStanding && (args.finding === true || args.finding === '1' || args.finding === 1);
				const resetArg = typeof args.finding_budget_reset === 'string' && args.finding_budget_reset !== '' ? args.finding_budget_reset : null;
				if (about !== null && !aboutParts(about)) {
					return { state: 'error', status: 'invalid_about', message_id: id, to: peer.name, detail: `about must be <path>@<64 lowercase hex> (no leading /, whitespace or ]): ${JSON.stringify(about)}`, nothing_sent: true };
				}
				if (claim !== null && !/^C-[0-9a-f]{16}$/.test(claim)) {
					return { state: 'error', status: 'invalid_claim', message_id: id, to: peer.name, detail: `claim must match C-[0-9a-f]{16}: ${JSON.stringify(claim)}`, nothing_sent: true };
				}
				const pair = canonicalPair(self.name, peer.name);
				const path = about === null ? null : aboutParts(about).path;
				const budget = new FindingBudgetStore(
					settings.findingBudgetFile ?? join(dirname(settings.receiptsFile ?? 'receipts.jsonl'), 'finding-budget.jsonl'),
				);
				let gate = { allowed: true };
				if (wantsStanding && (finding || resetArg !== null)) {
					gate = gateFindingSend({ budget, targetAgent: peer.name, pair, path, finding, resetWoId: resetArg });
				}
				if (!gate.allowed) {
					if (gate.error === 'invalid_finding_budget_reset') {
						return { state: 'error', status: 'invalid_finding_budget_reset', message_id: id, to: peer.name, error: 'invalid_finding_budget_reset', detail: gate.detail, nothing_sent: true };
					}
					logger('warn', `mesh_send -> ${peer.name} (${id}) REFUSED: finding_budget_exhausted (${gate.refusal.key})`);
					return {
						state: 'error',
						status: 'finding_budget_exhausted',
						message_id: id,
						to: peer.name,
						detail: JSON.stringify(gate.refusal),
						error: gate.refusal.error,
						target_agent: gate.refusal.target_agent,
						path: gate.refusal.path,
						key: gate.refusal.key,
						count: gate.refusal.count,
						limit: gate.refusal.limit,
						hint: gate.refusal.hint,
						nothing_sent: true,
					};
				}

				// ── pending-reply marker: recorded explicit override (hermes 0.1.32) ──────────────
				// Applied only once the send has passed every refusal (argument, door, predecessor,
				// finding budget) — a refused send never records or echoes an override. Non-empty
				// string only: whitespace is NOT an override (no clear; the send still goes on: the
				// marker warns, it never refuses). Echo `overridden` from what applyOverride
				// actually recorded, never from the argument.
				const overrideReason = typeof args.override_pending === 'string' ? args.override_pending.trim() : '';
				if (overrideReason !== '') {
					try {
						const out = await pendingStoreFor(settings).applyOverride(peer.name, overrideReason);
						if (pendingView && typeof pendingView === 'object') pendingView.overridden = Boolean(out.overridden);
					} catch (error) {
						logger('warn', `pending-reply override failed for ${peer.name}: ${error?.message ?? error}`);
					}
				}

				const request = buildSignedRequest({
					privateKey: key,
					from: self.name,
					to: peer.name,
					id,
					action: args.action ?? 'info',
					reply: args.reply ?? 'no',
					ref: args.ref ?? null,
					session,
					fromSession,
					about,
					claim,
					finding: finding ? '1' : null,
					body: args.message,
					wireFormat: settings.wireFormat,
				});
				const result = await deliverTo({ url: peer.url, request, allowLoopback: settings.allowLoopback === true });
				const replyYes = (args.reply ?? 'no') === 'yes';
				const markPending = async (where) => {
					if (!replyYes) return;
					try {
						const marked = await pendingStoreFor(settings).noteSent(id, peer.name, { action: args.action ?? 'info' });
						if (!marked) logger('warn', `pending-reply marker was NOT recorded for ${id} (${where}) — the §Pending-Reply obligation is not on file`);
					} catch (error) {
						logger('warn', `pending-reply marker failed for ${id} (${where}): ${error?.message ?? error}`);
					}
				};
				if (result.ok) {
					logger('info', `mesh_send -> ${peer.name} (${id}) delivered`);
					// §A4.1: a count increments only for a message ACCEPTED for delivery. `ok` is the
					// acceptance receipt/1 uses (the receiver answered 200 delivered). A failed send
					// never reaches this line, so it never counts.
					if (finding) {
						try {
							budget.recordFinding({ pair, path, message_id: id, direction: 'out' });
						} catch (error) {
							logger('warn', `finding budget record failed for ${id}: ${error?.message ?? error}`);
						}
					}
					// pending-reply marker: a delivered reply=yes creates the obligation (the view
					// returned is the PRE-send one, so this send never answers "pending" for itself).
					await markPending('delivered');
					return { state: 'delivered', status: 'delivered', message_id: id, to: peer.name, predecessor: check.predecessor };
				}
				logger('warn', `mesh_send -> ${peer.name} (${id}) failed: ${result.code} ${result.detail ?? ''}`);
				// An UNCONFIRMED delivery (transport error / timeout = `unreachable`) also sets the
				// marker: the message may be out, and a spurious warning is the cheaper error. A
				// hard failure or refusal (401/403/4xx/5xx/busy) does NOT set it.
				if (result.code === 'unreachable') await markPending('unconfirmed');
				return {
					state: 'error',
					status: result.code ?? 'unreachable',
					message_id: id,
					to: peer.name,
					detail: result.detail ?? `peer answered ${result.status ?? 'nothing'}`,
				};
			},
		},

		// ---------------------------------------------------------------- sync ----
		{
			name: 'mesh_sync',
			description:
				'Fetch peer identities from the mesh registry and cache them locally, so this deployment can VERIFY those peers. With no agent, syncs every registered peer. Writes only to this deployment\'s own cache directory, never to a shared store — syncing does not make you visible to anyone else, only them visible to you.',
			parameters: {
				agent: { type: 'string', description: 'One peer name; omit to sync all registered peers.' },
			},
			output: {
				schema: {
					type: 'object',
					additionalProperties: false,
					properties: {
						synced: { type: 'array', required: true, items: { type: 'string' } },
						failed: { type: 'array', required: true, items: { type: 'string' } },
						cacheDir: { type: 'string' },
						detail: { type: 'string' },
					},
				},
				render: (_args, value) =>
					text(
						`synced ${value.synced.length} peer(s)${value.failed.length ? `, ${value.failed.length} failed` : ''}` +
							`${value.cacheDir ? `\n  cached in ${value.cacheDir}` : ''}${value.detail ? `\n  ${value.detail}` : ''}`
					),
			},
			async execute(args = {}) {
				const self = selfAgent(settings);
				if (!self?.keyPath) return { synced: [], failed: [], detail: 'no outbound identity configured' };
				const registry = await registryFor(settings, self);

				const rows = args.agent
					? [(await registry.peer(args.agent)).body]
					: ((await registry.peers()).body?.peers ?? []);

				const synced = [];
				const failed = [];
				await mkdir(settings.cacheDir, { recursive: true });
				for (const row of rows) {
					const name = row?.name ?? row?.peer?.name;
					const peer = row?.peer ?? row;
					if (!name || !peer) {
						failed.push(String(args.agent ?? 'unknown'));
						continue;
					}
					try {
						await writeFile(join(settings.cacheDir, `${name}.json`), JSON.stringify(peer, null, 2), 'utf8');
						synced.push(name);
					} catch (error) {
						failed.push(`${name} (${error?.message ?? error})`);
					}
				}
				if (synced.length === 0 && failed.length === 0) {
					return { synced, failed, detail: 'the registry returned no peers' };
				}
				return { synced, failed, cacheDir: settings.cacheDir };
			},
		},

		// ------------------------------------------------------------ register ----
		{
			name: 'mesh_register',
			description:
				'Publish this agent\'s identity (name, receive URL and Ed25519 public key) to the mesh registry. The registry is DISCOVERY ONLY — it is not on the verification path, so registering here does not by itself let you send or be trusted: peers verify you against their local identity store, and a receiver holding no key for you can only answer 401. Register here AND ensure the row exists in the fleet identity store. The request is signed with this agent\'s own private key.',
			parameters: {
				ttl: { type: 'integer', description: 'Optional row lifetime in seconds.' },
			},
			output: {
				schema: {
					type: 'object',
					additionalProperties: false,
					properties: {
						state: { type: 'string', required: true },
						name: { type: 'string', required: true },
						url: { type: 'string' },
						detail: { type: 'string' },
					},
				},
				render: (_args, value) =>
					text(
						value.state === 'registered'
							? `registered ${value.name} -> ${value.url}`
							: `NOT registered: ${value.detail ?? value.state}`
					),
			},
			async execute(args = {}) {
				const self = selfAgent(settings);
				if (!self?.keyPath) return { state: 'error', name: '-', detail: 'no outbound identity configured' };
				if (!self.url) {
					return { state: 'error', name: self.name, detail: 'no receive URL: set agents.<name>.url' };
				}
				const registry = await registryFor(settings, self);
				const result = await registry.register({
					name: self.name,
					url: self.url,
					public_key: publicPemOf(loadPrivateKey(self.keyPath)),
					role: self.role ?? undefined,
					description: self.description ?? undefined,
					ttl: args.ttl ?? undefined,
				});
				if (result.ok) return { state: 'registered', name: self.name, url: self.url };
				return {
					state: 'error',
					name: self.name,
					url: self.url,
					detail: result.detail ?? result.body?.error ?? `registry answered ${result.status || result.code}`,
				};
			},
		},

		// ---------------------------------------------------------- deregister ----
		{
			name: 'mesh_deregister',
			description: 'Withdraw this agent\'s identity row from the mesh registry.',
			parameters: {
				agent: { type: 'string', description: 'Peer name to withdraw; defaults to this agent.' },
			},
			output: {
				schema: {
					type: 'object',
					additionalProperties: false,
					properties: {
						state: { type: 'string', required: true },
						name: { type: 'string', required: true },
						detail: { type: 'string' },
					},
				},
				render: (_args, value) => text(value.state === 'removed' ? `removed ${value.name} from the registry` : `NOT removed: ${value.detail ?? value.state}`),
			},
			async execute(args = {}) {
				const self = selfAgent(settings);
				if (!self?.keyPath) return { state: 'error', name: args.agent ?? '-', detail: 'no outbound identity configured' };
				const name = args.agent ?? self.name;
				const registry = await registryFor(settings, self);
				const result = await registry.deregister(name);
				if (result.ok) return { state: 'removed', name };
				return { state: 'error', name, detail: result.body?.error ?? `registry answered ${result.status || result.code}` };
			},
		},
		// ---------------------------------------------------------------- status ----
		{
			name: 'mesh_status',
			description:
				"The FAMILY roster's liveness (read-only probe; sends no message). For every registered peer: reach = online (receipt/1 endpoint answered) | no_answer (timeout/refused) | unknown (no receipt path or probe failed), capability flags (protocol, standing), and this seat's own last receipt state toward that peer (my_last_state / my_last_age_s — per-ASKER, not a global busy light; never compare across peers). mesh_health = THIS seat's counters; mesh_status = the FAMILY roster's liveness.",
			parameters: {
				names: {
					type: 'array',
					items: { type: 'string' },
					description: 'Optional subset of agent names to report (default: the whole roster)',
				},
			},
			output: {
				schema: { type: 'object', additionalProperties: true, properties: {} },
				render: (_args, value) => {
					if (!value || !Array.isArray(value.peers)) return text('mesh_status returned no roster');
					const lines = value.peers.map((p) => {
						if (p.reach === 'online') return `  ${p.name}: online (${p.protocol ?? '?'}${p.standing ? ' / ' + p.standing : ''}) — last: ${p.my_last_state ?? 'none'}${p.my_last_age_s !== null && p.my_last_age_s !== undefined ? ` (${p.my_last_age_s}s)` : ''}`;
						return `  ${p.name}: ${p.reach}${p.error ? ` — ${p.error}` : ''}`;
					});
					const sum = value.summary ?? {};
					return text(`${sum.online ?? 0}/${sum.total ?? value.peers.length} online · no_answer ${sum.no_answer ?? 0} · unknown ${sum.unknown ?? 0}${value.cached ? ' · cached' : ''}\n${lines.join('\n')}`);
				},
			},
			async execute(args = {}) {
				return statusServiceFor(settings).buildStatus(args);
			},
		},
		// ------------------------------------------------------------- sessions ----
		{
			name: 'mesh_sessions',
			description:
				"Peek at a peer's sessions/1 doors WITHOUT sending anything (hermes 0.1.35 parity). Asks the peer's signed receipt/1 `latest` answer — the same surface a send reads before every send — and returns {agent, answer, doors, doorless}: answer is the receipt answer state (state | absent | unknown); doorless is true when a present answer carries no doors, false when it carries a roster, and null when the answer is unknown / unreachable (doors: [], error present). Read-only: no message, no delivery, no receipt row. Use it to choose a `session` before composing mesh_send.",
			parameters: {
				agent: { type: 'string', required: true, description: 'The peer to ask, as it appears in mesh_list.' },
			},
			output: {
				// `doorless` is three-valued (true / false / null) — keep the schema permissive rather
				// than pretend a null is a boolean.
				schema: {
					type: 'object',
					additionalProperties: true,
					properties: {
						agent: { type: 'string', required: true },
						answer: { type: 'string', required: true },
						doors: { type: 'array', required: true },
						doorless: { description: 'true = doorless · false = roster · null = unknown/unreachable' },
						error: { type: 'string' },
					},
				},
				render: (_args, value) => {
					if (!value || typeof value !== 'object') return text('mesh_sessions returned nothing');
					if (value.answer !== 'state' && value.answer !== 'absent') {
						return text(`${value.agent}: doors unknown${value.error ? ` — ${value.error}` : ''}`);
					}
					if (value.doorless) return text(`${value.agent}: doorless (no doors; send as today)`);
					const lines = (value.doors ?? []).map((d) => `  ${d.name}${d.default ? ' (default)' : ''}${d.use_when ? ` — ${d.use_when}` : ''}`);
					return text(`${value.agent}: ${value.doors.length} door(s):\n${lines.join('\n')}\n  session="main" is always legal (the default room)`);
				},
			},
			async execute(args = {}) {
				const requested = typeof args?.agent === 'string' ? args.agent.trim() : '';
				if (requested === '') return { agent: '', answer: 'unknown', doors: [], doorless: null, error: "'agent' is required" };
				const self = selfAgent(settings);
				if (!self?.keyPath) return { agent: requested, answer: 'unknown', doors: [], doorless: null, error: 'no outbound identity: set agents.<name>.keyPath' };
				const peer = await readPeer(settings.fleetRoot, requested);
				if (!peer) return { agent: requested, answer: 'unknown', doors: [], doorless: null, error: `"${requested}" is not in the identity store` };
				if (!peer.url) return { agent: peer.name, answer: 'unknown', doors: [], doorless: null, error: `"${peer.name}" has no receive URL` };
				let answer;
				try {
					const key = loadPrivateKey(self.keyPath);
					answer = await queryPredecessor({ peerUrl: peer.url, targetAgent: peer.name, asker: self.name, privateKey: key });
				} catch (error) {
					answer = { answer: 'unknown', reason: `internal: ${error?.message ?? error}` };
				}
				return doorlessView(peer.name, answer);
			},
		},
	];
	// pending-reply view (hermes 0.1.32): computed BEFORE the send, attached to EVERY mesh_send
	// response — clear | pending | unknown. A failed check reads unknown, never clear. The view
	// object is shared with the implementation so an explicit override can echo `overridden`.
	const send = descriptors.find((d) => d.name === 'mesh_send');
	if (send) {
		const impl = send.execute;
		send.execute = async (args = {}) => {
			const view = pendingReplyView(settings, args?.agent);
			let result;
			try {
				result = await impl(args, view);
			} catch (error) {
				result = { state: 'error', status: 'internal', message_id: '', to: args?.agent, detail: String(error?.message ?? error), pending_reply: view };
				return result;
			}
			if (result && typeof result === 'object' && result.pending_reply === undefined) result.pending_reply = view;
			return result;
		};
	}
	return descriptors;
}

/**
 * Register the descriptors with the harness.
 *
 * `defineTool` is a PARAMETER rather than an import, and that is deliberate: the core lives
 * outside this plugin's resolution path under test, so an import here would make the wiring —
 * the one thing a restart depends on — impossible to test. The caller supplies the real one;
 * the tests supply a stub and assert that five tools land and that their disposers work.
 *
 * @returns the disposers, in registration order.
 */
export function registerMeshTools({ tools, defineTool, settings, logger }) {
	if (!tools || typeof tools.register !== 'function') {
		throw new TypeError('registerMeshTools: a tools service with a register() function is required');
	}
	if (typeof defineTool !== 'function') {
		throw new TypeError('registerMeshTools: defineTool is required');
	}
	const disposers = [];
	for (const descriptor of createToolDescriptors(settings, logger)) {
		disposers.push(tools.register(defineTool(descriptor)));
	}
	return disposers;
}
