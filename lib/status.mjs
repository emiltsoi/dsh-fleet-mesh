// status.mjs — mesh_status: the FAMILY roster's liveness (read-only probe). WO-20261224-16.
//
// Parity with hermes-mesh 0.1.34 `hermes_mesh/status.py` (WO-20261224-12, Britney gate).
// mesh_health is THIS seat's counters; mesh_status is the FAMILY roster: for every registered
// peer, whether its mesh door answers — plus capability flags heard from the same answer and this
// seat's own last receipt state toward that peer.
//
// Contract:
//   reach — ENUM STRING, never bool/null:
//     online    the peer's /mesh/receipt answered a signed {"latest": true} query (receipt/1).
//               The probe sends NO message; it is the existing pre-send query path.
//     no_answer no answer inside the probe budget (timeout / refused / unreachable).
//     unknown   we could not ask properly: no receipt path (http-4xx), unparseable body,
//               protocol mismatch, signing failure, local error.
//   error — per-peer short tag (timeout | refused | no-route | reset | http-404 | http-429 |
//     unparseable | protocol | bad-answer | signing-failed | dns | transport | internal);
//     null when online. error_detail keeps the raw text (trimmed) when it differs from the tag.
//   protocol / standing — capability flags from the same answer (standing null when not advertised).
//   my_last_state / my_last_age_s / my_last_message_id — PER-ASKER: the latest receipt state for
//     messages THIS seat sent that peer. NOT a global busy light; never compare across peers.
//     my_last_age_s origin = checked_at epoch minus the receipt answer's `at` row timestamp.
//   provenance: checked_at (local ISO with offset), ttl_s (cache lifetime), cached (served from
//     the in-process cache → up to ttl_s old).
//   one peer's exception never fails the call — a per-peer try/catch turns it into
//     reach=unknown, error=internal.
//
// Read-only: the only request made is the signed POST /mesh/receipt {"latest":true,...}; no
// envelope, no delivery, no session, no message.

import { queryPredecessor } from './receipt-client.mjs';
import { loadPrivateKey } from './crypto.mjs';
import { listPeers } from './peers.mjs';
import { createRegistry } from './registry.mjs';

export const TTL_S = 45;
export const PROBE_TIMEOUT_MS = 1500;
export const MAX_WORKERS = 16; // cap on concurrent peer probes (hermes used a bounded pool too)

/** Local ISO-8601 with numeric offset, seconds precision: 2026-12-24T08:20:00+08:00. */
export function localIso(ms = Date.now()) {
	const d = new Date(ms);
	const off = -d.getTimezoneOffset();
	const sign = off >= 0 ? '+' : '-';
	const abs = Math.abs(off);
	const hh = String(Math.floor(abs / 60)).padStart(2, '0');
	const mm = String(abs % 60).padStart(2, '0');
	return `${new Date(ms + off * 60000).toISOString().slice(0, 19)}${sign}${hh}:${mm}`;
}

/** Epoch seconds for an ISO-8601 `at` value, or null. No offset → UTC (never a local guess). */
export function parseAt(value) {
	if (typeof value !== 'string' || value === '') return null;
	// No offset -> treat as UTC, never a host-local guess (hermes contract).
	const hasTz = /[zZ]$|[+-]\d\d:?\d\d$/.test(value.trim());
	const t = Date.parse(hasTz ? value : `${value}Z`);
	return Number.isFinite(t) ? t / 1000 : null;
}

/**
 * (reach, tag, error_detail) for a probe error string / reason from queryPredecessor.
 * Mirrors hermes `_classify_error`; the DSH client's reasons are normalised to the same tags.
 */
export function classifyProbeError(raw) {
	const detail = typeof raw === 'string' ? raw.trim().slice(0, 200) : '';
	const s = detail.toLowerCase();
	const out = (reach, tag) => ({ reach, tag, error_detail: detail && detail !== tag ? detail : null });
	if (/^http-/.test(s)) return out('unknown', s.split(/\s/)[0].slice(0, 40));
	const code = /^(\d{3})\b/.exec(s);
	if (code) return out('unknown', `http-${code[1]}`);
	if (s === 'unparseable' || s === 'protocol' || s === 'bad-answer') return out('unknown', s);
	if (s.startsWith('signing-failed')) return out('unknown', 'signing-failed');
	if (s.includes('timed out') || s.includes('timeout')) return out('no_answer', 'timeout');
	if (s.includes('refused')) return out('no_answer', 'refused');
	if (s.includes('no route to host') || s.includes('ehostunreach') || s.includes('enetunreach')) return out('no_answer', 'no-route');
	if (s.includes('reset') || s.includes('econnreset')) return out('no_answer', 'reset');
	if (s.includes('name or service not known') || s.includes('name resolution') || s.includes('nodename nor servname') || s.includes('getaddrinfo') || s.includes('enotfound')) return out('unknown', 'dns');
	if (s.includes('could not sign')) return out('unknown', 'signing-failed');
	if (s.includes('unparsable') || s.includes('unparseable')) return out('unknown', 'unparseable');
	if (s.includes('unrecognised protocol') || s.includes('protocol mismatch')) return out('unknown', 'protocol');
	if (s.includes('missing required fields')) return out('unknown', 'bad-answer');
	if (s.includes('no derivable receipt url')) return out('unknown', 'no-route');
	return out('unknown', 'transport');
}

/** The zero/empty record for one peer (all reach fields in their "not learned" state). */
export function baseRecord(ident = {}) {
	return {
		name: ident.name ?? '',
		role: ident.role ?? '',
		platform: ident.platform ?? '',
		url: ident.url ?? '',
		reach: 'unknown',
		error: null,
		error_detail: null,
		protocol: null,
		standing: null,
		my_last_state: null,
		my_last_age_s: null,
		my_last_message_id: null,
		probe_ms: null,
	};
}

/** One peer's record from its receipt answer (or probe error). */
export function foldPeer(ident, ans, checkedEpoch) {
	const rec = baseRecord(ident);
	if (!ans || typeof ans !== 'object') {
		rec.error = 'internal';
		return rec;
	}
	const answer = ans.answer;
	if (answer === 'state' || answer === 'absent') {
		rec.reach = 'online';
		rec.protocol = ans.protocol || null;
		rec.standing = ans.standing || null;
		if (answer === 'state') {
			rec.my_last_state = ans.state ?? null;
			rec.my_last_message_id = ans.message_id ?? null;
			const at = parseAt(ans.at);
			if (at !== null) rec.my_last_age_s = Math.max(0, Math.floor(checkedEpoch - at));
		}
		return rec;
	}
	const raw = String(ans.reason ?? ans.error ?? 'unknown');
	const c = classifyProbeError(raw);
	rec.reach = c.reach;
	rec.error = c.tag;
	rec.error_detail = c.error_detail;
	return rec;
}

/** fetch that preserves the underlying cause code in the message (timeout/refused/dns/reset). */
function codedFetch(fetchImpl) {
	return async (url, opts) => {
		try {
			return await fetchImpl(url, opts);
		} catch (error) {
			const cause = error?.cause;
			const code = cause?.code ?? cause?.errors?.[0]?.code ?? error?.code ?? error?.name ?? 'error';
			const wrapped = new Error(`${code}: ${error?.message ?? error}`);
			wrapped.name = error?.name ?? 'Error';
			throw wrapped;
		}
	};
}

/**
 * The real probe: one signed receipt/1 `latest` query per peer (queryPredecessor — the existing
 * pre-send query path; 1.5 s budget, zero retries, never sends a message). Never throws.
 */
export function makeProbe(settings, self, { timeoutMs = PROBE_TIMEOUT_MS, fetchImpl = fetch } = {}) {
	let privateKey = null;
	let signingError = null;
	try {
		privateKey = loadPrivateKey(self?.keyPath);
		if (!privateKey) signingError = 'no key';
	} catch (error) {
		signingError = String(error?.message ?? error);
	}
	if (signingError || !privateKey) {
		const reason = `signing-failed: ${signingError ?? 'no key'}`;
		return async () => ({ answer: 'unknown', reason });
	}
	const wrappedFetch = codedFetch(fetchImpl);
	return (ident) => {
		if (!ident?.url) return Promise.resolve({ answer: 'unknown', reason: 'no derivable receipt URL' });
		return queryPredecessor({
			peerUrl: ident.url,
			targetAgent: ident.name,
			asker: self.name,
			privateKey,
			timeoutMs,
			fetchImpl: wrappedFetch,
		}).catch((error) => ({ answer: 'unknown', reason: `internal: ${error?.message ?? error}` }));
	};
}

/**
 * The roster: the registry is the source of truth for "every registered peer". One registry
 * outage falls back to the local identity store (addressable peers only) rather than failing the
 * verb. `platform` / fallback role+url are enriched from the local identity store because the
 * registry row does not carry platform.
 */
export async function buildRoster(settings, { fetchImpl = fetch } = {}) {
	let rows = null;
	try {
		const registry = createRegistry({ baseUrl: settings.registryUrl, fetchImpl, timeoutMs: settings.registryTimeoutMs ?? 5000 });
		const res = await registry.peers(0);
		if (res?.ok && Array.isArray(res.body?.peers)) rows = res.body.peers;
	} catch {
		/* fall through to the local store */
	}
	let local = [];
	try {
		const got = await listPeers(settings.fleetRoot);
		local = Array.isArray(got?.peers) ? got.peers : [];
	} catch {
		local = [];
	}
	if (!rows) rows = local.filter((p) => p.url);
	const byName = new Map(local.map((p) => [p.name, p]));
	return rows.map((p) => {
		const l = byName.get(p.name) ?? {};
		return { name: p.name ?? '', role: p.role ?? l.role ?? '', platform: p.platform ?? l.platform ?? '', url: p.url ?? l.url ?? '' };
	});
}

/**
 * Build a mesh_status service bound to one settings object. `probe` / `roster` / `now` are
 * injectable so tests never touch the network.
 */
export function createMeshStatus({ settings, self, probe, roster, now = () => Date.now(), ttlS = TTL_S, timeoutMs = PROBE_TIMEOUT_MS, maxWorkers = MAX_WORKERS, fetchImpl } = {}) {
	const probeFn = probe ?? makeProbe(settings, self, { timeoutMs, ...(fetchImpl ? { fetchImpl } : {}) });
	const rosterFn = roster ?? (() => buildRoster(settings, fetchImpl ? { fetchImpl } : {}));
	const cache = { expires: 0, checked_at: null, peers: null };
	let inflight = null;

	async function fresh() {
		const checkedMs = now();
		const checkedEpoch = checkedMs / 1000;
		let rows;
		try {
			rows = await rosterFn();
		} catch {
			rows = [];
		}
		rows = Array.isArray(rows) ? rows : [];
		const one = async (ident) => {
			const t0 = process.hrtime.bigint();
			try {
				const ans = await probeFn(ident);
				const rec = foldPeer(ident, ans, checkedEpoch);
				rec.probe_ms = Math.max(0, Math.round(Number(process.hrtime.bigint() - t0) / 1e6));
				return rec;
			} catch (error) {
				const rec = baseRecord(ident);
				rec.error = 'internal';
				rec.error_detail = String(error?.message ?? error).slice(0, 200);
				rec.probe_ms = Math.max(0, Math.round(Number(process.hrtime.bigint() - t0) / 1e6));
				return rec;
			}
		};
		// Bounded pool (hermes parity): at most `maxWorkers` (default 16) probes in flight, whatever
		// the roster size grows to. A worker takes the next index until the roster is drained.
		const peers = new Array(rows.length);
		let next = 0;
		const worker = async () => {
			for (;;) {
				const i = next;
				next += 1;
				if (i >= rows.length) return;
				peers[i] = await one(rows[i]);
			}
		};
		const workers = Math.max(1, Math.min(Number.isFinite(maxWorkers) ? Math.floor(maxWorkers) : MAX_WORKERS, rows.length || 1));
		await Promise.all(Array.from({ length: workers }, () => worker()));
		peers.sort((a, b) => String(a.name).localeCompare(String(b.name)));
		return { peers, checked_at: localIso(checkedMs) };
	}

	async function buildStatus(args) {
		try {
			const rawNames = args && args.names;
			let wanted = null;
			if (Array.isArray(rawNames) && rawNames.length > 0) wanted = new Set(rawNames.map((n) => String(n)));
			let cached = false;
			let entry;
			if (cache.peers !== null && now() < cache.expires) {
				entry = { peers: cache.peers, checked_at: cache.checked_at };
				cached = true;
			} else {
				if (!inflight) {
					inflight = fresh()
						.then((f) => {
							cache.peers = f.peers;
							cache.checked_at = f.checked_at;
							cache.expires = now() + ttlS * 1000;
							return f;
						})
						.finally(() => {
							inflight = null;
						});
				}
				entry = await inflight;
			}
			let peers = entry.peers;
			if (wanted) peers = peers.filter((p) => wanted.has(p.name));
			const summary = { total: peers.length, online: 0, no_answer: 0, unknown: 0 };
			for (const p of peers) {
				if (p.reach === 'online') summary.online += 1;
				else if (p.reach === 'no_answer') summary.no_answer += 1;
				else summary.unknown += 1;
			}
			return { checked_at: entry.checked_at, ttl_s: ttlS, cached, summary, peers };
		} catch (error) {
			// Never raises: a catastrophic failure still returns a well-formed answer.
			let checkedAt;
			try { checkedAt = localIso(now()); } catch { checkedAt = localIso(Date.now()); }
			return {
				checked_at: checkedAt,
				ttl_s: ttlS,
				cached: false,
				summary: { total: 0, online: 0, no_answer: 0, unknown: 0 },
				peers: [],
				error: `internal: ${String(error?.message ?? error).slice(0, 200)}`,
			};
		}
	}

	return {
		buildStatus,
		resetCache() {
			cache.expires = 0;
			cache.checked_at = null;
			cache.peers = null;
			inflight = null;
		},
	};
}
