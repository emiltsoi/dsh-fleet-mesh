/**
 * receipt-vectors.test.mjs — conformance vectors for receipt/1 against the DSH handler.
 *
 * Fixture: receipt-vectors.fixture.mjs (extracted from conformance/VECTORS.md, verified signatures).
 * The vectors are substrate-neutral snapshots: their `message_id` values are placeholders, and the
 * fixed test clock is TEST_KEY.timestamp (1765800000). The handler is driven with:
 *   - the EXACT signed V1 and V10 request bytes (alice's vector signature, raw 32-byte pub key),
 *   - a clock seam (`settings.now`) pinned to the vector timestamp,
 *   - the vector's test PRIVATE key for additional generated queries as alice.
 * Scenarios that reuse a placeholder id get distinct ids here (documented per block), and state
 * bodies are asserted semantically (answer/state/session/sessions/ambiguous/age_s/reply + field
 * presence/omission), not by literal at/age equality.
 */
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMeshHandler, normalizeConfig } from '../lib/index.js';
import { receiptSigningBytes } from '../lib/receipt-client.mjs';
import { sign } from 'node:crypto';
import { isoAt } from '../lib/receipts.mjs';
import { TEST_KEY, VECTORS } from './receipt-vectors.fixture.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
	if (cond) { pass += 1; console.log(`  ok   ${name}`); }
	else { fail += 1; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

const CLOCK = TEST_KEY.timestamp_unix * 1000; // 1765800000 s — the vectors' fixed clock
const root = mkdtempSync(join(tmpdir(), 'dsh-receipts-vectors-'));

/** alice's raw 32-byte PRIVATE key (the vector's base64) → a KeyObject, PKCS8/DER wrapped. */
function rawPrivateKey(b64) {
	const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(b64, 'base64')]);
	return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}
const ALICE_KEY = rawPrivateKey(TEST_KEY.alice.priv);

/** sign a receipt query as alice (or any peer) with the receipt/1 signing input. */
function signedAs(from, keyObj, bodyObj, timestamp = String(TEST_KEY.timestamp)) {
	const rawBody = JSON.stringify(bodyObj);
	const sig = sign(null, receiptSigningBytes(timestamp, from, rawBody), keyObj).toString('base64');
	return { body: Buffer.from(rawBody), headers: { 'x-mesh-from': from, 'x-mesh-timestamp': timestamp, 'x-mesh-signature': sig, 'content-type': 'application/json' } };
}

// ── peer store: alice with the VECTOR's raw public key; carol and bob with generated keys ──────
const peers = {};
mkdirSync(join(root, 'alice'), { recursive: true });
writeFileSync(join(root, 'alice', 'identity.yaml'), `id: alice\ntransports:\n  hermes_webhook:\n    auth:\n      public_key: '${TEST_KEY.alice.pub}'\n`);
for (const name of ['carol', 'bob']) {
	const { privateKey, publicKey } = generateKeyPairSync('ed25519');
	peers[name] = privateKey;
	mkdirSync(join(root, name), { recursive: true });
	writeFileSync(join(root, name, 'identity.yaml'), `id: ${name}\ntransports:\n  hermes_webhook:\n    auth:\n      public_key: '${publicKey.export({ type: 'spki', format: 'pem' }).trim()}'\n`);
}

const agent = {
	id: 'session-bob-1',
	session: { header: { id: 'session-bob-1', agentPreset: 'bob', createdAt: 1 } },
	followup: () => {}, steer: () => {}, inject: () => {},
};
const ctx = { logger: { info() {}, warn() {}, debug() {} }, effect: (fn) => fn(), agents: { list: () => [agent], get: () => null }, on: () => () => {} };

const settings = normalizeConfig({
	fleetRoot: root,
	allow: ['192.168.0.0/23'],
	refusalLog: join(root, 'refusals.log'),
	deliveryLog: join(root, 'deliveries.log'),
	receiptsFile: join(root, 'receipts.jsonl'),
	receiptFailuresFile: join(root, 'receipts-failures.json'),
	sessionRoot: join(root, 'sessions'),
	agents: { bob: { preset: 'bob' } },
});
// the clock seam: the vector timestamps are fixed at 1765800000
settings.now = () => CLOCK;

function call(handler, method, path, { headers = {}, body = Buffer.alloc(0) } = {}) {
	return new Promise((resolve) => {
		const req = new EventEmitter();
		req.method = method; req.url = path; req.headers = headers; req.socket = { remoteAddress: '127.0.0.1' }; req.destroy = () => {};
		const res = {
			statusCode: 0, headersSent: false,
			writeHead(code) { this.statusCode = code; this.headersSent = true; },
			end(chunk) { const text = chunk ? String(chunk) : ''; if (process.env.RECEIPT_CONFORMANCE_PRINT) console.log('OBSERVED ' + method + ' ' + path + ' -> ' + this.statusCode + ' ' + text); resolve({ code: this.statusCode, json: text ? JSON.parse(text) : null }); },
			destroy() { resolve({ code: this.statusCode, json: null }); },
		};
		handler(req, res);
		setImmediate(() => { if (body.length > 0) req.emit('data', body); req.emit('end'); });
	});
}

const append = (rows) => { writeFileSync(settings.receiptsFile, (rows ?? []).map((r) => JSON.stringify(r) + '\n').join(''), { flag: 'a' }); };
const row = (o) => ({ message_id: 'm', target_agent: 'bob', session: null, state: 'delivered', at: isoAt(new Date(CLOCK - 42000)), sender: 'alice', ref: null, reply: 'yes', kind: 'message', ...o });

let handler = createMeshHandler(ctx, settings);

// ── seed V1's message (the exact vector id) and V10's selected message ──────────────────────────
const M1 = VECTORS.V1.response.body.message_id; // 11111111-1111-1111-1111-111111111111
const M2 = '22222222-2222-2222-2222-222222222222'; // V10's "my most recent message to bob" (placeholder substituted)
const M3 = '33333333-3333-3333-3333-333333333333'; // V2 queued placeholder substituted
const M4 = '44444444-4444-4444-4444-444444444444'; // V3 aborted placeholder substituted
const M5 = '55555555-5555-5555-5555-555555555555'; // V11 two-session placeholder substituted
append([
	row({ message_id: M1, state: 'delivered', session: null, at: isoAt(new Date(CLOCK - 42000)), reply: 'yes' }),
	row({ message_id: M2, state: 'delivered', session: null, at: isoAt(new Date(CLOCK - 41000)), reply: 'yes' }),
	row({ message_id: M1, state: 'turn_started', session: 'sess-1', at: isoAt(new Date(CLOCK - 41000)) }),
	row({ message_id: M2, state: 'turn_started', session: 'sess-1', at: isoAt(new Date(CLOCK - 4000)) }),
	row({ message_id: M1, state: 'turn_completed', session: 'sess-1', at: isoAt(new Date(CLOCK - 5000)) }),
]);

// ── V1 — a completed turn: the EXACT signed vector request ─────────────────────────────────────
{
	const v = VECTORS.V1;
	const headers = Object.fromEntries(Object.entries(v.request.headers).map(([k, val]) => [k.toLowerCase(), val]));
	const r = await call(handler, 'POST', v.request.path, { headers, body: Buffer.from(v.request.raw_body) });
	check('V1: the vector signature verifies over the exact bytes → 200', r.code === 200, JSON.stringify(r.json));
	check('V1: answer state / state turn_completed', r.json.answer === 'state' && r.json.state === 'turn_completed', JSON.stringify(r.json));
	check('V1: message_id and target_agent echoed', r.json.message_id === M1 && r.json.target_agent === 'bob');
	check('V1: session non-null (sess-1); sessions a list; ambiguous false', r.json.session === 'sess-1' && Array.isArray(r.json.sessions) && JSON.stringify(r.json.sessions) === JSON.stringify(['sess-1']) && r.json.ambiguous === false, JSON.stringify(r.json));
	check('V1: age_s >= 0 (42), reply yes, protocol receipt/1', r.json.age_s === 42 && r.json.reply === 'yes' && r.json.protocol === 'receipt/1' && r.json.receipt_write_failures === 0, JSON.stringify(r.json));
	check('V1: required field table exact (no reply/kind extras beyond the table)', JSON.stringify(Object.keys(r.json).sort()) === JSON.stringify(['age_s', 'ambiguous', 'answer', 'at', 'message_id', 'protocol', 'receipt_write_failures', 'reply', 'session', 'sessions', 'state', 'target_agent']), JSON.stringify(Object.keys(r.json).sort()));
}

// ── V10 — latest (predecessor query): the EXACT signed vector request ───────────────────────────
{
	const v = VECTORS.V10;
	const headers = Object.fromEntries(Object.entries(v.request.headers).map(([k, val]) => [k.toLowerCase(), val]));
	const r = await call(handler, 'POST', v.request.path, { headers, body: Buffer.from(v.request.raw_body) });
	check('V10: the vector signature verifies → 200 state', r.code === 200 && r.json.answer === 'state', JSON.stringify(r.json));
	check('V10: latest selects the most recent DELIVERED row in append order → M2', r.json.message_id === M2, JSON.stringify(r.json));
	check('V10: state turn_started, session sess-1, sessions [sess-1], ambiguous false', r.json.state === 'turn_started' && r.json.session === 'sess-1' && JSON.stringify(r.json.sessions) === JSON.stringify(['sess-1']) && r.json.ambiguous === false, JSON.stringify(r.json));
	check('V10: age_s = 41 (total age from the delivered row; not reset by the transition)', r.json.age_s === 41, String(r.json.age_s));
	check('V10: reply yes', r.json.reply === 'yes');
}

// ── V2 — queued, not yet started: state delivered, session null, sessions [] ────────────────────
append([row({ message_id: M3, state: 'delivered', session: null, at: isoAt(new Date(CLOCK - 41000)), reply: 'no' })]);
{
	const r = await call(handler, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { message_id: M3, target_agent: 'bob' }));
	check('V2: state delivered and session is null', r.code === 200 && r.json.answer === 'state' && r.json.state === 'delivered' && r.json.session === null, JSON.stringify(r.json));
	check('V2: sessions [] and ambiguous false; reply no; age_s 41', JSON.stringify(r.json.sessions) === '[]' && r.json.ambiguous === false && r.json.reply === 'no' && r.json.age_s === 41, JSON.stringify(r.json));
	check('V2: message_id echoed', r.json.message_id === M3);
}

// ── V3 — a cancelled turn is turn_aborted, never turn_completed ────────────────────────────────
append([
	row({ message_id: M4, state: 'delivered', session: null, at: isoAt(new Date(CLOCK - 12000)), reply: 'yes' }),
	row({ message_id: M4, state: 'turn_started', session: 'sess-1', at: isoAt(new Date(CLOCK - 11000)) }),
	row({ message_id: M4, state: 'turn_aborted', session: 'sess-1', at: isoAt(new Date(CLOCK - 3000)) }),
]);
{
	const r = await call(handler, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { message_id: M4, target_agent: 'bob' }));
	check('V3: cancellation path yields turn_aborted', r.code === 200 && r.json.answer === 'state' && r.json.state === 'turn_aborted', JSON.stringify(r.json));
	check('V3: never turn_completed; session sess-1; reply yes', r.json.session === 'sess-1' && r.json.reply === 'yes' && r.json.age_s === 12, JSON.stringify(r.json));
}

// ── V11 — two sessions on one message: sessions both, ambiguous true, singular = last row's ─────
append([
	row({ message_id: M5, state: 'delivered', session: null, at: isoAt(new Date(CLOCK - 42000)), reply: 'yes' }),
	row({ message_id: M5, state: 'turn_started', session: 'sess-A', at: isoAt(new Date(CLOCK - 40000)) }),
	row({ message_id: M5, state: 'turn_aborted', session: 'sess-A', at: isoAt(new Date(CLOCK - 30000)) }),
	row({ message_id: M5, state: 'turn_started', session: 'sess-B', at: isoAt(new Date(CLOCK - 20000)) }),
	row({ message_id: M5, state: 'turn_completed', session: 'sess-B', at: isoAt(new Date(CLOCK - 1000)) }),
]);
{
	const r = await call(handler, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { message_id: M5, target_agent: 'bob' }));
	check('V11: both sessions listed, first-appearance order', JSON.stringify(r.json.sessions) === JSON.stringify(['sess-A', 'sess-B']), JSON.stringify(r.json.sessions));
	check('V11: ambiguous true; singular session is the last row\'s (sess-B)', r.json.ambiguous === true && r.json.session === 'sess-B' && r.json.state === 'turn_completed', JSON.stringify(r.json));
}

// ── V4 — no receipt: absent, per-message query echoes the id, state fields omitted ─────────────
{
	const r = await call(handler, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { message_id: 'nope-9999', target_agent: 'bob' }));
	check('V4: absent echoes the queried message_id', r.code === 200 && r.json.answer === 'absent' && r.json.message_id === 'nope-9999', JSON.stringify(r.json));
	check('V4: state/session/sessions/ambiguous/at/age_s/reply are ABSENT', ['state', 'session', 'sessions', 'ambiguous', 'at', 'age_s', 'reply'].every((k) => !(k in r.json)));
	check('V4: required fields are present', r.json.protocol === 'receipt/1' && r.json.target_agent === 'bob' && r.json.receipt_write_failures === 0 && r.json.answer === 'absent');
}

// ── V4b — latest with no prior message from this asker → absent, message_id null ──────────────
{
	const r = await call(handler, 'POST', '/mesh/receipt', signedAs('bob', peers.bob, { latest: true, target_agent: 'bob' }));
	check('V4b: latest with no prior message → absent, message_id null', r.code === 200 && r.json.answer === 'absent' && r.json.message_id === null, JSON.stringify(r.json));
}

// ── V8 — a non-sender asks → 403 (entitlement is against the receipt's sender) —─────────────────
{
	// the doc gives no signature for carol; we sign the same body with carol's own key so the 403 is
	// reached through a verified asker (the entitlement check, not a 401).
	const r = await call(handler, 'POST', '/mesh/receipt', signedAs('carol', peers.carol, { message_id: M1, target_agent: 'bob' }));
	check('V8: a non-sender asking about a message → 403', r.code === 403, JSON.stringify(r.json));
	check('V8: the sender asking the same message is 200 state', (await call(handler, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { message_id: M1, target_agent: 'bob' }))).code === 200);
}

// ── V7d / V9 family — auth and body-shape refusals via the vector test key ───────────────────────
{
	const stale = signedAs('alice', ALICE_KEY, { latest: true, target_agent: 'bob' }, String(TEST_KEY.timestamp_unix - 400));
	const st = await call(handler, 'POST', '/mesh/receipt', stale);
	check('V7d: timestamp outside ±300 s → 401', st.code === 401, JSON.stringify(st.json));

	const unsigned = await call(handler, 'POST', '/mesh/receipt', { headers: { 'content-type': 'application/json' }, body: Buffer.from('{"latest":true,"target_agent":"bob"}') });
	check('V7: unsigned → 401', unsigned.code === 401);

	const g = signedAs('alice', ALICE_KEY, { message_id: M1, target_agent: 'bob' });
	const swapped = await call(handler, 'POST', '/mesh/receipt', { headers: { ...g.headers, 'x-mesh-from': 'carol' }, body: g.body });
	check('V7c: swapped X-Mesh-From → 401', swapped.code === 401);

	check('V9: bad/unknown target_agent → 400 (not 404)', (await call(handler, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { message_id: M1, target_agent: 'nobody' }))).code === 400);
	check('V9b: both message_id and latest → 400', (await call(handler, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { message_id: M1, latest: true, target_agent: 'bob' }))).code === 400);
	check('V9c: latest false → 400', (await call(handler, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { latest: false, target_agent: 'bob' }))).code === 400);
}

// ── V5 — write failure made the record incomplete: unknown; split confirmation ─────────────────
{
	// failures = 3, last failure at CLOCK-10000 (10 s ago). A fresh handler = a fresh connect (the
	// durable marker is read at start).
	writeFileSync(settings.receiptFailuresFile, JSON.stringify({ count: 3, last_at: isoAt(new Date(CLOCK - 10000)) }) + '\n');
	// M6: delivered at CLOCK-30000 (BEFORE the failure at CLOCK-10000) and still held by the durable
	// inbox (a pending splice) so h2's connect leaves it DELIVERED — latest row stays before the failure.
	const M6 = '66666666-6666-6666-6666-666666666666';
	append([row({ message_id: M6, state: 'delivered', session: null, at: isoAt(new Date(CLOCK - 30000)), reply: 'yes' })]);
	const sdir = join(root, 'sessions', '--C-work--', 'session-pending');
	mkdirSync(sdir, { recursive: true });
	writeFileSync(join(sdir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(JSON.stringify({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ role: 'user', id: 'um-6', content: [{ type: 'text', text: '[mesh from alice · id ' + M6 + ' · action info · reply yes]\nstill queued' }] }] } }) + '\n', 'utf8')));
	const h2 = createMeshHandler(ctx, settings); // connect: aborts orphaned states; delivered WITH backing inbox stays
	const rM1 = await call(h2, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { message_id: M1, target_agent: 'bob' }));
	check('V5: a message whose LATEST row is after last_failure_at is confirmed → state (receipt_write_failures 3)', rM1.json.answer === 'state' && rM1.json.state === 'turn_completed' && rM1.json.receipt_write_failures === 3, JSON.stringify(rM1.json));
	const rM6 = await call(h2, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { message_id: M6, target_agent: 'bob' }));
	check('V5: a message whose latest row is before last_failure_at is not confirmed → unknown', rM6.json.answer === 'unknown' && rM6.json.message_id === M6 && rM6.json.receipt_write_failures === 3, JSON.stringify(rM6.json));
	check('V5: an unknown answer omits the state fields and still carries the required ones', !('state' in rM6.json) && !('reply' in rM6.json) && rM6.json.protocol === 'receipt/1' && rM6.json.target_agent === 'bob');
	const rLatest = await call(h2, 'POST', '/mesh/receipt', signedAs('alice', ALICE_KEY, { latest: true, target_agent: 'bob' }));
	check('V5: on a latest query the confirmation is the selected message\'s DELIVERED row → unknown, message_id null, failures 3', rLatest.json.answer === 'unknown' && rLatest.json.message_id === null && rLatest.json.receipt_write_failures === 3, JSON.stringify(rLatest.json));
}

rmSync(root, { recursive: true, force: true });
console.log('');
console.log(`  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
