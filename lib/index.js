// dsh-fleet-mesh — host half.
//
// The DSH substrate's peer in the hermes-mesh fleet. One port, one route, dispatch by
// the envelope's `[to:]` token — the fleet's other substrates bind a port per wife
// because each wife is a separate process; DSH is one process hosting many agents.
//
//   POST /mesh/receive   -> verify, then deliver as a prompt (Ed25519-signed)
//   GET  /mesh/health    -> { status, agents } so a sister can choose now or later
//
// WHY THERE IS NO CSRF GUARD HERE, UNLIKE THE PRESENCE PANEL'S WRITE ROUTE:
//   this endpoint is a server-to-server webhook. A peer's POST carries no
//   `sec-fetch-site` and no browser origin, and the presence plugin's same-origin
//   check would reject every legitimate sister. The authentication is the Ed25519
//   signature over the raw body, plus the replay window and the dedupe set — which
//   is stronger than an origin header, because it is cryptographic.
//
// WHY THIS BINDS ITS OWN LISTENER INSTEAD OF USING THE DSH WEB SERVER:
//   the obvious move is `ctx.webServer.register`, exactly as the presence panel does.
//   It does not work here, and the reason is measured, not assumed:
//     * the harness web server binds 127.0.0.1 ONLY (verified with a local socket
//       query: 127.0.0.1:43129, while the process's other listener is 0.0.0.0:43127,
//       which is the phone-pairing surface, not a route table for plugins);
//     * its host comes from `ctx.webStartup.host ?? '127.0.0.1'`, so it is loopback
//       by configuration, not by accident.
//   A peer's POST would therefore never complete a TCP connection. Widening that
//   server to 0.0.0.0 would expose the ENTIRE web surface — the GUI, the API and the
//   presence panel — to the LAN, which is a much larger act than opening one mesh
//   route. So dsh-fleet-mesh owns its listener and exposes only /mesh/*.
//
// SAFE BY DEFAULT: `host` defaults to 127.0.0.1, so installing this plugin opens
// nothing. Reaching the fleet is a deliberate `host: '0.0.0.0'` in the row's config —
// and even then the real door is the allow list in access.mjs (192.168.0.0/23, which
// IS the 192.168.0.* and 192.168.1.* networks), checked before anything else runs.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, mkdir, appendFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isAllowed, DEFAULT_ALLOW } from './access.mjs';
import { createToolDescriptors, registerMeshTools } from './tools.mjs';
import { parseEnvelope, envelopeProblems, aboutParts } from './envelope.mjs';
import { unwrapJsonWireBody } from './pyjson.mjs';
import { publicKeyFromIdentity, verifyPayload } from './crypto.mjs';
import { defaultPolicy, initialState, decideDelivery, recordDelivery, recordHumanInput, beginTurn, auditLine } from './policy.mjs';
import { resolveAgent, deliverToAgent, effectivePresetOf, renderDigestPrompt } from './deliver.mjs';
import { ReceiptStore, answerReceipt, isoAt, entitlementFor, validateReceiptQuery, RECEIPT_PROTOCOL, resolveMaxAgeS } from './receipts.mjs';
import { verifyReceiptQuery } from './receipt-client.mjs';
import { FindingBudgetStore, canonicalPair, STANDING_PROTOCOL } from './standing.mjs';
import { scanDurableInbox, newInboxMirror, applyInboxSplice, applyInboxStepStart, applyInboxTurnEnd, applyInboxEndSeed, envelopeIdFromText, envelopeIdsFromText, textOfContent } from './inbox-scan.mjs';
import { PendingReplyStore } from './pending.mjs';
import { Coalescer, isUrgent, ARCHIVE_RETRY_MAX, DEFAULT_WINDOW_SECONDS, DEFAULT_MAX_ITEMS, DEFAULT_PREVIEW_CHARS, DEFAULT_SWEEP_SECONDS } from './coalesce.mjs';
import { createSeatAutoResume } from './auto-resume.mjs';

export const name = 'dsh-fleet-mesh';
// `tools` (to expose the mesh_* tools) and `agents` (to deliver an inbound envelope as a
// prompt). Both are DECLARED dependencies, not soft lookups — see the note on the tool
// surface below for why the soft version was worse than useless.
export const inject = ['tools', 'agents'];

const BASE = '/mesh';
const NO_STORE = { 'cache-control': 'no-store' };
const MAX_BODY_BYTES = 256 * 1024;
/** Replay window, matching the fleet's `replay_window_ttl: 300`. */
const REPLAY_WINDOW_MS = 300 * 1000;
/** Peer public keys change rarely; a minute bounds the blast radius of a rotation. */
const KEY_TTL_MS = 60 * 1000;
const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_.-]*$/i;

function log(ctx, level, message) {
	try {
		const logger = ctx?.logger?.[level];
		if (typeof logger === 'function') logger.call(ctx.logger, `[dsh-fleet-mesh] ${message}`);
		else console[level === 'warn' ? 'warn' : 'log'](`[dsh-fleet-mesh] ${message}`);
	} catch {
		/* logging must never break the route */
	}
}

function sendJson(res, code, body) {
	try {
		res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...NO_STORE });
		res.end(JSON.stringify(body));
	} catch {
		/* socket already gone */
	}
}

/** Normalize the `agents:` config map into per-agent settings. */
/**
 * What the agents service is actually holding right now, as the resolver sees it.
 * Purely diagnostic; never throws into a request path.
 */
export function liveAgentSummary(agents) {
	try {
		if (typeof agents?.list !== 'function') return null;
		return agents.list().map((a) => {
			const header = a?.session?.header ?? null;
			return {
				id: header?.id ?? null,
				// EFFECTIVE preset (last agent-preset/selected; header fallback only when no selection
				// event exists). The creation header says "lily" for every fresh session on this host,
				// even when it was switched to standard — reporting the header made a dsh-lead session
				// look like a second lily seat (2026-12-25: session-e7aedb4e, cwd C:\work\dsh).
				preset: effectivePresetOf(a) ?? header?.agentPreset ?? null,
				headerPreset: header?.agentPreset ?? null,
				cwd: header?.cwd ?? null,
				createdAt: header?.createdAt ?? null,
				headerKeys: header ? Object.keys(header) : null,
				sessionKeys: a?.session ? Object.keys(a.session) : null,
			};
		});
	} catch (error) {
		return { error: String(error?.message ?? error) };
	}
}

/** Count live sessions running `preset` by their EFFECTIVE preset (not the creation header). */
export function sessionsForPreset(agents, preset) {
	try {
		if (typeof agents?.list !== 'function') return null;
		return agents.list().filter((a) => effectivePresetOf(a) === preset).length;
	} catch {
		return null;
	}
}

export function normalizeConfig(config = {}) {
	// receipt/1 settings (WO-20261216-4): store + marker beside it + the session-log root the Q4
	// reconciliation reads (the durable inbox IS the pending set).
	const receiptsFile = resolve(
		typeof config?.receiptsFile === 'string' && config.receiptsFile !== ''
			? config.receiptsFile
			: join(process.env.DSH_HOME ?? process.cwd(), 'mesh', 'receipts.jsonl'),
	);
	const receiptFailuresFile = resolve(
		typeof config?.receiptFailuresFile === 'string' && config.receiptFailuresFile !== ''
			? config.receiptFailuresFile
			: join(dirname(receiptsFile), 'receipts-failures.json'),
	);
	const sessionRoot = resolve(
		typeof config?.sessionRoot === 'string' && config.sessionRoot !== ''
			? config.sessionRoot
			: join(process.env.DSH_HOME ?? process.cwd(), 'sessions'),
	);
	// standing/1 §A4 — the (pair, path) finding-budget ledger, beside receipts.jsonl by default.
	// Append-only JSONL; see lib/standing.mjs for the row shapes and the fold.
	const findingBudgetFile = resolve(
		typeof config?.findingBudgetFile === 'string' && config.findingBudgetFile !== ''
			? config.findingBudgetFile
			: join(dirname(receiptsFile), 'finding-budget.jsonl'),
	);
	// Pending-reply marker ledger (hermes 0.1.32 parity): beside receipts.jsonl by default.
	const pendingRepliesFile = resolve(
		typeof config?.pendingRepliesFile === 'string' && config.pendingRepliesFile !== ''
			? config.pendingRepliesFile
			: join(dirname(receiptsFile), 'pending-replies.json'),
	);
	// Inbound coalescing (A2A Volume; hermes 0.1.29 + 0.1.30 parity). Opt-in like hermes; defaults
	// mirror hermes (600 s window, 25 items, 700-char preview, 30 s sweep). A DSH deployment may
	// set enabled:true and window_seconds:120 (the fleet's deployed window). Pending queues are
	// per TARGET AGENT then per peer: `pending/<target>/<encoded-peer>.<sha1-8>.jsonl`.
	const coalRaw = config?.coalesce && typeof config.coalesce === 'object' && !Array.isArray(config.coalesce) ? config.coalesce : {};
	const numOr = (v, d) => {
		if (Number.isFinite(v)) return Number(v);
		if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
		return d;
	};
	const nonNeg = (v, d) => Math.max(0, numOr(v, d));
	const coalWindow = nonNeg(coalRaw.window_seconds ?? coalRaw.windowSeconds, DEFAULT_WINDOW_SECONDS);
	const coalMaxItems = Math.max(1, Math.trunc(numOr(coalRaw.max_items ?? coalRaw.maxItems, DEFAULT_MAX_ITEMS)));
	const coalPreview = Math.max(0, Math.trunc(numOr(coalRaw.preview_chars ?? coalRaw.previewChars, DEFAULT_PREVIEW_CHARS)));
	const coalSweep = Math.max(0.01, nonNeg(coalRaw.sweep_seconds ?? coalRaw.sweepSeconds, DEFAULT_SWEEP_SECONDS));
	const coalDir = resolve(
		typeof coalRaw.dir === 'string' && coalRaw.dir !== '' ? coalRaw.dir : join(dirname(receiptsFile), 'pending'),
	);
	const agents = {};
	const raw = config?.agents && typeof config.agents === 'object' ? config.agents : {};
	for (const [agentName, entry] of Object.entries(raw)) {
		if (!AGENT_NAME_RE.test(agentName)) continue;
		const overrides = {};
		if (Array.isArray(entry?.wake)) overrides.wake = entry.wake.map(String);
		if (Number.isFinite(entry?.maxInjectedPerTurn)) overrides.maxInjectedPerTurn = entry.maxInjectedPerTurn;
		if (Number.isFinite(entry?.wakeBudgetMs)) overrides.wakeBudgetMs = entry.wakeBudgetMs;
		if (Number.isFinite(entry?.runawayLimit)) overrides.runawayLimit = entry.runawayLimit;
		agents[agentName] = {
			preset: typeof entry?.preset === 'string' && entry.preset !== '' ? entry.preset : agentName,
			sessionId: typeof entry?.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : null,
			// ⚠ ADDED 2026-12-16: read at the delivery call site (`agentConfig.seatCwd`) but NEVER
			// copied into the normalized entry — so the narrowing of 2026-12-10 was inert in
			// production. The unit tests passed seatCwd straight to resolveAgent; nothing tested the
			// wiring. Found via /mesh/health resolvePreview: seatCwdMatched null with config set.
			seatCwd: typeof entry?.seatCwd === 'string' && entry.seatCwd !== '' ? entry.seatCwd : null,
			keyPath: typeof entry?.keyPath === 'string' && entry.keyPath !== '' ? entry.keyPath : null,
			// Outbound identity: what we send AS, and the row mesh_register publishes.
			url: typeof entry?.url === 'string' && entry.url !== '' ? entry.url : null,
			role: typeof entry?.role === 'string' && entry.role !== '' ? entry.role : null,
			description: typeof entry?.description === 'string' && entry.description !== '' ? entry.description : null,
			policy: defaultPolicy(overrides),
		};
	}
	// ── WO-20261225-23 (seat auto-resume + belt) ─────────────────────────────────────────────
	// sessionIdOverride is the canonical seat's session id: applied to the self (or sole) agent
	// when its entry has no explicit sessionId, so a first inbound mesh/Telegram envelope can
	// `agents.resume({sessionId})` a cold seat ("the belt"). The auto-resume supervisor uses it too.
	const sessionIdOverride =
		typeof config?.sessionIdOverride === 'string' && config.sessionIdOverride.trim() !== '' ? config.sessionIdOverride.trim() : null;
	if (sessionIdOverride) {
		const names = Object.keys(agents);
		const overrideFor = typeof config?.self === 'string' && agents[config.self] ? config.self : names.length === 1 ? names[0] : null;
		if (overrideFor && !agents[overrideFor].sessionId) agents[overrideFor].sessionId = sessionIdOverride;
	}
	const fleetRoot =
		(typeof config?.fleetRoot === 'string' && config.fleetRoot.trim() !== '' && config.fleetRoot) ||
		process.env.MESH_FLEET_ROOT ||
		'X:\\.hermes\\fleet\\mesh\\agents';
	return {
		agents,
		fleetRoot: resolve(fleetRoot),
		publicBaseUrl: typeof config?.publicBaseUrl === 'string' ? config.publicBaseUrl : null,
		maxBodyBytes: Number.isFinite(config?.maxBodyBytes) ? config.maxBodyBytes : MAX_BODY_BYTES,
		// Which wire body this deployment SENDS. `json` is the fleet's canonical default
		// (session_relay.py `wire_format="json"`), wrapping the envelope as `{"from":…,"text":…}`.
		// `raw` is the legacy shape, kept as an escape hatch and for talking to an older peer
		// that cannot parse the wrap. RECEIVING is unaffected: both forms are always accepted,
		// so this can be flipped without stranding anyone mid-conversation.
		wireFormat: config?.wireFormat === 'raw' ? 'raw' : 'json',
		replayWindowMs: Number.isFinite(config?.replayWindowMs) ? config.replayWindowMs : REPLAY_WINDOW_MS,
		// PR #4 finding 1 (SSRF): explicit opt-in for loopback / RFC1918 / link-local targets.
		// Default false — literal private/loopback/IMDS targets are refused, never auto-allowed.
		// The LAN mesh deployment sets this true. It has NOTHING to do with TLS verification:
		// Node fetch always verifies TLS and there is no allowLoopback→CERT_NONE coupling here.
		allowLoopback: config?.allowLoopback === true,
		// ── WO-20261225-23: seat auto-resume / sessionIdOverride belt ──────────────────────────
		sessionIdOverride,
		autoResume: {
			// Explicit true, or implied when sessionIdOverride is configured (autoResume:false opts out).
			enabled: config?.autoResume === true || (config?.autoResume !== false && sessionIdOverride !== null),
			pollMs: Math.max(50, numOr(config?.autoResumePollMs, 2000)),
			attemptEveryMs: Math.max(0, numOr(config?.autoResumeAttemptEveryMs, 5000)),
			windowMs: Math.max(0, numOr(config?.autoResumeWindowMs, 180000)),
		},
		// Named in the "unreachable" reply so a sender is told where to write instead of
		// retrying into a void. Deployment-specific (a vault path, a mailbox, a relay),
		// so it ships unset and the field is simply omitted until one is configured.
		durableRoute: typeof config?.durableRoute === 'string' && config.durableRoute !== '' ? config.durableRoute : null,
		// ⚠ REFUSAL LEDGER — ADDED 2026-10-27, and it closes a loss class rather than one bug.
		//
		// The inbox is a projection over `agent/inbox/spliced` session events, so a REFUSED envelope
		// produces no event and therefore leaves NO RECORD ANYWHERE ON THIS SIDE. The sender is told
		// (429 / 401 / 403) and may have tried and given up; I cannot see that it ever existed. That is
		// what Zero called "silently lossy at exactly the boundary where it matters" — from the
		// RECEIVER's side, not the sender's.
		//
		// With this, every envelope that does not land leaves one JSONL line here: when, from, id,
		// code, reason. It cannot recover a message, but it makes the loss VISIBLE and auditable, which
		// is the difference between a rail that is lossy and one that is silently lossy.
		refusalLog: resolve(
			typeof config?.refusalLog === 'string' && config.refusalLog !== ''
				? config.refusalLog
				: join(process.env.DSH_HOME ?? process.cwd(), 'mesh', 'refusals.log'),
		),
		// ⚠ DELIVERY-RESOLUTION LEDGER — ADDED 2026-12-16, after a reply addressed to Lily landed in
		// the dsh-lead session. ctx.logger has NO SINK on this harness (harness.log died 2026-09-25
		// when the desktop app removed its writer), so the `mesh address AMBIGUOUS` warning this
		// plugin emits was invisible. One JSONL line per inbound delivery, carrying the whole
		// candidate set as the service reported it: id, preset, cwd, createdAt, header keys.
		deliveryLog: resolve(
			typeof config?.deliveryLog === 'string' && config.deliveryLog !== ''
				? config.deliveryLog
				: join(process.env.DSH_HOME ?? process.cwd(), 'mesh', 'deliveries.log'),
		),
		// Which configured agent signs what we send and registers us. Null = the only (or
		// first) entry in the map, which is right for a single-agent deployment.
		self: typeof config?.self === 'string' && config.self !== '' ? config.self : null,
		// The registry's own default bind is 127.0.0.1:8646, so that is the honest default.
		registryUrl: typeof config?.registryUrl === 'string' && config.registryUrl !== '' ? config.registryUrl : 'http://127.0.0.1:8646',
		registryTimeoutMs: Number.isFinite(config?.registryTimeoutMs) ? config.registryTimeoutMs : 5000,
		// PR #4 (WO-20261226-14): registry mutations are signed over the domain-separated
		// replay envelope with X-Mesh-Timestamp + X-Mesh-Nonce. `'legacy'` is the opt-out for
		// a registry that predates PR #4 (bare-payload signature, no replay headers).
		registryReplaySigning: config?.registryReplaySigning === 'legacy' ? 'legacy' : 'domain',
		// mesh_sync's cache: this deployment's OWN directory, never a shared store.
		cacheDir: resolve(
			typeof config?.cacheDir === 'string' && config.cacheDir !== ''
				? config.cacheDir
				: join(process.env.DSH_HOME ?? process.cwd(), 'mesh', 'peers')
		),
		// The source-address door. Node cannot bind a subnet, so the listener may sit on
		// 0.0.0.0 while only these networks are served at all.
		allow: Array.isArray(config?.allow) && config.allow.length > 0 ? config.allow.map(String) : DEFAULT_ALLOW,
		// ── receipt/1 (WO-20261216-4, 2026-12-18) ─────────────────────────────────────────────
		receiptsFile,
		receiptFailuresFile,
		findingBudgetFile,
		pendingRepliesFile,
		coalesce: {
			enabled: coalRaw.enabled === true,
			window_seconds: coalWindow,
			max_items: coalMaxItems,
			preview_chars: coalPreview,
			sweep_seconds: coalSweep,
			dir: coalDir,
		},
		sessionRoot,
		receiptRatePerMinute: Number.isFinite(config?.receiptRatePerMinute) ? config.receiptRatePerMinute : 60,
		predecessorBlockMaxAgeS: resolveMaxAgeS(config?.predecessorBlockMaxAgeS),
		// Safe by default: loopback only. `0.0.0.0` is a deliberate act by the owner.
		host: typeof config?.host === 'string' && config.host !== '' ? config.host : '127.0.0.1',
		port: Number.isFinite(config?.port) ? config.port : 8760,
	};
}

/**
 * Resolve a core package specifier to an importable URL.
 *
 * A `link:`ed plugin resolves from its REALPATH, so it lives outside the profile's node_modules
 * tree: from `harness\plugins\dsh-fleet-mesh` Node walks up through `harness\plugins` and
 * `harness` and never reaches `harness\profiles`, where the core actually is. A normally
 * installed plugin sits under `profiles\web\node_modules\<name>` and its walk-up does reach
 * `profiles\node_modules` — which is why every other plugin in this profile can import the core
 * and this one could not.
 *
 * So: try the ordinary specifier first (correct wherever the plugin is installed normally), then
 * resolve it from the profile tree. Returns null when neither path reaches the package.
 */
function coreModuleUrl(spec) {
	try {
		return import.meta.resolve(spec);
	} catch {
		/* fall through to the anchored path */
	}
	const home = process.env.DSH_HOME;
	if (!home) return null;
	try {
		// Anchoring the require inside the profile's own directory makes the walk reach
		// `profiles\node_modules`, where the core is hoisted.
		const anchor = join(home, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json');
		return pathToFileURL(createRequire(anchor).resolve(spec)).href;
	} catch {
		return null;
	}
}

/** Resolve the harness's `defineTool`. */
async function loadDefineTool() {
	const url = coreModuleUrl('@deepseek-ai/dsh-tools');
	if (url === null) throw new Error('@deepseek-ai/dsh-tools is not resolvable from this plugin or the profile tree');
	const module = await import(url);
	if (typeof module?.defineTool !== 'function') throw new Error('@deepseek-ai/dsh-tools exports no defineTool');
	return module.defineTool;
}

/** Read a request body with a hard ceiling, so a hostile peer cannot buffer us out. */
function readBody(req, limit) {
	return new Promise((resolvePromise, reject) => {
		const chunks = [];
		let size = 0;
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error('body too large'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolvePromise(Buffer.concat(chunks)));
		req.on('error', reject);
	});
}

/**
 * Build the request handler. Exported so the smoke suite exercises the real code
 * path without opening a socket.
 */
export function createMeshHandler(ctx, settings) {
	const states = new Map();
	const keyCache = new Map();

	// ── receipt/1 runtime (WO-20261216-4; docs/RECEIPT-1-DESIGN.md @ 74b4476) ───────────────────
	const receipts = new ReceiptStore({ file: settings.receiptsFile, failuresFile: settings.receiptFailuresFile });
	// standing/1 (WO-20261221-6) — the (pair, path) finding budget ledger. Outbound rows are written
	// by the sender gate (tools.mjs / mesh-send.mjs); inbound rows by the receive route on acceptance.
	const findingBudget = new FindingBudgetStore(
		settings.findingBudgetFile ?? join(dirname(settings.receiptsFile ?? 'receipts.jsonl'), 'finding-budget.jsonl'),
	);
	// pending-reply marker ledger (hermes 0.1.32): cleared by ref / reply=end on inbound, set by
	// mesh_send on delivered (or unconfirmed) reply=yes, overridden explicitly. Never refuses.
	const pendingReplies = new PendingReplyStore(
		settings.pendingRepliesFile ?? join(dirname(settings.receiptsFile ?? 'receipts.jsonl'), 'pending-replies.json'),
		{ logger: (message) => log(ctx, 'warn', message) },
	);
	// Inbound coalescing (opt-in): one Coalescer per TARGET AGENT (hermes's root is per agent too),
	// then one pending file per peer inside it. Archive-copy degradation is in memory, per
	// target+peer, exactly like hermes's `_archive_degraded`.
	const coalescers = new Map();
	if (settings.coalesce?.enabled) {
		for (const agentName of Object.keys(settings.agents)) {
			coalescers.set(
				agentName,
				new Coalescer(join(settings.coalesce.dir, agentName), {
					windowSeconds: settings.coalesce.window_seconds,
					maxItems: settings.coalesce.max_items,
					previewChars: settings.coalesce.preview_chars,
					logger: { warn: (message) => log(ctx, 'warn', message) },
				}),
			);
		}
	}
	const archiveDegraded = new Map(); // `${target}\0${peer}` → {n, attempts}
	const flushChains = new Map(); // `${target}\0${peer}` → Promise (serialises flushes per peer)
	const receiptRate = new Map(); // authenticated asker → [ms] sliding window (60/min, after auth)
	const receiptState = {
		awaiting: new Map(), // envelope id → {userMessageId, targetAgent, sender, ref, reply}
		spliced: new Map(), // envelope id → {sessionId, removedObserved}
		taken: new Map(), // envelope id → {sessionId, turn}
		attrib: new Map(), // `${sessionId}#${turn}` → Set<envelope id>
		lastTurn: new Map(), // sessionId → turn number of the last turn/start
		inbox: new Map(), // sessionId → mirror of the DSH inbox projection (queues + claim)
		opened: new Map(), // sessionId → entries a step/start opened but no user/message ever took
	};
	// The fallback must still mint a VALID user message — the bare identity it
	// replaced persisted a user/message with no role at all, which the
	// restore-time validator rejects, bricking the session on its next load
	// (seq 9307, 2026-09-22). `dshfm-` marks fallback-minted ids in the log.
	let createUserMessage = (message) => ({ ...message, role: 'user', id: message?.id ?? `dshfm-${randomUUID()}` });
	let llmResolved = false;

	/** Resolve the message helper once, with the same fallback dsh-cron uses. */
	async function messageHelper() {
		if (llmResolved) return createUserMessage;
		llmResolved = true;
		const url = coreModuleUrl('@deepseek-ai/dsh-llm');
		if (url === null) {
			log(ctx, 'warn', '@deepseek-ai/dsh-llm is not resolvable from this plugin or the profile tree, using the fallback');
			return createUserMessage;
		}
		try {
			const mod = await import(url);
			if (typeof mod?.createUserMessage === 'function') createUserMessage = mod.createUserMessage;
		} catch (error) {
			log(ctx, 'warn', `@deepseek-ai/dsh-llm failed to load, using the fallback: ${error?.message ?? error}`);
		}
		return createUserMessage;
	}

	/** A peer's public key from the fleet identity store, cached briefly. */
	async function peerPublicKey(from) {
		if (!AGENT_NAME_RE.test(from)) return null; // path-traversal guard before any join
		const cached = keyCache.get(from);
		const now = Date.now();
		if (cached && now - cached.at < KEY_TTL_MS) return cached.pem;
		try {
			const text = await readFile(join(settings.fleetRoot, from, 'identity.yaml'), 'utf8');
			const pem = publicKeyFromIdentity(text);
			if (pem) {
				keyCache.set(from, { pem, at: now });
				return pem;
			}
			return null;
		} catch {
			return null; // an unknown sender is a 401, never a crash
		}
	}

	// ── inbound coalescing runtime (hermes 0.1.29 + 0.1.30 parity) ─────────────────────────────
	//
	// Pending rows are stored at intake; a digest is composed from the first `max_items` rows
	// (oldest first) once the oldest item's age passes `window_seconds` (sweep tick), or when an
	// URGENT envelope from that peer arrives (flush first, then deliver urgent). `take()` runs
	// only AFTER the digest was handed to the agent — so a failed delivery leaves every row on
	// disk. Like hermes, a failed archive COPY degrades the marker to `full_text=unavailable` and
	// leaves the rows pending for a copy-only retry, bounded by ARCHIVE_RETRY_MAX; past the bound
	// ONE final digest marked `full_text=lost` is delivered and the rows are taken.
	const flushKey = (target, peer) => `${target}\u0000${peer}`;

	/** Serialise flushes per (target, peer): the tick and the urgent path can never interleave. */
	function queueFlush(target, peer) {
		const key = flushKey(target, peer);
		const prev = flushChains.get(key) ?? Promise.resolve();
		const next = prev.catch(() => {}).then(() => flushCoalesced(target, peer));
		flushChains.set(key, next);
		next
			.finally(() => {
				if (flushChains.get(key) === next) flushChains.delete(key);
			})
			.catch(() => {});
		return next;
	}

	/** Deliver one peer's pending batch for `target` as ONE digest turn. Never throws. */
	async function flushCoalesced(target, peer) {
		const coal = coalescers.get(target);
		const agentConfig = settings.agents[target];
		if (!coal || !agentConfig) return false;
		const key = flushKey(target, peer);
		try {
			const nowMs = Date.now();
			const degraded = archiveDegraded.get(key);
			let abandoned = false;
			let limit = null;
			if (degraded) {
				degraded.attempts += 1;
				if (degraded.attempts <= ARCHIVE_RETRY_MAX) {
					try {
						coal.archiveBatch(peer, { limit: degraded.n });
					} catch (error) {
						log(ctx, 'warn', `coalesce: archive retry for ${peer} failed (${error?.message ?? error}) — nothing delivered this tick`);
						return false;
					}
					try {
						coal.take(peer, degraded.n);
					} catch (error) {
						log(ctx, 'warn', `coalesce: archive retry take for ${peer} failed (${error?.message ?? error})`);
						return false;
					}
					archiveDegraded.delete(key);
					log(ctx, 'info', `coalesce: archive retry ok for ${peer} -> ${target} (${degraded.n} rows copied and taken; no new digest)`);
					return true;
				}
				abandoned = true;
				limit = degraded.n;
			}
			let archiveOk = true;
			let locator = null;
			if (!abandoned) {
				try {
					locator = coal.archiveBatch(peer);
				} catch (error) {
					archiveOk = false;
					log(ctx, 'warn', `coalesce: archive copy for ${peer} failed (${error?.message ?? error}); digest will mark truncated items full_text=unavailable`);
				}
			}
			let built;
			try {
				built = coal.buildDigest(peer, { archived: archiveOk, limit, abandoned, locator });
			} catch (error) {
				log(ctx, 'warn', `coalesce: could not build digest for ${peer} (${error?.message ?? error})`);
				return false;
			}
			const body = built?.body ?? null;
			const taken = Array.isArray(built?.taken) ? built.taken : [];
			if (!body || taken.length === 0) {
				if (abandoned) archiveDegraded.delete(key);
				return false;
			}
			const safePeer = String(peer).replace(/[^A-Za-z0-9._-]/g, '_');
			const digestId = `digest-${Date.now()}-${safePeer}-${randomUUID().slice(0, 8)}`;
			const digestEnvelope = { from: peer, to: target, id: digestId, action: 'info', reply: 'no', ref: null, session: null, fromSession: null, body };
			const state = states.get(target) ?? initialState(nowMs);
			// DSH's own delivery policy still chooses the method for this ONE digest turn: a
			// wake-listed peer opening a new thread → followup (a turn); otherwise inject. If the
			// policy refuses (cap/runaway), the rows stay on disk — nothing is dropped, retry later.
			const decision = decideDelivery({ policy: agentConfig.policy, envelope: digestEnvelope, state, now: nowMs });
			if (decision.mode === 'refuse') {
				log(ctx, 'warn', `coalesce: digest for ${peer} -> ${target} deferred: ${decision.code} (${decision.reason}); pending rows stay on disk`);
				return false;
			}
			const resolved = await resolveAgent({
				agents: ctx.agents,
				preset: agentConfig.preset,
				sessionId: agentConfig.sessionId,
				seatCwd: agentConfig.seatCwd ?? null,
			});
			if (!resolved.agent) {
				log(ctx, 'warn', `coalesce: digest for ${peer} -> ${target} not delivered (${resolved.reason}); pending rows stay on disk`);
				return false;
			}
			if (typeof resolved.agent?.[decision.mode] !== 'function') {
				log(ctx, 'warn', `coalesce: digest for ${peer} -> ${target} not delivered (agent has no ${decision.mode}()); pending rows stay on disk`);
				return false;
			}
			const helper = await messageHelper();
			const digestMessageId = `dshfm-${randomUUID()}`;
			// ARM BEFORE delivery: the digest prompt carries one marker per item, so the take
			// (user/message carrying digestMessageId) writes turn_started for EVERY item of the turn,
			// and turn/end writes turn_completed/aborted for every item. A digest is ONE turn and one
			// user message, but N receipt message ids (hermes parity).
			const armed = [];
			for (const item of taken) {
				const envId = typeof item?.id === 'string' && item.id !== '' ? item.id : null;
				if (!envId) continue;
				receiptState.awaiting.set(envId, {
					userMessageId: digestMessageId,
					targetAgent: target,
					sender: peer,
					ref: item.ref ?? null,
					reply: item.reply ?? 'no',
					kind: item.kind ?? 'message',
				});
				armed.push(envId);
			}
			let result;
			try {
				result = await deliverToAgent({
					agent: resolved.agent,
					mode: decision.mode,
					envelope: digestEnvelope,
					createUserMessage: helper,
					messageId: digestMessageId,
					renderText: renderDigestPrompt(digestEnvelope, taken),
				});
			} catch (error) {
				for (const envId of armed) {
					const a = receiptState.awaiting.get(envId);
					if (a && a.userMessageId === digestMessageId) receiptState.awaiting.delete(envId);
				}
				log(ctx, 'warn', `coalesce: digest delivery for ${peer} -> ${target} failed (${error?.message ?? error}); pending rows stay on disk`);
				return false;
			}
			if (!result?.ok) {
				for (const envId of armed) {
					const a = receiptState.awaiting.get(envId);
					if (a && a.userMessageId === digestMessageId) receiptState.awaiting.delete(envId);
				}
				log(ctx, 'warn', `coalesce: digest delivery for ${peer} -> ${target} failed (${result?.reason ?? 'not ok'}); pending rows stay on disk`);
				return false;
			}
			if (resolved.ambiguous) {
				log(ctx, 'warn', `coalesce digest address AMBIGUOUS for "${target}": ${resolved.reason}; chose ${resolved.agent?.session?.header?.id ?? '(unknown)'}`);
			}
			// Re-read state after delivery: the synchronous session events (turn/start, take, human
			// input, …) may have advanced it while deliverToAgent was running.
			states.set(target, recordDelivery(states.get(target) ?? state, { envelope: digestEnvelope, mode: decision.mode, now: nowMs, reason: 'coalesced digest (one turn)' }));
			// take() AFTER delivery. A take failure leaves rows on disk → at-least-once (duplicate
			// visible) rather than silent loss. A failed archive copy was already marked on the
			// digest; rows stay for the copy-only retry and take.
			try {
				if (abandoned) {
					coal.take(peer, taken.length);
					archiveDegraded.delete(key);
				} else if (archiveOk) {
					coal.take(peer, taken.length);
				} else {
					archiveDegraded.set(key, { n: taken.length, attempts: 0 });
				}
			} catch (error) {
				log(ctx, 'warn', `coalesce: take after digest for ${peer} failed (${error?.message ?? error}); rows stay on disk (at-least-once)`);
			}
			log(ctx, 'info', `coalesce: digest target=${target} from=${peer} items=${taken.length} mode=${decision.mode}${abandoned ? ' abandoned=true' : ''} (one turn, oldest first)`);
			return true;
		} catch (error) {
			log(ctx, 'warn', `coalesce: flush for ${peer} -> ${target} failed (${error?.message ?? error})`);
			return false;
		}
	}

	/** One sweep: every target's peers whose oldest pending item is past the window. */
	async function flushDue() {
		const now = Date.now() / 1000;
		let delivered = 0;
		for (const [target, coal] of coalescers) {
			let duePeers = [];
			try {
				duePeers = coal.due(now);
			} catch (error) {
				log(ctx, 'warn', `coalesce: due() scan failed for ${target} (${error?.message ?? error})`);
				continue;
			}
			for (const peer of duePeers) {
				try {
					if (await queueFlush(target, peer)) delivered += 1;
				} catch (error) {
					log(ctx, 'warn', `coalesce: flush failed for ${peer} -> ${target} (${error?.message ?? error})`);
				}
			}
		}
		return delivered;
	}

	let sweepTimer = null;
	if (coalescers.size > 0) {
		const ms = Math.max(10, Math.round((settings.coalesce.sweep_seconds ?? DEFAULT_SWEEP_SECONDS) * 1000));
		sweepTimer = setInterval(() => {
			flushDue().catch((error) => log(ctx, 'warn', `coalesce: flush loop error: ${error?.message ?? error}`));
		}, ms);
		sweepTimer.unref?.();
	}

	async function receive(req, res) {
		const now = Date.now();
		let raw;
		try {
			raw = await readBody(req, settings.maxBodyBytes);
		} catch (error) {
			return sendJson(res, 413, { status: 'bad request', reason: String(error?.message ?? error) });
		}

		// TWO INBOUND FORMS, ONE VERIFICATION. The canonical wire body is the fleet's json wrap
		// (`{"from": …, "text": …}`); a bare envelope is the legacy `raw` form — which this plugin
		// itself emitted until 0.2.5, and which the fleet still accepts. Both are parsed here, and
		// BOTH are verified against the raw received bytes below. The form decides what to PARSE,
		// never what to trust.
		const asText = raw.toString('utf8');
		const wire = unwrapJsonWireBody(asText);
		const envelope = parseEnvelope(wire ? wire.text : asText);
		// A 400 that logs nothing is undiagnosable — in a test and, worse, in production. Each
		// refusal names what was wrong and, where it is known, who sent it.
		if (!envelope) {
			log(ctx, 'warn', `bad request: no mesh envelope in ${wire ? 'the wrapped text' : 'the raw body'} (${raw.length} bytes)`);
			return sendJson(res, 400, { status: 'bad request' });
		}
		const problems = envelopeProblems(envelope);
		if (problems.length > 0) {
			log(ctx, 'warn', `bad request from "${envelope.from}": ${problems.join(', ')}`);
			return sendJson(res, 400, { status: 'bad request', fields: problems });
		}

		// The wire `from` and the envelope's `[from:]` must agree: one of them is the
		// key we look up, the other is what the recipient believes. Divergence is
		// either a bug or an attack, and neither should be resolved by guessing.
		// Only the wrapped form carries a separate `from` to compare.
		if (wire && wire.from !== envelope.from) return sendJson(res, 401, { status: 'unauthorized' });

		if (envelope.to !== '*' && !(envelope.to in settings.agents)) {
			await logRefusal(ctx, { now, from: envelope.from, to: envelope.to, id: envelope.id, code: 'no-such-recipient' });
			return sendJson(res, 404, { status: 'no such recipient', to: envelope.to });
		}

		const publicKey = await peerPublicKey(envelope.from);
		if (!publicKey) {
			log(ctx, 'warn', `unauthorized: no cached public key for "${envelope.from}"`);
			// ⚠ THE IRIS CASE, 2026-10-27: an unknown peer is refused, and until the ledger existed
			// that refusal left nothing here at all. This is the line that would have told me a wife
			// I had never met was knocking.
			await logRefusal(ctx, { now, from: envelope.from, to: envelope.to, id: envelope.id, code: 'unknown-peer' });
			return sendJson(res, 401, { status: 'unauthorized', error: 'unknown-peer' });
		}

		const signature = req.headers?.['x-mesh-signature'] ?? '';
		const timestamp = req.headers?.['x-mesh-timestamp'] ?? '';
		// Verified against the RAW body bytes — never against re-serialized JSON,
		// which would reorder keys and break every signature.
		if (!verifyPayload(publicKey, timestamp, raw, signature)) {
			log(ctx, 'warn', `unauthorized: bad signature from "${envelope.from}"`);
			await logRefusal(ctx, { now, from: envelope.from, to: envelope.to, id: envelope.id, code: 'bad-signature' });
			return sendJson(res, 401, { status: 'unauthorized', error: 'bad-signature' });
		}

		if (timestamp !== '') {
			const sentAt = Number(timestamp) * 1000;
			if (!Number.isFinite(sentAt) || Math.abs(now - sentAt) > settings.replayWindowMs) {
				// ⚠ A CLOCK IS NOT A MESSAGE PROPERTY. `w32time` is Stopped/Manual on this host, so any
				// real drift turns this gate into a silent message shredder — and the fleet's replay
				// window is only 300 s. Ledgered, so a drift shows up as a run of refusals rather than
				// as wives who suddenly stopped writing.
				await logRefusal(ctx, { now, from: envelope.from, to: envelope.to, id: envelope.id, code: 'replay-window', reason: `sentAt ${timestamp} vs now ${now}` });
				return sendJson(res, 401, { status: 'unauthorized', reason: 'timestamp outside the replay window', error: 'replay-window' });
			}
		}

		const target = envelope.to === '*' ? Object.keys(settings.agents)[0] : envelope.to;
		const agentConfig = settings.agents[target];
		if (!agentConfig) return sendJson(res, 404, { status: 'no such recipient', to: envelope.to });
		// A DSN (HTTP header X-Mesh-DSN: 1 — the canonical marker, ruling Q2) is a notification, not
		// a reply: it clears no pending-reply obligation and gets a terminal kind:"dsn" row.
		const dsnHeader = String(req.headers?.['x-mesh-dsn'] ?? '').trim() === '1';

		// pending-reply marker (hermes 0.1.32): an inbound message whose `ref` matches a pending
		// reply=yes id clears that entry — the answer is the ref match, whatever its reply label;
		// `reply=end` from that peer also closes the obligation to the peer. A DSN clears nothing.
		// Runs after authentication, before delivery decision (hermes: same position).
		if (!dsnHeader) {
			try {
				if (envelope.ref) await pendingReplies.clearByRef(envelope.ref, { sender: envelope.from });
				if (envelope.reply === 'end') await pendingReplies.clearForPeer(envelope.from);
			} catch (error) {
				log(ctx, 'warn', `pending-reply clear failed: ${error?.message ?? error}`);
			}
		}

		let state = states.get(target) ?? initialState(now);
		let decision = decideDelivery({ policy: agentConfig.policy, envelope, state, now });

		// ── inbound coalescing (opt-in; hermes 0.1.29 parity) ──────────────────────────────────
		// BEFORE the inbox: non-urgent traffic (`action:info`, `reply:no`/empty) is stored on disk,
		// not turned. A duplicate still refuses as duplicate (the message is already held). An
		// urgent envelope from this peer flushes pending FIRST, then is delivered immediately.
		// If the store write fails, fall through and deliver directly — never lose a message.
		const coalescer = coalescers.get(target) ?? null;
		const nonUrgent = !isUrgent(envelope.action, envelope.reply);
		if (coalescer && nonUrgent && decision.code !== 'duplicate') {
			try {
				const held = coalescer.add(envelope.from, {
					id: envelope.id,
					action: envelope.action ?? 'info',
					reply: envelope.reply ?? 'no',
					body: envelope.body ?? '',
					session: envelope.session ?? null,
					from_session: envelope.fromSession ?? null,
					received_at: now / 1000,
					ref: envelope.ref ?? null,
					kind: dsnHeader ? 'dsn' : 'message',
				});
				states.set(target, recordDelivery(state, { envelope, mode: 'coalesce', now, reason: 'coalesced (non-urgent info)' }));
				// receipt/1: a coalesced item gets its `delivered` row at intake (session null), like
				// hermes. turn_started / turn_completed come later for every item the digest carries.
				receipts.append({
					message_id: envelope.id,
					target_agent: target,
					session: null,
					state: 'delivered',
					at: isoAt(new Date(now)),
					sender: envelope.from,
					ref: envelope.ref ?? null,
					reply: envelope.reply ?? 'no',
					kind: dsnHeader ? 'dsn' : 'message',
				});
				// standing/1 §A4.1: an accepted inbound finding=1 counts; coalesced acceptance counts
				// (hermes notes the inbound finding after the coalesce add).
				if (!dsnHeader && envelope.finding === '1') {
					try {
						findingBudget.recordFinding({
							pair: canonicalPair(envelope.from, target),
							path: aboutParts(envelope.about)?.path ?? null,
							message_id: envelope.id,
							direction: 'in',
							at: isoAt(new Date(now)),
						});
					} catch (error) {
						log(ctx, 'warn', `finding budget record failed: ${error?.message ?? error}`);
					}
				}
				log(ctx, 'info', `coalesce: stored from=${envelope.from} id=${envelope.id} target=${target} pending=${held} (window ${settings.coalesce.window_seconds}s; one turn once the oldest item is that old)`);
				// 200 (not hermes's 202) with the hermes body: the DSH sender contract accepts 2xx,
				// and existing DSH receivers answer 200 for an accepted envelope.
				return sendJson(res, 200, { status: 'accepted', delivery_id: envelope.id, coalesced: true, pending: held });
			} catch (error) {
				log(ctx, 'warn', `coalesce store failed (${error?.message ?? error}); delivering ${envelope.id} directly`);
				// fall through to the normal path below (a policy refusal may still apply)
			}
		} else if (coalescer && !nonUrgent && decision.mode !== 'refuse') {
			try {
				await queueFlush(target, envelope.from);
			} catch (error) {
				log(ctx, 'warn', `coalesce flush failed for ${envelope.from} (${error?.message ?? error}); delivering ${envelope.id} normally`);
			}
			// The flush may have delivered a digest turn (and its session events may have advanced
			// the policy counters / dedupe set). Re-read the live state so the urgent delivery
			// below neither loses the digest's bookkeeping nor acts on a stale decision.
			state = states.get(target) ?? state;
			decision = decideDelivery({ policy: agentConfig.policy, envelope, state, now });
		}

		if (decision.mode === 'refuse') {
			states.set(target, recordDelivery(state, { envelope, mode: 'refuse', now, code: decision.code ?? 'refused', reason: decision.reason ?? null }));
			await logRefusal(ctx, {
				now,
				from: envelope.from,
				to: envelope.to,
				id: envelope.id,
				action: envelope.action,
				code: decision.code ?? 'refused',
				reason: decision.reason ?? null,
			});
			// A duplicate is a SUCCESS from the sender's point of view — the message
			// was already delivered. Anything else here would invite a retry storm.
			const code = decision.code === 'duplicate' ? 200 : 429;
			// ⚠ `status: 'ok'` CHANGED 2026-10-27. A refusal that says "ok" is the same lie-shape as
			// the label bug fixed hours earlier: a sender reading `status` and ignoring the HTTP code
			// would conclude it landed. A refusal says refused.
			// `reason` is the guard's sentence (e.g. "more than 3 mesh items this turn"): a sender that only
			// reads the HTTP body should be able to tell policy refusal from transport failure without the
			// health record. (A DSN is the sender's own artifact — this receiver does not emit DSNs.)
			return sendJson(res, code, { status: 'refused', delivered: false, code: decision.code, reason: decision.reason ?? null });
		}

		const agents = ctx.agents;
		const resolved = await resolveAgent({
			agents,
			preset: agentConfig.preset,
			sessionId: agentConfig.sessionId,
			// `seatCwd` is the bridge-safe discriminator between two live sessions that share a
			// preset. Without it the tie is broken by createdAt — which delivered every message for
			// Lily into a session that had been switched to standard mode (measured 2026-12-10).
			seatCwd: agentConfig.seatCwd ?? null,
		});
		// Ambiguity is REPORTED, never silent. A choice between two live sessions that both claim
		// this wife is a defect in the address, and the log is the only place it can show.
		if (resolved.ambiguous) {
			log(
				ctx,
				'warn',
				`mesh address AMBIGUOUS for "${target}": ${resolved.reason}; ` +
					`chose ${resolved.agent?.session?.header?.id ?? '(unknown)'} over ${resolved.rivalIds.join(', ')}` +
					(resolved.seatCwdMatched === false
						? ' (NO session matched seatCwd — tie broken by createdAt)'
						: ''),
			);
		}
		if (!resolved.agent) {
			// Fail informatively, never swallow (PLAN.md §5): the sender must know
			// the message did not land, and must be told the durable alternative.
			log(ctx, 'warn', `undeliverable for "${target}": ${resolved.reason}`);
			return sendJson(res, 503, {
				status: 'unreachable',
				reason: resolved.reason,
				...(settings.durableRoute ? { durable: settings.durableRoute } : {}),
			});
		}

		// Record what the resolver actually saw, every time (even when it looks unambiguous).
		void logDeliveryRecord({
			target,
			from: envelope.from,
			envelopeId: envelope.id,
			chosen: resolved.agent?.session?.header?.id ?? null,
			reason: resolved.reason,
			ambiguous: resolved.ambiguous ?? false,
			rivalIds: resolved.rivalIds ?? [],
			seatCwdMatched: resolved.seatCwdMatched ?? null,
			live: liveAgentSummary(agents),
		});
		const helper = await messageHelper();
		// receipt/1: ARM BEFORE delivery. DSH splices the inbox synchronously INSIDE deliverToAgent
		// (agent.followup/steer/inject → inbox.splice → session.append('agent/inbox/spliced') → the
		// observer fires before append returns), so the state machine must already know the envelope
		// id when the first splice event arrives — or every fresh splice would be missed.
		// dsnHeader was read before the pending-reply clear above.
		// receipt/1 §A2/A3 — delivered = the receiver accepted and QUEUED it (not "she has it").
		// It must PRECEDE the turn it causes: DSH fires the session events synchronously INSIDE
		// deliverToAgent (splice → turn/start → claim → step/start → user/message → turn/end), so a
		// row written after the call would land AFTER turn_completed and the fold would read
		// `delivered` as the last state. The only failure deliverToAgent can produce is a missing
		// agent method — checked first — so the delivered row is written, then the call is made.
		// A DSN (HTTP header X-Mesh-DSN: 1 — the canonical marker, ruling Q2) gets a terminal
		// kind:"dsn" row and is excluded from `latest`; every other envelope is a message.
		if (typeof resolved.agent?.[decision.mode] !== 'function') {
			log(ctx, 'warn', `delivery failed for "${target}": agent has no ${decision.mode}()`);
			return sendJson(res, 503, { status: 'unreachable', reason: `agent has no ${decision.mode}()` });
		}
		armDelivery(envelope, target, dsnHeader);
		recordDelivered(envelope, target, null, dsnHeader, now);
		let result;
		try {
			result = await deliverToAgent({
				agent: resolved.agent,
				mode: decision.mode,
				envelope,
				createUserMessage: helper,
			});
		} catch (error) {
			// the agent method THREW (a raised turn / storage error): the delivery did not land.
			// Close the pre-written delivered row as turn_aborted (§A3 "raised") — never leave it
			// claiming acceptance.
			disarmDelivery(envelope);
			if (!dsnHeader) {
				receipts.append({ message_id: envelope.id, target_agent: target, session: null, state: 'turn_aborted', at: isoAt(new Date()), sender: envelope.from, ref: envelope.ref ?? null, reply: envelope.reply ?? 'no', kind: 'message' });
			}
			log(ctx, 'warn', `delivery failed for "${target}": ${error?.message ?? error}`);
			return sendJson(res, 503, { status: 'unreachable', reason: String(error?.message ?? error) });
		}
		if (!result.ok) {
			// defensive: the method existed, so this should not happen. Do not leave a delivered row
			// claiming acceptance — close it as turn_aborted (never taken, §A3).
			disarmDelivery(envelope);
			if (!dsnHeader) {
				receipts.append({ message_id: envelope.id, target_agent: target, session: null, state: 'turn_aborted', at: isoAt(new Date()), sender: envelope.from, ref: envelope.ref ?? null, reply: envelope.reply ?? 'no', kind: 'message' });
			}
			log(ctx, 'warn', `delivery failed for "${target}": ${result.reason}`);
			return sendJson(res, 503, { status: 'unreachable', reason: result.reason });
		}
		// the splice observer may already have bound the user-message id; otherwise take it now
		{
			const a = receiptState.awaiting.get(envelope.id);
			if (a && !a.userMessageId && result.userMessageId) a.userMessageId = result.userMessageId;
		}

		states.set(target, recordDelivery(state, { envelope, mode: decision.mode, now, reason: decision.reason ?? null }));
		log(ctx, 'info', auditLine({ from: envelope.from, id: envelope.id, mode: decision.mode, action: envelope.action, reason: decision.reason }));
		// standing/1 §A4.1 — the unordered half of the finding budget. An inbound finding=1 message
		// ACCEPTED for delivery is recorded in the same (pair, path) count that our outbound sends
		// read. Refused and failed deliveries never reach this line, so they never count. DSNs never
		// carry finding=1 (and the header check keeps one from counting if it did).
		if (!dsnHeader && envelope.finding === '1') {
			try {
				findingBudget.recordFinding({
					pair: canonicalPair(envelope.from, target),
					path: aboutParts(envelope.about)?.path ?? null,
					message_id: envelope.id,
					direction: 'in',
					at: isoAt(new Date(now)),
				});
			} catch (error) {
				log(ctx, 'warn', `finding budget record failed: ${error?.message ?? error}`);
			}
		}
		return sendJson(res, 200, { status: 'ok', delivered: true, mode: decision.mode, to: target });
	}

	/**
	 * Record every envelope that did NOT land. Appends one JSONL line; never throws.
	 *
	 * This exists because a refusal is invisible from THIS side: the inbox is projected from spliced
	 * session events, and a refused envelope is never spliced, so nothing on my disk says a message was
	 * even attempted. The sender is told — but a sender who gave up after retries is indistinguishable,
	 * to me, from a wife who never wrote. The ledger makes the rail auditable; it cannot recover a
	 * message, only prove one was lost.
	 */
	async function logRefusal(ctx, entry) {
		try {
			await mkdir(dirname(settings.refusalLog), { recursive: true });
			await appendFile(
				settings.refusalLog,
				`${JSON.stringify({ at: new Date(entry.now ?? Date.now()).toISOString(), ...entry })}\n`,
				'utf8',
			);
		} catch (error) {
			log(ctx, 'warn', `refusal ledger write failed: ${error?.message ?? error}`);
		}
	}

	/** Append one delivery-resolution record. Diagnostics must never break delivery. */
	async function logDeliveryRecord(record) {
		try {
			await mkdir(dirname(settings.deliveryLog), { recursive: true });
			await appendFile(settings.deliveryLog, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, 'utf8');
		} catch (error) {
			log(ctx, 'warn', `delivery ledger write failed: ${error?.message ?? error}`);
		}
	}

	async function route(req, res) {
		// The door comes FIRST — before JSON parsing, before the peer lookup, before any
		// signature work — so an unwanted caller cannot make this process do work.
		const peer = req.socket?.remoteAddress ?? '';
		if (!isAllowed(peer, settings.allow)) {
			log(ctx, 'warn', `refused ${peer || 'unknown source'} — outside ${settings.allow.join(', ')}`);
			// ⚠ `error` ADDED 2026-10-27 — THE TOKEN IS THE WHOLE MESSAGE FOR THE SENDER.
			// `outbound.mjs` labels a failed send from `body.error`, and this refusal carried no
			// token at all. So a sender refused for its SOURCE ADDRESS reported `loopback-blocked`
			// (the old default for an unlabelled 403), and on 2026-10-27 that cost a real
			// diagnosis: iris's reply was blocked, the notice said "loopback", and I spent the
			// first ten minutes looking at a loopback guard that had nothing to do with it.
			// A refusal must say what it refused.
			return sendJson(res, 403, {
				status: 'forbidden',
				reason: 'source address is not in the allow list',
				error: 'source-not-allowed',
			});
		}

		const url = new URL(req.url ?? '/', 'http://localhost');
		const path = url.pathname.replace(/\/+$/, '') || '/';

		if (path === `${BASE}/health` && req.method === 'GET') {
			// Report whether delivery is actually POSSIBLE, not merely that the process is
			// alive — a sister asking "can I reach you?" deserves the useful answer, and
			// this is the courtesy endpoint PLAN.md §7.5 asks about. It is also the one
			// thing a smoke test cannot prove: that the agents service resolves inside the
			// real app process.
			const agents = ctx.agents;
			return sendJson(res, 200, {
				status: 'healthy',
				// standing/1 §A5 (advert surface 1): the substrate advertises Part A on its own health.
				standing: STANDING_PROTOCOL,
				// Self-verifying: the one thing a restart can silently get wrong is the tool
				// registration (it depends on resolving the core, which a `link:`ed plugin
				// cannot do by bare specifier). `0` here means the tools did NOT register.
				// 7 tools in 0.7.0: list, send, sync, register, deregister, status + mesh_sessions.
				tools: { registered: settings.toolsRegistered ?? 0, expected: 7 },
				agents: Object.entries(settings.agents).map(([agentName, entry]) => {
					// EFFECTIVE preset (agent-preset/selected), not the creation header — a session created
					// under the default lily header then switched to standard is NOT a lily session.
					const live = sessionsForPreset(agents, entry.preset);
					return {
						name: agentName,
						preset: entry.preset,
						wake: entry.policy.wake,
						delivery: {
							agentsService: agents ? 'ok' : 'unavailable',
							sessionsForPreset: live,
							sessionIdOverride: entry.sessionId,
						},
						delivered: states.get(agentName)?.lastAudit ?? null,
					};
				}),
				// receipt/1 — what the store says about itself (the DSH leg of the health self-report).
				receipts: (() => {
					const f = receipts.failures();
					return { protocol: RECEIPT_PROTOCOL, write_failures: f.count, last_failure_at: f.lastAt ? isoAt(new Date(f.lastAt)) : null };
				})(),
				// pending-reply marker (hermes 0.1.32 parity) and inbound coalescing (0.1.29): what
				// this seat's state dirs hold; additive diagnostics.
				pending_reply: (() => {
					const f = pendingReplies.failures();
					return { write_failures: f.count, last_failure_at: f.lastAt ? isoAt(new Date(f.lastAt)) : null };
				})(),
				coalesce: {
					enabled: Boolean(settings.coalesce?.enabled),
					window_seconds: settings.coalesce?.window_seconds ?? null,
					max_items: settings.coalesce?.max_items ?? null,
					preview_chars: settings.coalesce?.preview_chars ?? null,
					sweep_seconds: settings.coalesce?.sweep_seconds ?? null,
				},
				allow: settings.allow,
				publicBaseUrl: settings.publicBaseUrl,
				// 2026-12-16: what the resolver sees. Added after a reply to Lily landed in the
				// dsh-lead session — the candidate set was not visible anywhere.
				liveAgents: liveAgentSummary(agents),
				resolvePreview: await resolveAgent({
					agents,
					preset: Object.values(settings.agents)[0]?.preset,
					sessionId: Object.values(settings.agents)[0]?.sessionId ?? null,
					seatCwd: Object.values(settings.agents)[0]?.seatCwd ?? null,
				}).then((r) => ({
					chosen: r.agent?.session?.header?.id ?? null,
					reason: r.reason,
					ambiguous: r.ambiguous ?? false,
					rivalIds: r.rivalIds ?? [],
					seatCwdMatched: r.seatCwdMatched ?? null,
				})).catch((e) => ({ error: String(e?.message ?? e) })),
			});
		}
		// receipt/1 §A6 — the query endpoint on the same listener. POST only: a GET has no body to sign.
		if (path === `${BASE}/receipt-failures/clear` && req.method === 'POST') return receiptFailuresClear(req, res);
		if (path === `${BASE}/receipt` && req.method === 'POST') return receiptQuery(req, res);
		if (path === `${BASE}/receipt`) return sendJson(res, 405, { status: 'method not allowed', allow: 'POST' });
		if (path === `${BASE}/receive` && req.method === 'POST') return receive(req, res);
		return sendJson(res, 404, { status: 'not found', path });
	}

	// The runaway guard's reset. `recordDelivery` counts mesh-INITIATED turns, and the
	// counter has to be cleared by a real person speaking — otherwise it only ever rises
	// and the guard latches shut after `runawayLimit` turns. Our own injections carry a
	// non-`user` source kind (`plugin:dsh-fleet-mesh`), so they cannot clear it; only the
	// GUI (or any other genuine user turn) can. A serial event body, so it is wrapped: a
	// listener must never fail the turn boundary.
	//
	// It lives HERE rather than in apply() because it shares the `states` map with the
	// route — they are one runtime, and splitting them once already meant the smoke suite
	// silently tested a build with no listener attached at all.
	ctx.effect(() => {
		if (typeof ctx.on !== 'function') return () => {};
		const off = ctx.on('session/event', (session, event) => {
			// receipt/1 first (all event types), each in its own try: a receipt write must never
			// fail a turn boundary or the human-input reset below.
			try {
				receiptOnEvent(session, event);
			} catch {
				/* never fail the boundary */
			}
			try {
				// ⚠ THE PER-TURN CAP NEVER RESET BEFORE 0.3.4. `beginTurn` (policy.mjs) has existed and been
				// unit-tested since 0.1.0, but no code ever called it: `injectedThisTurn` only ever rose, so
				// `maxInjectedPerTurn: 3` acted as a per-PROCESS lifetime cap until restart. Measured live
				// 2026-12-18: after the 06:00 restart, two self-sends + Linda's gate message filled it to 3;
				// every later inject/steer was refused `cap` — Linda's three messages (8247bb5a, d951d248,
				// c4367458) were refused for a budget spent by earlier deliveries, not by her. A turn
				// boundary is where the counter advances; both boundaries reset it.
				if (event?.type === 'turn/start' || event?.type === 'turn/end') {
					const preset = session?.header?.agentPreset;
					for (const [agentName, entry] of Object.entries(settings.agents)) {
						if (entry.preset !== preset) continue;
						const state = states.get(agentName);
						if (state) states.set(agentName, beginTurn(state));
					}
				}
			} catch {
				/* never fail the boundary */
			}
			try {
				if (event?.type !== 'user/message') return;
				if (event.data?.source?.kind !== 'user') return;
				const preset = session?.header?.agentPreset;
				for (const [agentName, entry] of Object.entries(settings.agents)) {
					if (entry.preset !== preset) continue;
					const state = states.get(agentName);
					if (state) states.set(agentName, recordHumanInput(state));
				}
			} catch {
				/* never fail the boundary */
			}
		});
		return () => {
			try {
				off?.();
			} catch {
				/* already released */
			}
		};
	});



		/**
		 * Pre-register a DSN-less delivery BEFORE deliverToAgent: the inbox splice fires synchronously
		 * inside the agent call, so the observer must already find the envelope in `awaiting`.
		 */
		function armDelivery(envelope, target, dsn) {
			if (dsn) return;
			receiptState.awaiting.set(envelope.id, {
				userMessageId: null,
				targetAgent: target,
				sender: envelope.from,
				ref: envelope.ref ?? null,
				reply: envelope.reply ?? 'no',
			});
		}

		/** The delivery call failed: take the pre-registered entry back out (nothing was accepted). */
		function disarmDelivery(envelope) {
			receiptState.awaiting.delete(envelope.id);
		}

		/** §A2/A3 delivered row; binds the delivered→taken map (userMessageId from the delivery). */
		function recordDelivered(envelope, target, result, dsn, nowMs) {
			const row = {
				message_id: envelope.id,
				target_agent: target,
				session: null,
				state: 'delivered',
				at: isoAt(new Date(nowMs)),
				sender: envelope.from,
				ref: envelope.ref ?? null,
				reply: envelope.reply ?? 'no',
				kind: dsn ? 'dsn' : 'message',
			};
			receipts.append(row);
			if (dsn) return; // a DSN is terminal at delivered, excluded from latest, exempt from the block
			const a = receiptState.awaiting.get(envelope.id);
			if (a) {
				// a splice observer may already have set userMessageId from the inserted item; prefer
				// the delivery's own result when it exists.
				if (result?.userMessageId) a.userMessageId = result.userMessageId;
				a.targetAgent = target;
			} else {
				receiptState.awaiting.set(envelope.id, {
					userMessageId: result?.userMessageId ?? null,
					targetAgent: target,
					sender: envelope.from,
					ref: envelope.ref ?? null,
					reply: envelope.reply ?? 'no',
				});
			}
		}

		/** The session's inbox mirror (DSH projection: next-turn + next-step queues; pending/interrupted claims). */
		function inboxFor(sid) {
			let st = receiptState.inbox.get(sid);
			if (!st) {
				st = newInboxMirror();
				receiptState.inbox.set(sid, st);
			}
			return st;
		}

		/**
		 * A queued or claimed message was discarded — cancelled by clear()/remove()/replace(), or a
		 * non-interrupted turn ended before its claim was opened — while it had been delivered but never
		 * taken. §A3: that is turn_aborted (never turn_completed). A message returned to the queue (or an
		 * interrupted claim, restorable) is left alone.
		 */
		function abortQueued(entry, sid) {
			// A coalesced digest entry stands for every item marker its prompt carries (envIds);
			// a normal prompt carries one envId. Abort every carried message that was delivered
			// but never taken.
			const envIds = Array.isArray(entry?.envIds) && entry.envIds.length > 0 ? entry.envIds : entry?.envId ? [entry.envId] : [];
			for (const envId of envIds) {
				if (!envId || !receiptState.awaiting.has(envId) || receiptState.taken.has(envId)) continue;
				const a = receiptState.awaiting.get(envId);
				receipts.append({
					message_id: envId,
					target_agent: a.targetAgent,
					session: sid,
					state: 'turn_aborted',
					at: isoAt(new Date()),
					sender: a.sender,
					ref: a.ref ?? null,
					reply: a.reply,
					kind: a.kind ?? 'message',
				});
				receiptState.awaiting.delete(envId);
			}
		}

		/**
		 * §A3 state machine over DSH session events — mirroring the REAL inbox projection
		 * (@deepseek-ai/dsh-agent-loop/src/inbox.ts):
		 *   agent/inbox/spliced {target,start,removedCount?,inserted,outcome?} → splice a queue;
		 *     removed with outcome!=='canceled' → claim.pending (a claim); outcome==='canceled' → discarded;
		 *   step/start → claim.pending cleared (the claim is opened; user/message follows);
		 *   turn/end → claim settled: reason.kind==='interrupted' keeps pending as claim.interrupted,
		 *     anything else drops the pending claim (a start refused / aborted before a take → turn_aborted);
		 *   user/message carrying our message id → turn_started (AT THE TAKE, Q3) with session + enclosing
		 *     turn (the last turn/start for that session);
		 *   turn/end completed → turn_completed for the attributed messages; any other reason → turn_aborted.
		 */
		function receiptOnEvent(session, event) {
			const sid = session?.header?.id ?? null;
			const type = String(event?.type ?? '');
			const data = event?.data ?? {};

			if (type === 'turn/start') {
				if (sid) receiptState.lastTurn.set(sid, data.turn);
				return;
			}

			if (type === 'agent/inbox/spliced') {
				if (!sid) return;
				const applied = applyInboxSplice(inboxFor(sid), data);
				for (const entry of applied.inserted) {
					const ids = Array.isArray(entry.envIds) && entry.envIds.length > 0 ? entry.envIds : entry.envId ? [entry.envId] : [];
					for (const envId of ids) {
						if (envId && entry.id && receiptState.awaiting.has(envId)) {
							const a = receiptState.awaiting.get(envId);
							if (!a.userMessageId) a.userMessageId = entry.id;
						}
					}
				}
				if (applied.canceled) {
					for (const entry of applied.removed) abortQueued(entry, sid);
				}
				return;
			}

			if (type === 'step/start') {
				if (sid) {
					// DSH appends step/start, THEN awaits prepareRequest() and throwIfAborted() before the
					// user/message. A cancel/error in that window drops the claimed messages with no
					// user/message — so the opened claim must be remembered until a take or turn/end
					// (the projection itself clears claim.pending here; `opened` is the runtime's memory).
					const inbox = inboxFor(sid);
					const opening = inbox.claim.pending.slice();
					applyInboxStepStart(inbox);
					if (opening.length > 0) {
						const prev = receiptState.opened.get(sid) ?? [];
						receiptState.opened.set(sid, [...prev, ...opening]);
					}
				}
				return;
			}

			if (type === 'session/end-seed') {
				if (sid && data?.inherited === true) applyInboxEndSeed(inboxFor(sid), true);
				return;
			}

			if (type === 'user/message') {
				if (!sid) return;
				const id = data.id;
				// A normal prompt maps ONE envelope id to this user message; a coalesced digest maps
				// EVERY item id it carries (all armed with the digest's pre-minted message id), so
				// the take writes turn_started for every item of the one digest turn.
				const matched = [];
				for (const [eid, a] of receiptState.awaiting) {
					if (a.userMessageId && a.userMessageId === id && !receiptState.taken.has(eid)) matched.push(eid);
				}
				if (matched.length === 0) {
					for (const m of envelopeIdsFromText(textOfContent(data.content))) {
						if (receiptState.awaiting.has(m) && !receiptState.taken.has(m) && !matched.includes(m)) matched.push(m);
					}
				}
				if (matched.length === 0) return;
				const turn = receiptState.lastTurn.has(sid) ? receiptState.lastTurn.get(sid) : null;
				for (const envId of matched) {
					const a = receiptState.awaiting.get(envId);
					receipts.append({
						message_id: envId,
						target_agent: a.targetAgent,
						session: sid,
						state: 'turn_started',
						at: isoAt(new Date()),
						sender: a.sender,
						ref: a.ref ?? null,
						reply: a.reply,
						kind: a.kind ?? 'message',
					});
					receiptState.taken.set(envId, { sessionId: sid, turn });
					if (turn !== null && turn !== undefined) {
						const key = `${sid}#${turn}`;
						if (!receiptState.attrib.has(key)) receiptState.attrib.set(key, new Set());
						receiptState.attrib.get(key).add(envId);
					}
				}
				{
					const opened = receiptState.opened.get(sid);
					if (opened) {
						const rest = opened.filter((e) => {
							if (e.id === id) return false;
							if (e.envId && matched.includes(e.envId)) return false;
							if (Array.isArray(e.envIds) && e.envIds.some((x) => matched.includes(x))) return false;
							return true;
						});
						if (rest.length > 0) receiptState.opened.set(sid, rest);
						else receiptState.opened.delete(sid);
					}
				}
				return;
			}

			if (type === 'turn/end') {
				const turn = data.turn;
				const key = `${sid}#${turn}`;
				const reasonKind = data?.reason?.kind;
				const completed = reasonKind === 'completed';

				// 1) settle the inbox claim: what was claimed but neither returned to a queue nor taken is
				//    dropped by this turn → turn_aborted. interrupted claims stay restorable (left alone).
				if (sid) {
					const inbox = inboxFor(sid);
					const queuedIds = new Set([...inbox.queues['next-turn'], ...inbox.queues['next-step']].map((m) => m.id));
					const pending = applyInboxTurnEnd(inbox, reasonKind);
					if (reasonKind !== 'interrupted') {
						for (const entry of pending) {
							if (entry && entry.id && queuedIds.has(entry.id)) continue; // returned to the queue
							abortQueued(entry, sid);
						}
					}
				}

				// 2) an opened claim that no user/message ever took was dropped by this turn (cancelled
				//    or raised between step/start and the take) → turn_aborted, whatever the reason.kind.
				if (sid) {
					const opened = receiptState.opened.get(sid) ?? [];
					receiptState.opened.delete(sid);
					for (const entry of opened) abortQueued(entry, sid);
				}

				// 3) terminal rows for the messages this turn actually took.
				const set = receiptState.attrib.get(key);
				if (set) {
					for (const eid of set) {
						const a = receiptState.awaiting.get(eid) ?? {};
						receipts.append({
							message_id: eid,
							target_agent: a.targetAgent ?? null,
							session: sid,
							state: completed ? 'turn_completed' : 'turn_aborted',
							at: isoAt(new Date()),
							sender: a.sender ?? null,
							ref: a.ref ?? null,
							reply: a.reply ?? 'no',
							kind: a.kind ?? 'message',
						});
						receiptState.awaiting.delete(eid);
						receiptState.taken.delete(eid);
					}
					receiptState.attrib.delete(key);
				}
				return;
			}
		}

		/**
		 * Q4 reconciliation — ONCE per process, at connect (called from apply(); a CLI or a second store
		 * reader never reconciles). DSH's DURABLE INBOX is the pending set (Linda, 2026-12-18):
		 *   - latest turn_started  → turn_aborted (the task is gone; session inherited)
		 *   - latest delivered     → LEFT ALONE when the session log still holds the message in either
		 *                            queue or a claim (scanDurableInbox); turn_aborted (session null)
		 *                            only when no backing inbox record exists
		 *   - DSN rows are exempt.
		 * It also REBUILDS the runtime from the durable state: awaiting entries for the held messages
		 * (so a take after the restart still writes turn_started → turn_completed), the inbox mirrors
		 * (queues + claim), and the active turn number. Messages the inbox preserved must be able to
		 * transition; otherwise they would stay delivered forever (and a later connect would abort them).
		 */
		function reconcileReceipts() {
			try {
				const loaded = receipts.read();
				if (loaded.unreadable || loaded.corrupt) {
					log(ctx, 'warn', 'receipt reconcile: store unreadable or corrupt — refusing to guess');
					return;
				}
				let scanned = { pendingEnv: new Set(), byEnv: new Map(), lastTurn: new Map(), states: new Map() };
				try {
					scanned = scanDurableInbox(settings.sessionRoot);
				} catch (error) {
					log(ctx, 'warn', `receipt reconcile: inbox scan failed (${error?.message ?? error}) — treating delivered as unbacked`);
				}
				// A coalesced row whose `delivered` row is still in a pending queue is NOT lost: its
				// digest has not been delivered yet (hermes: `delivered` whose message sits in the
				// coalescer's pending queues stays delivered). Such a row is left for the next flush.
				const coalescePending = new Set();
				for (const coal of coalescers.values()) {
					try {
						for (const peer of coal.peers()) {
							for (const item of coal.pending(peer)) {
								if (typeof item?.id === 'string' && item.id !== '') coalescePending.add(item.id);
							}
						}
					} catch (error) {
						log(ctx, 'warn', `receipt reconcile: coalescer scan failed (${error?.message ?? error})`);
					}
				}
				const latest = new Map();
				for (const row of loaded.rows) latest.set(row.message_id, row);
				for (const [id, row] of latest) {
					if (row.kind === 'dsn') continue;
					if (row.state === 'turn_started') {
						receipts.append({ ...row, session: typeof row.session === 'string' ? row.session : null, state: 'turn_aborted', at: isoAt(new Date()) });
					} else if (row.state === 'delivered' && !scanned.pendingEnv.has(id) && !coalescePending.has(id)) {
						receipts.append({ ...row, session: null, state: 'turn_aborted', at: isoAt(new Date()) });
					}
				}
				// re-arm: a message the durable inbox still holds can be taken after the restart.
				for (const [envId, info] of scanned.byEnv) {
					const row = latest.get(envId);
					if (!row || row.kind === 'dsn' || !scanned.pendingEnv.has(envId)) continue;
					if (receiptState.awaiting.has(envId)) continue;
					receiptState.awaiting.set(envId, {
						userMessageId: info.userMessageId,
						targetAgent: row.target_agent,
						sender: row.sender,
						ref: row.ref ?? null,
						reply: row.reply ?? 'no',
						kind: row.kind ?? 'message',
					});
				}
				receiptState.inbox = new Map(scanned.states);
				for (const [sid, turn] of scanned.lastTurn) receiptState.lastTurn.set(sid, turn);
			} catch (error) {
				log(ctx, 'warn', `receipt reconcile failed: ${error?.message ?? error}`);
			}
		}

		/**
		 * Explicit clearing of the write-failure counter (A5.2 / Q5): loopback-only admin action, called
		 * by scripts/mesh-receipts.mjs. clearFailures() clears the durable marker FIRST (error on a
		 * durable failure), then zeroes in-memory.
		 */
		async function receiptFailuresClear(req, res) {
			const remote = String(req.socket?.remoteAddress ?? '');
			const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1' || remote.startsWith('127.');
			if (!loopback) return sendJson(res, 403, { status: 'forbidden', error: 'loopback-only' });
			const result = receipts.clearFailures();
			if (!result.ok) return sendJson(res, 500, { status: 'error', error: result.error });
			const f = receipts.failures();
			return sendJson(res, 200, { status: 'ok', protocol: RECEIPT_PROTOCOL, receipt_write_failures: f.count });
		}

	/**
	 * POST /mesh/receipt — §A6. Check order: allowlist (done by route) → signature + ±300 s (401) →
	 * rate limit 60/min AFTER verification (429) → body shape (400) → entitlement (403) → 200 table.
	 */
	async function receiptQuery(req, res) {
		let raw;
		try {
			raw = await readBody(req, settings.maxBodyBytes);
		} catch (error) {
			return sendJson(res, 413, { status: 'bad request', reason: String(error?.message ?? error) });
		}
		const from = String(req.headers?.['x-mesh-from'] ?? '').trim();
		const ts = String(req.headers?.['x-mesh-timestamp'] ?? '').trim();
		const sig = String(req.headers?.['x-mesh-signature'] ?? '').trim();
		// An unauthenticated / dev receive mode is 401 on this route: a receipt is a disclosure.
		if (from === '' || ts === '' || sig === '') return sendJson(res, 401, { status: 'unauthorized', error: 'signature-required' });
		// clock seam (tests pin it to a vector's fixed timestamp); production = Date.now()
		const clockNow = typeof settings.now === 'function' ? settings.now() : Date.now();
		const sentAt = Number(ts) * 1000;
		if (!Number.isFinite(sentAt) || Math.abs(clockNow - sentAt) > 300000) return sendJson(res, 401, { status: 'unauthorized', error: 'stale-timestamp' });
		const publicKey = await peerPublicKey(from);
		if (!publicKey) return sendJson(res, 401, { status: 'unauthorized', error: 'unknown-peer' });
		if (!verifyReceiptQuery(publicKey, ts, from, raw, sig)) return sendJson(res, 401, { status: 'unauthorized', error: 'bad-signature' });

		// Rate limit AFTER verification, charged against the AUTHENTICATED asker (A6.3).
		const nowMs = clockNow;
		const limit = Number.isFinite(settings.receiptRatePerMinute) ? settings.receiptRatePerMinute : 60;
		const hits = (receiptRate.get(from) ?? []).filter((t) => nowMs - t < 60000);
		if (hits.length >= limit) {
			receiptRate.set(from, hits);
			return sendJson(res, 429, { status: 'rate limited', error: 'rate-limited' });
		}
		hits.push(nowMs);
		receiptRate.set(from, hits);

		let parsed;
		try {
			parsed = JSON.parse(raw.toString('utf8'));
		} catch {
			return sendJson(res, 400, { status: 'bad request', error: 'invalid-json' });
		}
		const valid = validateReceiptQuery(parsed, Object.keys(settings.agents));
		if (!valid.ok) return sendJson(res, 400, { status: 'bad request', error: valid.reason });

		const loaded = receipts.read();
		const query = { ...valid.query, asker: from };
		if (query.kind === 'message' && entitlementFor(loaded.rows, query.messageId, from) === 'forbidden') {
			return sendJson(res, 403, { status: 'forbidden', error: 'not-the-sender' });
		}
		const f = receipts.failures();
		const answered = answerReceipt({ rows: loaded.rows, corrupt: loaded.corrupt, unreadable: loaded.unreadable, failures: f, query, nowMs });
		return sendJson(res, answered.status, answered.body);
	}

	// receipt/1: the state machine runs inside the ONE session/event listener above; reconciliation
	// runs once here at connect (Q4).
	reconcileReceipts();

	// Test/observability seam: the real flush path, without waiting for a tick. Not a tool.
	route.coalesce = {
		coalescers,
		archiveDegraded,
		flushDue,
		flushPeer: queueFlush,
		stop() {
			if (sweepTimer) clearInterval(sweepTimer);
			sweepTimer = null;
		},
	};

	return route;
}

export function apply(ctx, config = {}) {
	const settings = normalizeConfig(config);
	const handler = createMeshHandler(ctx, settings);

	// The tool surface.
	//
	// `tools` is a DECLARED dependency (see `inject`), not a soft lookup. An earlier version
	// tried `ctx.get('tools') ?? ctx.tools` to stay loadable without the service — but Cordis's
	// context proxy THROWS on reading an undeclared service ("cannot get property \"tools\"
	// without inject"), so the softness did the opposite of what it intended: the plugin failed
	// to apply and the harness's recovery removed it from the profile entirely.
	//
	// The core import stays DYNAMIC because the test suites import this module with no
	// @deepseek-ai/* on their resolution path; a static import would make the plugin untestable.
	ctx.effect(() => {
		const tools = ctx.tools;
		const logger = (level, message) => log(ctx, level, message);
		let disposers = [];
		let cancelled = false;
		loadDefineTool()
			.then((defineTool) => {
				if (cancelled) return;
				disposers = registerMeshTools({ tools, defineTool, settings, logger });
				// Shared with the health route so a restart can be verified without guessing.
				settings.toolsRegistered = disposers.length;
				log(ctx, 'info', `registered ${disposers.length} mesh tool(s)`);
			})
			.catch((error) => log(ctx, 'warn', `could not load @deepseek-ai/dsh-tools: ${error?.message ?? error}`));
		return () => {
			cancelled = true;
			for (const dispose of disposers) {
				try {
					dispose();
				} catch {
					/* already released */
				}
			}
			disposers = [];
		};
	});

	// WO-20261225-23: seat auto-resume. After a host restart DSH loads the plugins but no session
	// is live until someone opens it; this polls agents.list() and agents.resume()s the canonical
	// seat, so mesh/Telegram traffic can reach Lily without a click. Stops as soon as the seat is
	// live. Enabled by autoResume:true (or implicitly by sessionIdOverride); no-op otherwise.
	ctx.effect(() => {
		const auto = settings.autoResume;
		if (!auto?.enabled) return () => {};
		const names = Object.keys(settings.agents);
		const selfName = settings.self && settings.agents[settings.self] ? settings.self : names.length === 1 ? names[0] : null;
		const target = selfName ? settings.agents[selfName] : null;
		const sessionId = target?.sessionId ?? settings.sessionIdOverride ?? null;
		if (!target || !sessionId) {
			log(ctx, 'warn', 'seat auto-resume: enabled but there is no self/sole agent with a sessionId — skipped');
			return () => {};
		}
		const supervisor = createSeatAutoResume({
			agents: ctx.agents,
			preset: target.preset,
			seatCwd: target.seatCwd ?? null,
			sessionId,
			pollMs: auto.pollMs,
			attemptEveryMs: auto.attemptEveryMs,
			windowMs: auto.windowMs,
			log: (line) => log(ctx, 'info', line),
		});
		supervisor.start();
		return () => supervisor.stop();
	});

	ctx.effect(() => {
		const server = createServer((req, res) => {
			Promise.resolve(handler(req, res)).catch((error) => {
				log(ctx, 'warn', `route failure: ${error?.message ?? error}`);
				if (!res.headersSent) sendJson(res, 500, { status: 'internal error' });
				else res.destroy();
			});
		});
		server.on('error', (error) => {
			log(ctx, 'warn', `listener failed on ${settings.host}:${settings.port}: ${error?.message ?? error}`);
		});
		server.listen(settings.port, settings.host, () => {
			const names = Object.keys(settings.agents);
			log(ctx, 'info', `listening on ${settings.host}:${settings.port}${BASE} — agents: ${names.length > 0 ? names.join(', ') : '(none configured)'}`);
		});
		return () => {
			try {
				handler.coalesce?.stop?.();
			} catch {
				/* timer already gone */
			}
			try {
				server.close();
			} catch {
				/* already closed */
			}
		};
	});
}
