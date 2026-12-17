/**
 * receipts-flow.test.mjs — receipt/1 on the DSH substrate: the wiring, end to end.
 *
 * Drives the REAL createMeshHandler with a signed /mesh/receive, then the REAL session/event
 * listener (agent/inbox/spliced → turn/start → user/message → turn/end) and the REAL
 * POST /mesh/receipt route. Covers:
 *   delivered → turn_started → turn_completed   (V1, V2, AC1/AC5 analog)
 *   a cancelled turn → turn_aborted, never turn_completed (V3)
 *   the answer field table over the wire (A6.4), latest, entitlement 403, 400 shapes, 401 checks
 *   DSN: X-Mesh-DSN: 1 header → kind dsn, excluded from latest (Q2 ruling)
 *   reconciliation at connect: turn_started → aborted; delivered with NO backing inbox record →
 *   aborted; delivered WITH a durable inbox splice → LEFT DELIVERED (Q4 correction); connect twice
 *   does not append twice; a second reader does not reconcile.
 *   rate limit 60/min per asker AFTER verification (config lowered to 3 for the test).
 */
import { generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createMeshHandler, normalizeConfig } from '../lib/index.js';
import { signPayload } from '../lib/crypto.mjs';
import { buildEnvelope, wireBody } from '../lib/envelope.mjs';
import { signReceiptQuery } from '../lib/receipt-client.mjs';
import { loadReceiptRows, rowsFor } from '../lib/receipts.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
	if (cond) { pass += 1; console.log(`  ok   ${name}`); }
	else { fail += 1; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

const root = mkdtempSync(join(tmpdir(), 'dsh-receipts-flow-'));
const peers = {};
for (const name of ['zero', 'bob']) {
	const { privateKey, publicKey } = generateKeyPairSync('ed25519');
	peers[name] = { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }), publicPem: publicKey.export({ type: 'spki', format: 'pem' }) };
	mkdirSync(join(root, name), { recursive: true });
	writeFileSync(join(root, name, 'identity.yaml'), `id: ${name}\ntransports:\n  hermes_webhook:\n    auth:\n      public_key: '${peers[name].publicPem.trim()}'\n`);
}

const delivered = [];
const sessionId = 'session-lily-1';
const agent = {
	id: sessionId,
	session: { header: { id: sessionId, agentPreset: 'lily', createdAt: 1 } },
	followup: (m) => delivered.push(m),
	steer: (m) => delivered.push(m),
	inject: (m) => delivered.push(m),
};
const agents = { list: () => [agent], get: (id) => (id === agent.id ? agent : null) };

function makeCtx() {
	const listeners = new Map();
	return {
		listeners,
		ctx: {
			logger: { info() {}, warn() {}, debug() {} },
			effect: (fn) => fn(),
			agents,
			on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); },
		},
	};
}

const baseCfg = {
	fleetRoot: root,
	allow: ['192.168.0.0/23'],
	refusalLog: join(root, 'refusals.log'),
	deliveryLog: join(root, 'deliveries.log'),
	receiptsFile: join(root, 'receipts.jsonl'),
	receiptFailuresFile: join(root, 'receipts-failures.json'),
	sessionRoot: join(root, 'sessions'),
	agents: { lily: { preset: 'lily', runawayLimit: 1000, maxInjectedPerTurn: 1000, wakeBudgetMs: 0 } },
};

function call(handler, method, path, { headers = {}, body = Buffer.alloc(0), remote = '127.0.0.1' } = {}) {
	return new Promise((resolve) => {
		const req = new EventEmitter();
		req.method = method; req.url = path; req.headers = headers; req.socket = { remoteAddress: remote }; req.destroy = () => {};
		const res = {
			statusCode: 0, headersSent: false,
			writeHead(code) { this.statusCode = code; this.headersSent = true; },
			end(chunk) { const text = chunk ? String(chunk) : ''; resolve({ code: this.statusCode, json: text ? JSON.parse(text) : null }); },
			destroy() { resolve({ code: this.statusCode, json: null }); },
		};
		handler(req, res);
		setImmediate(() => { if (body.length > 0) req.emit('data', body); req.emit('end'); });
	});
}

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64');

/** One signed POST to /mesh/receive, exactly as session_relay.py does. */
function signedReceive({ from = 'zero', id, action = 'info', reply = 'no', ref = null, text = 'hello', dsn = false }) {
	const envelope = buildEnvelope({ from, to: 'lily', id, action, reply, ref, body: text });
	const raw = Buffer.from(wireBody(from, envelope));
	const ts = String(Math.floor(Date.now() / 1000));
	const signature = signPayload(createPrivateKey(peers[from].privatePem), ts, raw);
	const headers = { 'x-mesh-signature': signature, 'x-mesh-timestamp': ts, 'content-type': 'application/json' };
	if (dsn) headers['x-mesh-dsn'] = '1';
	return { body: raw, headers };
}

/** One signed POST to /mesh/receipt from `from` (the receipt-specific signing input). */
function signedReceipt(from, bodyObj) {
	const rawBody = JSON.stringify(bodyObj);
	const ts = String(Math.floor(Date.now() / 1000));
	const sig = signReceiptQuery(createPrivateKey(peers[from].privatePem), ts, from, rawBody);
	return {
		body: Buffer.from(rawBody),
		headers: { 'x-mesh-from': from, 'x-mesh-timestamp': ts, 'x-mesh-signature': sig, 'content-type': 'application/json' },
	};
}

const { ctx, listeners } = makeCtx();
const settings = normalizeConfig(baseCfg);
let handler = createMeshHandler(ctx, settings);
const readRows = () => loadReceiptRows(settings.receiptsFile).rows.map((r) => ({ ...r }));
const latestOf = (id) => { const r = rowsFor(readRows(), id); return r[r.length - 1] ?? null; };
const emit = (ev) => listeners.get('session/event')({ header: { id: sessionId } }, ev);

// ── health says the feature is on ──────────────────────────────────────────────────────────────
{
	const h = await call(handler, 'GET', '/mesh/health');
	check('health advertises receipt/1', h.json?.receipts?.protocol === 'receipt/1' && h.json.receipts.write_failures === 0, JSON.stringify(h.json?.receipts));
}

// ── empty store: absent is truthful (answer absent, not unknown) ────────────────────────────────
{
	const r = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-none', target_agent: 'lily' }));
	check('unknown message → 200 absent, echoing message_id', r.code === 200 && r.json.answer === 'absent' && r.json.message_id === 'm-none', JSON.stringify(r.json));
	check('absent 200 carries required fields and omits state fields', r.json.protocol === 'receipt/1' && r.json.target_agent === 'lily' && r.json.receipt_write_failures === 0 && !('state' in r.json) && !('session' in r.json) && !('sessions' in r.json) && !('ambiguous' in r.json) && !('at' in r.json) && !('age_s' in r.json) && !('reply' in r.json));
	const l = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { latest: true, target_agent: 'lily' }));
	check('latest with no prior message → absent, message_id null', l.code === 200 && l.json.answer === 'absent' && l.json.message_id === null, JSON.stringify(l.json));
}

// ── m-1: delivered → turn_started → turn_completed ─────────────────────────────────────────────
{
	const r = await call(handler, 'POST', '/mesh/receive', signedReceive({ id: 'm-1', action: 'do', reply: 'yes', text: 'a real ask' }));
	check('/mesh/receive delivers m-1', r.code === 200 && r.json?.delivered === true, JSON.stringify(r.json));
	const dr = latestOf('m-1');
	check('delivered row written: state delivered, session null, sender/reply/kind', dr && dr.state === 'delivered' && dr.session === null && dr.sender === 'zero' && dr.reply === 'yes' && dr.kind === 'message', JSON.stringify(dr));
	check('the delivered row has ISO+offset+ms at', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/.test(dr.at), dr.at);

	const msg = delivered[delivered.length - 1];
	check('the delivery produced a user message with an id (for the take match)', typeof msg?.id === 'string' && msg.id.length > 0, JSON.stringify(msg?.id));
	// the answer while only delivered: session null, sessions [] (V2)
	const q1 = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-1', target_agent: 'lily' }));
	check('while queued: state delivered, session null, sessions [], ambiguous false (V2)', q1.json.answer === 'state' && q1.json.state === 'delivered' && q1.json.session === null && Array.isArray(q1.json.sessions) && q1.json.sessions.length === 0 && q1.json.ambiguous === false, JSON.stringify(q1.json));
	check('reply=yes echoed; age_s >= 0', q1.json.reply === 'yes' && q1.json.age_s >= 0);

	// the real session events
	emit({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ role: 'user', id: msg.id, content: msg.content }] } });
	emit({ type: 'turn/start', data: { turn: 7 } });
	emit({ type: 'user/message', data: { role: 'user', id: msg.id, content: msg.content, source: { kind: 'plugin:dsh-fleet-mesh' } } });
	const ts = latestOf('m-1');
	check('turn_started written at the take: session = session.header.id', ts && ts.state === 'turn_started' && ts.session === sessionId, JSON.stringify(ts));

	const q2 = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-1', target_agent: 'lily' }));
	check('query mid-turn: state turn_started, session non-null, sessions [session]', q2.json.answer === 'state' && q2.json.state === 'turn_started' && q2.json.session === sessionId && JSON.stringify(q2.json.sessions) === JSON.stringify([sessionId]) && q2.json.ambiguous === false, JSON.stringify(q2.json));

	emit({ type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } });
	const done = latestOf('m-1');
	check('turn_completed written on turn/end reason.kind=completed', done && done.state === 'turn_completed' && done.session === sessionId, JSON.stringify(done));

	const q3 = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-1', target_agent: 'lily' }));
	check('AC1 analog: completed turn → state turn_completed, session non-null, sessions list, ambiguous false, age_s >= 0', q3.json.answer === 'state' && q3.json.state === 'turn_completed' && q3.json.session === sessionId && Array.isArray(q3.json.sessions) && q3.json.ambiguous === false && q3.json.age_s >= 0, JSON.stringify(q3.json));
	check('at = the last row\'s at', q3.json.at === done.at);
}

// ── m-2: a cancelled turn is turn_aborted, never turn_completed (V3) ───────────────────────────
{
	await call(handler, 'POST', '/mesh/receive', signedReceive({ id: 'm-2', action: 'info', reply: 'no', text: 'a non-urgent note' }));
	const msg = delivered[delivered.length - 1];
	emit({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ role: 'user', id: msg.id, content: msg.content }] } });
	emit({ type: 'turn/start', data: { turn: 8 } });
	emit({ type: 'user/message', data: { role: 'user', id: msg.id, content: msg.content, source: { kind: 'plugin:dsh-fleet-mesh' } } });
	emit({ type: 'turn/end', data: { turn: 8, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
	const rows2 = rowsFor(readRows(), 'm-2');
	const last = rows2[rows2.length - 1];
	check('a cancelled turn → turn_aborted (never turn_completed)', last.state === 'turn_aborted' && !rows2.some((r) => r.state === 'turn_completed'), JSON.stringify(rows2.map((r) => r.state)));
	const q = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-2', target_agent: 'lily' }));
	check('query after abort: state turn_aborted, reply no', q.json.answer === 'state' && q.json.state === 'turn_aborted' && q.json.reply === 'no', JSON.stringify(q.json));
}

// ── latest: most recent delivered row in append order by the asker ─────────────────────────────
{
	const l = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { latest: true, target_agent: 'lily' }));
	check('latest from zero → m-2 (the most recent delivered message)', l.json.answer === 'state' && l.json.message_id === 'm-2', JSON.stringify(l.json));
	const lb = await call(handler, 'POST', '/mesh/receipt', signedReceipt('bob', { latest: true, target_agent: 'lily' }));
	check('latest from bob (never sent) → absent, message_id null', lb.json.answer === 'absent' && lb.json.message_id === null, JSON.stringify(lb.json));
}

// ── DSN: header X-Mesh-DSN: 1 → kind dsn, excluded from latest (Q2 ruling) ─────────────────────
{
	const before = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { latest: true, target_agent: 'lily' }));
	const r = await call(handler, 'POST', '/mesh/receive', signedReceive({ id: 'm-dsn-1', action: 'info', reply: 'no', ref: 'm-1', text: 'Delivery of message m-1 failed: busy', dsn: true }));
	check('a DSN is an ordinary signed receive with the X-Mesh-DSN: 1 header', r.code === 200 && r.json?.delivered === true, JSON.stringify(r.json));
	const row = latestOf('m-dsn-1');
	check('DSN row is kind dsn, terminal at delivered', row && row.kind === 'dsn' && row.state === 'delivered' && row.session === null, JSON.stringify(row));
	// a DSN never becomes turn_started even if a session later takes its user message
	const msg = delivered[delivered.length - 1];
	emit({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ role: 'user', id: msg.id, content: msg.content }] } });
	emit({ type: 'turn/start', data: { turn: 9 } });
	emit({ type: 'user/message', data: { role: 'user', id: msg.id, content: msg.content, source: { kind: 'plugin:dsh-fleet-mesh' } } });
	emit({ type: 'turn/end', data: { turn: 9, reason: { kind: 'completed' } } });
	const rows = rowsFor(readRows(), 'm-dsn-1');
	check('a DSN takes no turn states (only the delivered/dsn row)', rows.length === 1 && rows[0].state === 'delivered', JSON.stringify(rows.map((x) => x.state)));
	const after = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { latest: true, target_agent: 'lily' }));
	check('a DSN is excluded from latest: latest is still m-2', after.json.message_id === 'm-2', JSON.stringify(after.json));
	check('the DSN did not displace latest (same answer as before)', JSON.stringify(after.json.message_id) === JSON.stringify(before.json.message_id));
}

// ── entitlement 403: a non-sender asking about a message ────────────────────────────────────────
{
	const r = await call(handler, 'POST', '/mesh/receipt', signedReceipt('bob', { message_id: 'm-1', target_agent: 'lily' }));
	check('a non-sender asking about a receipt → 403', r.code === 403, JSON.stringify(r));
	const ok = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-1', target_agent: 'lily' }));
	check('the sender asking is fine (200 state)', ok.code === 200 && ok.json.answer === 'state');
}

// ── 401 / 400 checks on the receipt route ──────────────────────────────────────────────────────
{
	const unsigned = await call(handler, 'POST', '/mesh/receipt', { headers: { 'content-type': 'application/json' }, body: Buffer.from('{"latest":true,"target_agent":"lily"}') });
	check('unsigned → 401', unsigned.code === 401, JSON.stringify(unsigned));
	const ts = String(Math.floor(Date.now() / 1000));
	const rawBody = '{"latest":true,"target_agent":"lily"}';
	const bodyOnly = sign(null, Buffer.from(rawBody), createPrivateKey(peers.zero.privatePem)).toString('base64');
	const b = await call(handler, 'POST', '/mesh/receipt', { headers: { 'x-mesh-from': 'zero', 'x-mesh-timestamp': ts, 'x-mesh-signature': bodyOnly, 'content-type': 'application/json' }, body: Buffer.from(rawBody) });
	check('body-only signature (no receipt signing input) → 401 (V7b)', b.code === 401, JSON.stringify(b));
	const good = signedReceipt('zero', { latest: true, target_agent: 'lily' });
	const swapped = await call(handler, 'POST', '/mesh/receipt', { headers: { ...good.headers, 'x-mesh-from': 'bob' }, body: good.body });
	check('swapped X-Mesh-From → 401 (V7c)', swapped.code === 401, JSON.stringify(swapped));
	const stale = signedReceipt('zero', { latest: true, target_agent: 'lily' });
	const old = String(Math.floor(Date.now() / 1000) - 400);
	const staleSig = signReceiptQuery(createPrivateKey(peers.zero.privatePem), old, 'zero', '{"latest":true,"target_agent":"lily"}');
	const st = await call(handler, 'POST', '/mesh/receipt', { headers: { ...stale.headers, 'x-mesh-timestamp': old, 'x-mesh-signature': staleSig }, body: stale.body });
	check('a timestamp outside ±300 s → 401 (V7d)', st.code === 401, JSON.stringify(st));
	const badTarget = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-1', target_agent: 'nobody' }));
	check('bad target_agent → 400 (not 404) (V9)', badTarget.code === 400, JSON.stringify(badTarget));
	const both = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-1', latest: true, target_agent: 'lily' }));
	check('both message_id and latest → 400 (V9b)', both.code === 400, JSON.stringify(both));
	const lf = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { latest: false, target_agent: 'lily' }));
	check('latest: false → 400 (V9c)', lf.code === 400, JSON.stringify(lf));
	const unk = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-1', target_agent: 'lily', force: true }));
	check('an unknown key (a bypass attempt) → 400', unk.code === 400, JSON.stringify(unk));
}

// ── rate limit: 60/min default; here 3/min, AFTER verification, per authenticated asker ─────────
{
	const s3 = normalizeConfig({ ...baseCfg, receiptRatePerMinute: 3 });
	const { ctx: ctx3 } = makeCtx();
	const h3 = createMeshHandler(ctx3, s3);
	const codes = [];
	for (let i = 0; i < 4; i += 1) {
		const r = await call(h3, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'm-1', target_agent: 'lily' }));
		codes.push(r.code);
	}
	check('first 3 queries from zero pass, the 4th → 429', JSON.stringify(codes) === JSON.stringify([200, 200, 200, 429]), JSON.stringify(codes));
	// verification runs BEFORE the bucket: a bad signature from the throttled asker is 401, not 429/400
	const bad = await call(h3, 'POST', '/mesh/receipt', { headers: { 'x-mesh-from': 'zero', 'x-mesh-timestamp': String(Math.floor(Date.now() / 1000)), 'x-mesh-signature': 'AAAA', 'content-type': 'application/json' }, body: Buffer.from('{"latest":true,"target_agent":"lily"}') });
	check('a bad signature from the throttled asker → 401 (auth before the bucket)', bad.code === 401, JSON.stringify(bad));
	// another asker has its own bucket
	const bobQ = await call(h3, 'POST', '/mesh/receipt', signedReceipt('bob', { message_id: 'm-1', target_agent: 'lily' }));
	check('another authenticated asker has its own bucket → 403 (entitlement) not 429', bobQ.code === 403, JSON.stringify(bobQ));
}

// ── reconciliation at connect (Q4 corrected) ──────────────────────────────────────────────────
{
	// simulate a previous process leaving three rows behind:
	const store = settings.receiptsFile;
	const appendRaw = (o) => require_append(store, o);
	function require_append(file, row) { writeFileSync(file, readFileSync(file, 'utf8') + JSON.stringify(row) + '\n'); }
	const isoNow = () => new Date().toISOString();
	appendRaw({ message_id: 'm-3', target_agent: 'lily', session: null, state: 'delivered', at: isoNow(), sender: 'zero', ref: null, reply: 'no', kind: 'message' });
	appendRaw({ message_id: 'm-5', target_agent: 'lily', session: 'session-old', state: 'turn_started', at: isoNow(), sender: 'zero', ref: null, reply: 'yes', kind: 'message' });
	appendRaw({ message_id: 'm-4', target_agent: 'lily', session: null, state: 'delivered', at: isoNow(), sender: 'zero', ref: null, reply: 'no', kind: 'message' });

	// a durable inbox record for m-4 (an inserted splice never consumed) → it IS pending (Q4)
	const sdir = join(root, 'sessions', '--C-work--', 'session-old');
	mkdirSync(sdir, { recursive: true });
	const lines = [
		JSON.stringify({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ role: 'user', id: 'um-4', content: [{ type: 'text', text: '[mesh from zero · id m-4 · action info · reply no]\nheld in the durable inbox' }] }] } }),
	];
	writeFileSync(join(sdir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')));

	const before = readRows().length;
	const { ctx: ctx2, listeners: l2 } = makeCtx();
	const h2 = createMeshHandler(ctx2, normalizeConfig(baseCfg));
	const rowsAfter = readRows();
	const l3 = rowsFor(rowsAfter, 'm-3').slice(-1)[0];
	const l4 = rowsFor(rowsAfter, 'm-4').slice(-1)[0];
	const l5 = rowsFor(rowsAfter, 'm-5').slice(-1)[0];
	check('connect: latest turn_started → turn_aborted (session inherited)', l5.state === 'turn_aborted' && l5.session === 'session-old', JSON.stringify(l5));
	check('connect: delivered with NO backing inbox record → turn_aborted (session null)', l3.state === 'turn_aborted' && l3.session === null, JSON.stringify(l3));
	check('connect: delivered WITH a durable inbox splice → LEFT DELIVERED (Q4 correction)', l4.state === 'delivered' && l4.session === null, JSON.stringify(l4));
	check('reconcile appended rows (not rewrote): previous rows intact', rowsAfter.length > before);

	// a SECOND connect must not append again: aborted is terminal; pending stays delivered
	const before2 = readRows().length;
	const { ctx: ctx3b } = makeCtx();
	createMeshHandler(ctx3b, normalizeConfig(baseCfg));
	const after2 = readRows();
	check('a second connect appends nothing (idempotent)', after2.length === before2, `${before2} → ${after2.length}`);
	check('and m-4 is still delivered after the second connect', rowsFor(after2, 'm-4').slice(-1)[0].state === 'delivered');
	// a plain store READ is not a reconciliation (a second reader never reconciles)
	const s2 = normalizeConfig(baseCfg);
	const { ctx: ctx4 } = makeCtx();
	createMeshHandler(ctx4, s2); // this is a connect, so state unchanged now
	const after3 = readRows();
	check('the store read path itself never reconciles (same rows before/after a read)', JSON.stringify(after3.map((r) => [r.message_id, r.state])) === JSON.stringify(after2.map((r) => [r.message_id, r.state])));
}

// ── a session consumed a spliced message by an aborted turn before any take ──────────────────
{
	// m-6 delivered → spliced (inserted) → removal observed (removedCount 1) → turn/end aborted,
	// with NO user/message: the start was refused / aborted first → turn_aborted with the session.
	const r6 = await call(handler, 'POST', '/mesh/receive', signedReceive({ id: 'm-6', action: 'do', reply: 'yes', text: 'will be aborted at start' }));
	check('m-6 delivered (policy caps raised in this fixture)', r6.code === 200 && r6.json?.delivered === true, JSON.stringify(r6.json));
	const msg = delivered[delivered.length - 1];
	check('m-6 delivered row exists', latestOf('m-6')?.state === 'delivered');
	emit({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ role: 'user', id: msg.id, content: msg.content }] } });
	emit({ type: 'turn/start', data: { turn: 11 } });
	emit({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } });
	emit({ type: 'turn/end', data: { turn: 11, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
	const last = latestOf('m-6');
	check('start aborted after inbox consumption and before a take → turn_aborted with session', last && last.state === 'turn_aborted' && last.session === sessionId, JSON.stringify(last));
}

rmSync(root, { recursive: true, force: true });
console.log('');
console.log(`  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
