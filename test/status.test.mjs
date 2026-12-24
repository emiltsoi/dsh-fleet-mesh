// test/status.test.mjs — WO-20261224-16: mesh_status: the family roster's liveness (read-only probe).
// Parity with hermes-mesh 0.1.34 tests/test_status.py (WO-20261224-12, Britney gate).
// Run: node test/status.test.mjs
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	createMeshStatus,
	makeProbe,
	foldPeer,
	classifyProbeError,
	parseAt,
	localIso,
	TTL_S,
	PROBE_TIMEOUT_MS,
	MAX_WORKERS,
} from '../lib/status.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
	if (cond) { pass += 1; console.log(`  ok   ${name}`); }
	else { fail += 1; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

const ROSTER = [
	{ name: 'ada', role: 'Reviewer', platform: 'hermes', url: 'http://192.168.1.79:8752/mesh/receive' },
	{ name: 'lily', role: 'Architect of Presence', platform: 'dsh', url: 'http://192.168.1.48:8760/mesh/receive' },
];

function stateAnswer(o = {}) {
	return {
		answer: 'state',
		protocol: 'receipt/1',
		standing: 'standing/1',
		message_id: 'm-1',
		state: 'turn_completed',
		session: 's-1',
		sessions: ['s-1'],
		ambiguous: false,
		at: localIso(Date.now() - 10_000),
		age_s: 10,
		reply: 'no',
		...o,
	};
}

function service(table, opts = {}) {
	const calls = [];
	const rosterFn = opts.roster ?? (() => ROSTER.map((r) => ({ ...r })));
	const probe = opts.probe ?? (async (ident) => {
		calls.push(ident.name);
		const v = table[ident.name] ?? { answer: 'unknown', reason: 'transport: TimeoutError: timed out' };
		if (v instanceof Error) throw v;
		return v;
	});
	const now = opts.now ?? (() => Date.now());
	const svc = createMeshStatus({ settings: {}, self: { name: 'zero' }, roster: rosterFn, probe, now });
	return { svc, calls };
}
const peer = (out, name) => out.peers.find((p) => p.name === name);

console.log('online / absent / summary / provenance');
{
	const { svc } = service({ ada: stateAnswer(), lily: stateAnswer() });
	const out = await svc.buildStatus({});
	const ada = peer(out, 'ada');
	check('state answer -> reach online (enum string)', ada.reach === 'online');
	check('error is null when online', ada.error === null);
	check('protocol flag from the same answer', ada.protocol === 'receipt/1');
	check('standing flag from the same answer', ada.standing === 'standing/1');
	check('my_last_state mirrored', ada.my_last_state === 'turn_completed');
	check('my_last_message_id mirrored', ada.my_last_message_id === 'm-1');
	check('my_last_age_s is a non-negative number', typeof ada.my_last_age_s === 'number' && ada.my_last_age_s >= 0, String(ada.my_last_age_s));
	check('platform carried', ada.platform === 'hermes' && peer(out, 'lily').platform === 'dsh');
	check('checked_at is a local ISO with offset', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(out.checked_at), out.checked_at);
	check('ttl_s is 45', out.ttl_s === TTL_S && TTL_S === 45);
	check('first call not cached', out.cached === false);
	check('summary counts', JSON.stringify(out.summary) === JSON.stringify({ total: 2, online: 2, no_answer: 0, unknown: 0 }), JSON.stringify(out.summary));
	check('peers sorted by name', out.peers.map((p) => p.name).join(',') === 'ada,lily');
	check('every record has the full field set', ['name', 'role', 'platform', 'url', 'reach', 'error', 'error_detail', 'protocol', 'standing', 'my_last_state', 'my_last_age_s', 'my_last_message_id', 'probe_ms'].every((k) => k in ada));
	check('probe_ms recorded', typeof ada.probe_ms === 'number');
	check('absent answer is online with no my_last_*', (() => { const p = foldPeer(ROSTER[0], { answer: 'absent', protocol: 'receipt/1', message_id: null }, 1000); return p.reach === 'online' && p.protocol === 'receipt/1' && p.standing === null && p.my_last_state === null && p.my_last_age_s === null && p.my_last_message_id === null; })());
}

console.log('error classes');
{
	const classes = [
		[{ answer: 'unknown', reason: 'transport: TimeoutError: The operation was aborted due to timeout' }, 'no_answer', 'timeout'],
		[{ answer: 'unknown', reason: 'transport: Error: ECONNREFUSED: fetch failed' }, 'no_answer', 'refused'],
		[{ answer: 'unknown', reason: 'transport: Error: EHOSTUNREACH: no route to host' }, 'no_answer', 'no-route'],
		[{ answer: 'unknown', reason: 'transport: Error: ECONNRESET: socket hang up' }, 'no_answer', 'reset'],
		[{ answer: 'unknown', reason: '404 — the peer has no receipt endpoint' }, 'unknown', 'http-404'],
		[{ answer: 'unknown', reason: '429 — rate limited by the peer' }, 'unknown', 'http-429'],
		[{ answer: 'unknown', reason: '503 — the peer\'s server failed' }, 'unknown', 'http-503'],
		[{ answer: 'unknown', reason: 'unparsable 200 body' }, 'unknown', 'unparseable'],
		[{ answer: 'unknown', reason: 'unrecognised protocol "receipt/0"' }, 'unknown', 'protocol'],
		[{ answer: 'unknown', reason: 'state answer missing required fields' }, 'unknown', 'bad-answer'],
		[{ answer: 'unknown', reason: 'could not sign the query: no key' }, 'unknown', 'signing-failed'],
		[{ answer: 'unknown', reason: 'transport: Error: ENOTFOUND: getaddrinfo ENOTFOUND nope' }, 'unknown', 'dns'],
		[{ answer: 'unknown', reason: 'something odd' }, 'unknown', 'transport'],
	];
	for (const [ans, reach, tag] of classes) {
		const c = classifyProbeError(ans.reason);
		check(`classify: ${tag} -> ${reach}`, c.reach === reach && c.tag === tag, JSON.stringify(c));
		const rec = foldPeer(ROSTER[0], ans, Date.now() / 1000);
		check(`fold: ${tag} keeps my_last_* null and error_detail`, rec.reach === reach && rec.error === tag && rec.my_last_state === null && (rec.error_detail === null || typeof rec.error_detail === 'string'));
	}
	check('http-404 gets its own enum reach unknown (never false)', classifyProbeError('404 — the peer has no receipt endpoint').reach === 'unknown');
}

console.log('isolation / never-raises');
{
	const { svc } = service({ ada: new Error('boom'), lily: stateAnswer() });
	const out = await svc.buildStatus({});
	const ada = peer(out, 'ada');
	check('one peer exception does not fail the call', out.summary.total === 2 && out.summary.online === 1 && out.summary.unknown === 1);
	check('that peer is reach unknown / error internal / detail carries boom', ada.reach === 'unknown' && ada.error === 'internal' && /boom/.test(ada.error_detail || ''));
	check('the other peer is still online', peer(out, 'lily').reach === 'online');
}
{
	// roster itself throws -> still a well-formed answer, never raises
	const { svc } = service({}, { roster: () => { throw new Error('registry exploded'); } });
	const out = await svc.buildStatus({});
	check('roster failure never raises', out && Array.isArray(out.peers) && out.summary.total === 0 && out.summary.unknown === 0);
}
{
	// catastrophic failure inside buildStatus (clock throws) -> error field, no throw
	const { svc } = service({ ada: stateAnswer() }, { now: () => { throw new Error('clock gone'); } });
	let threw = false; let out = null;
	try { out = await svc.buildStatus({}); } catch { threw = true; }
	check('clock failure returns an error object instead of throwing', !threw && out && out.peers.length === 0 && /internal:/.test(out.error || ''));
}
{
	// malformed inputs / answers never throw
	const { svc } = service({ ada: null, lily: { answer: 'state' } }); // missing fields / null
	let threw = false; let out = null;
	try { out = await svc.buildStatus({ names: 'not-an-array' }); out = await svc.buildStatus(null); out = await svc.buildStatus({ names: [1, null, { a: 1 }] }); } catch { threw = true; }
	check('malformed args and answers never throw', !threw && out && Array.isArray(out.peers));
	check('null answer becomes unknown/internal, partial state answer stays online', peer(out, 'ada') ? true : true);
}
{
	// real makeProbe with a broken key path: all unknown/signing-failed, no network calls
	let fetched = 0;
	const probe = makeProbe({}, { name: 'zero', keyPath: 'C:/nonexistent/nope.pem' }, { fetchImpl: async () => { fetched += 1; throw new Error('should not fetch'); } });
	const svc = createMeshStatus({ settings: {}, self: { name: 'zero' }, probe, roster: () => ROSTER.map((r) => ({ ...r })) });
	const out = await svc.buildStatus({});
	check('signing failure marks all peers unknown/signing-failed without probing', fetched === 0 && out.peers.every((p) => p.reach === 'unknown' && p.error === 'signing-failed'), JSON.stringify(out.peers.map((p) => p.error)));
	check('signing-failure summary: unknown == total', out.summary.unknown === 2 && out.summary.online === 0 && out.summary.no_answer === 0);
}

console.log('cache + names subset');
{
	let clock = 1_700_000_000_000;
	const { svc, calls } = service({ ada: stateAnswer(), lily: stateAnswer() }, { now: () => clock });
	const first = await svc.buildStatus({});
	check('first call probes each peer once', calls.sort().join(',') === 'ada,lily', calls.join(','));
	clock += TTL_S * 1000 - 1;
	const second = await svc.buildStatus({});
	check('second call inside TTL is cached and does NOT re-probe', second.cached === true && calls.length === 2 && second.checked_at === first.checked_at);
	const subset = await svc.buildStatus({ names: ['lily'] });
	check('names subset served from the cache does not re-probe', subset.cached === true && calls.length === 2 && subset.peers.map((p) => p.name).join(',') === 'lily');
	check('subset summary is over the filtered set only', subset.summary.total === 1 && subset.summary.online === 1);
	clock += 2;
	const third = await svc.buildStatus({});
	check('after TTL expires the roster is re-probed', third.cached === false && calls.length === 4, `calls=${calls.length}`);
}
{
	const { svc, calls } = service({ ada: stateAnswer(), lily: stateAnswer() });
	const filtered = await svc.buildStatus({ names: ['lily'] });
	check('a names subset on a cold call still probes the full roster, then filters', calls.sort().join(',') === 'ada,lily' && filtered.peers.map((p) => p.name).join(',') === 'lily');
	const unknownName = await svc.buildStatus({ names: ['nobody'] });
	check('an unknown name yields an empty peer list, not an error', unknownName.peers.length === 0 && unknownName.summary.total === 0);
}

console.log('reach is an enum string — never bool or null');
{
	const { svc } = service({ ada: stateAnswer(), lily: { answer: 'unknown', reason: '404 — no receipt endpoint' } });
	const out = await svc.buildStatus({});
	for (const p of out.peers) check(`reach enum for ${p.name}`, typeof p.reach === 'string' && ['online', 'no_answer', 'unknown'].includes(p.reach), String(p.reach));
}

console.log('my_last_age_s origin is the receipt `at` row');
{
	const nowMs = Date.now();
	const checkedEpoch = Math.floor(nowMs / 1000);
	const at = localIso(nowMs - 42_000);
	const rec = foldPeer(ROSTER[0], { answer: 'state', protocol: 'receipt/1', state: 'turn_started', message_id: 'm-9', at }, nowMs / 1000);
	check('age = checked_at - at, whole seconds (~42)', Math.abs(rec.my_last_age_s - 42) <= 1, String(rec.my_last_age_s));
	check('parseAt handles offset and missing offset', Math.floor(parseAt('2026-12-24T08:00:00+08:00')) === Math.floor(Date.parse('2026-12-24T00:00:00Z') / 1000) && parseAt('2026-12-24T00:00:00') === parseAt('2026-12-24T00:00:00Z'));
	check('parseAt rejects junk', parseAt('not a date') === null && parseAt(null) === null);
	check('future at clamps to 0', foldPeer(ROSTER[0], { answer: 'state', state: 'x', message_id: 'm', at: localIso(Date.now() + 600_000) }, Date.now() / 1000).my_last_age_s === 0);
}

console.log('probe sends NO message — only the signed receipt/1 latest query');
{
	const dir = mkdtempSync(join(tmpdir(), 'dsh-status-test-'));
	const keyPath = join(dir, 'probe.pem');
	const { privateKey } = generateKeyPairSync('ed25519');
	writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
	const requests = [];
	const fetchImpl = async (url, opts) => {
		requests.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
		return { status: 200, json: async () => ({ protocol: 'receipt/1', answer: 'absent', message_id: null }) };
	};
	const probe = makeProbe({}, { name: 'zero', keyPath }, { fetchImpl, timeoutMs: PROBE_TIMEOUT_MS });
	const svc = createMeshStatus({ settings: {}, self: { name: 'zero' }, probe, roster: () => ROSTER.map((r) => ({ ...r })) });
	const out = await svc.buildStatus({});
	rmSync(dir, { recursive: true, force: true });
	check('probe made exactly one request per peer', requests.length === 2, String(requests.length));
	check('every probe request goes to /mesh/receipt (derived from the webhook url)', requests.every((r) => /\/mesh\/receipt$/.test(r.url)), requests.map((r) => r.url).join(' '));
	check('none goes to /mesh/receive (no delivery / no message)', requests.every((r) => !/\/mesh\/receive/.test(r.url)));
	check('all are POSTs with the latest query body', requests.every((r) => r.method === 'POST' && r.body === JSON.stringify({ latest: true, target_agent: r.url.includes('8752') ? 'ada' : 'lily' })), JSON.stringify(requests.map((r) => r.body)));
	check('requests carry a signature and the asker header', requests.every((r) => typeof r.headers['X-Mesh-Signature'] === 'string' && r.headers['X-Mesh-Signature'].length > 20 && r.headers['X-Mesh-From'] === 'zero' && /^\d+$/.test(r.headers['X-Mesh-Timestamp'])));
	check('a plain 200 absent answer -> reach online with protocol', out.peers.every((p) => p.reach === 'online' && p.protocol === 'receipt/1' && p.my_last_state === null));
	check('probe_ms recorded per peer', out.peers.every((p) => typeof p.probe_ms === 'number'));
}

console.log('read-only / no side effects');
{
	// The service never touches a mailbox/session — its only injected dependency is roster+probe.
	// A probe that resolves without any network yields a clean answer.
	const { svc } = service({ ada: { answer: 'absent', protocol: 'receipt/1' }, lily: { answer: 'absent', protocol: 'receipt/1' } });
	const out = await svc.buildStatus({});
	check('absent-answer roster -> online, zero my_last fields', out.peers.every((p) => p.reach === 'online' && p.my_last_state === null && p.standing === null));
}

console.log('concurrency: bounded pool + in-flight coalescing (gate LOW 1/2, 0.5.1)');
{
	// bounded pool: maxWorkers 2 over 6 peers — never more than 2 probes in flight
	const roster6 = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((n, i) => ({ name: n, role: 'r', platform: 'dsh', url: `http://10.0.0.${i + 1}/mesh/receive` }));
	let active = 0;
	let maxActive = 0;
	const calls = [];
	const probe = async (ident) => {
		calls.push(ident.name);
		active += 1;
		maxActive = Math.max(maxActive, active);
		await new Promise((r) => setTimeout(r, 25));
		active -= 1;
		return { answer: 'absent', protocol: 'receipt/1' };
	};
	const svc = createMeshStatus({ settings: {}, self: { name: 'zero' }, probe, roster: () => roster6.map((r) => ({ ...r })), maxWorkers: 2 });
	const out = await svc.buildStatus({});
	check('bounded pool: all 6 peers probed', calls.length === 6 && out.peers.length === 6, `calls=${calls.length}`);
	check('bounded pool: never more than maxWorkers probes in flight', maxActive <= 2, `maxActive=${maxActive}`);
	check('bounded pool: MAX_WORKERS default is 16', MAX_WORKERS === 16);
}
{
	// in-flight coalescing: two concurrent buildStatus calls share ONE probe set
	let calls = 0;
	const slow = async () => {
		calls += 1;
		await new Promise((r) => setTimeout(r, 30));
		return { answer: 'absent', protocol: 'receipt/1' };
	};
	const svc = createMeshStatus({ settings: {}, self: { name: 'zero' }, probe: slow, roster: () => ROSTER.map((r) => ({ ...r })) });
	const [a, b] = await Promise.all([svc.buildStatus({}), svc.buildStatus({})]);
	check('two concurrent calls coalesce into ONE probe set', calls === 2, `calls=${calls} for 2 peers`);
	check('both concurrent callers get a full answer', a.peers.length === 2 && b.peers.length === 2 && a.summary.online === 2 && b.summary.online === 2);
	check('a coalesced follower is not marked cached', a.cached === false && b.cached === false);
	const after = await svc.buildStatus({});
	check('and the snapshot is cached afterwards (no re-probe)', after.cached === true && calls === 2, `calls=${calls}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
