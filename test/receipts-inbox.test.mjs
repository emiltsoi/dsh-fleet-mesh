/**
 * receipts-inbox.test.mjs — the DSH inbox semantics, reproduced (cold-review findings).
 *
 * The earlier flow test emitted splice events BY HAND *after* delivery. In real DSH the inbox splice
 * happens synchronously INSIDE deliverToAgent (agent.followup/steer/inject → inbox.splice →
 * session.append('agent/inbox/spliced') → observers fire before append returns). This file's agent
 * stub emits the whole event sequence inside the delivery call, and replays the REAL inbox
 * projection (@deepseek-ai/dsh-agent-loop/src/inbox.ts):
 *   two queues ('next-turn' | 'next-step'), claims (pending / interrupted), outcome:'canceled'
 *   discards, step/start clearing a claim, turn/end settling or interrupting it, returnClaims
 *   re-inserting to the next-turn head, restoreInterrupted re-inserting an interrupted claim.
 *
 * Scenarios:
 *   S1 synchronous delivery → delivered → turn_started → turn_completed
 *   S2 claimed, then turn ends before step/start (start refused) → turn_aborted (no turn_started)
 *   S3 claim returned to the queue (returnClaims), turn ends aborted → STILL delivered; later take
 *      → turn_started → turn_completed
 *   S4 claim interrupted (turn/end kind interrupted) → stays delivered; restoreInterrupted + take
 *      → turn_started → turn_completed
 *   S5 clear()/remove() outcome:'canceled' → turn_aborted immediately
 *   S6 two queues: a next-step message claimed/taken while a next-turn message is queued →
 *      the queued one is NOT aborted (the C1 false-abort the old removedObserved model produced)
 *   S7 Q4 after restart: a durable-inbox message preserved across connect can still be taken and
 *      completes → turn_started → turn_completed (the C4 "stuck delivered forever" fix)
 *   S8 write-failure counter: absent is never answered while failures are unconfirmed; the
 *      loopback clear action clears durable first and is loopback-only.
 */
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createMeshHandler, normalizeConfig } from '../lib/index.js';
import { signPayload } from '../lib/crypto.mjs';
import { buildEnvelope, wireBody } from '../lib/envelope.mjs';
import { signReceiptQuery } from '../lib/receipt-client.mjs';
import { loadReceiptRows, rowsFor, isoAt } from '../lib/receipts.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
	if (cond) { pass += 1; console.log(`  ok   ${name}`); }
	else { fail += 1; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

const root = mkdtempSync(join(tmpdir(), 'dsh-receipts-inbox-'));
const peers = {};
for (const name of ['zero']) {
	const { privateKey, publicKey } = generateKeyPairSync('ed25519');
	peers[name] = { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }), publicPem: publicKey.export({ type: 'spki', format: 'pem' }) };
	mkdirSync(join(root, name), { recursive: true });
	writeFileSync(join(root, name, 'identity.yaml'), `id: ${name}\ntransports:\n  hermes_webhook:\n    auth:\n      public_key: '${peers[name].publicPem.trim()}'\n`);
}

const sessionId = 'session-lily-1';
const delivered = [];
let onDeliver = null;
const deliver = (m) => { delivered.push(m); if (onDeliver) onDeliver(m); };
const agent = {
	id: sessionId,
	session: { header: { id: sessionId, agentPreset: 'lily', createdAt: 1 } },
	followup: deliver, steer: deliver, inject: deliver,
};
const agents = { list: () => [agent], get: (id) => (id === agent.id ? agent : null) };
let listeners = new Map();
const ctx = { logger: { info() {}, warn() {}, debug() {} }, effect: (fn) => fn(), agents, on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); } };
const emit = (ev) => listeners.get('session/event')({ header: { id: sessionId, agentPreset: 'lily' } }, ev);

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
const settings = normalizeConfig(baseCfg);
let handler = createMeshHandler(ctx, settings);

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

function signedReceive(id, action = 'do', reply = 'yes', ref = null, text = 'hello') {
	const envelope = buildEnvelope({ from: 'zero', to: 'lily', id, action, reply, ref, body: text });
	const raw = Buffer.from(wireBody('zero', envelope));
	const ts = String(Math.floor(Date.now() / 1000));
	const signature = signPayload(createPrivateKey(peers.zero.privatePem), ts, raw);
	return { body: raw, headers: { 'x-mesh-signature': signature, 'x-mesh-timestamp': ts, 'content-type': 'application/json' } };
}
function signedReceipt(from, bodyObj) {
	const rawBody = JSON.stringify(bodyObj);
	const ts = String(Math.floor(Date.now() / 1000));
	const sig = signReceiptQuery(createPrivateKey(peers[from].privatePem), ts, from, rawBody);
	return { body: Buffer.from(rawBody), headers: { 'x-mesh-from': from, 'x-mesh-timestamp': ts, 'x-mesh-signature': sig, 'content-type': 'application/json' } };
}

const readRows = () => loadReceiptRows(settings.receiptsFile).rows.map((r) => ({ ...r }));
const statesOf = (id) => rowsFor(readRows(), id).map((r) => r.state);
const lastOf = (id) => { const r = rowsFor(readRows(), id); return r[r.length - 1] ?? null; };
const splice = (data) => emit({ type: 'agent/inbox/spliced', data });
const insertTurn = (m) => splice({ target: 'next-turn', start: 0, inserted: [{ role: 'user', id: m.id, content: m.content }] });
const claimTurn = (m) => splice({ target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
const take = (m) => emit({ type: 'user/message', data: { role: 'user', id: m.id, content: m.content, source: { kind: 'plugin:dsh-fleet-mesh' } } });
const lastMsg = () => delivered[delivered.length - 1];

// ── S1: synchronous delivery — the splice happens INSIDE deliverToAgent ────────────────────────
{
	onDeliver = (m) => {
		insertTurn(m);
		emit({ type: 'turn/start', data: { turn: 1 } });
		claimTurn(m);
		emit({ type: 'step/start', data: { turn: 1, step: 1 } });
		take(m);
		emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
	};
	const r = await call(handler, 'POST', '/mesh/receive', signedReceive('sync-1', 'do', 'yes'));
	onDeliver = null;
	check('S1: synchronous delivery still returns 200 delivered', r.code === 200 && r.json?.delivered === true, JSON.stringify(r.json));
	check('S1: delivered → turn_started → turn_completed (the splice seen while still inside deliverToAgent)', JSON.stringify(statesOf('sync-1')) === JSON.stringify(['delivered', 'turn_started', 'turn_completed']), JSON.stringify(statesOf('sync-1')));
	check('S1: turn_started carries the session (the take, Q3)', rowsFor(readRows(), 'sync-1')[1].session === sessionId);
	const q = await call(handler, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'sync-1', target_agent: 'lily' }));
	check('S1: query over the wire → state turn_completed, session, sessions, ambiguous false', q.json.answer === 'state' && q.json.state === 'turn_completed' && q.json.session === sessionId && JSON.stringify(q.json.sessions) === JSON.stringify([sessionId]) && q.json.ambiguous === false, JSON.stringify(q.json));
}

// ── S2: claimed, then turn ends before step/start (start refused) → turn_aborted ──────────────
{
	onDeliver = (m) => {
		insertTurn(m);
		emit({ type: 'turn/start', data: { turn: 2 } });
		claimTurn(m); // the claim: a removal without outcome
		emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
	};
	await call(handler, 'POST', '/mesh/receive', signedReceive('claim-abort', 'do', 'yes'));
	onDeliver = null;
	check('S2: claimed then dropped by a non-interrupted turn → turn_aborted, never turn_started/turn_completed', JSON.stringify(statesOf('claim-abort')) === JSON.stringify(['delivered', 'turn_aborted']), JSON.stringify(statesOf('claim-abort')));
	check('S2: the abort carries the session that held the claim', lastOf('claim-abort').session === sessionId);
}

// ── S3: claim returned to the queue (returnClaims) → still delivered; later take completes ─────
{
	onDeliver = (m) => {
		insertTurn(m);
		emit({ type: 'turn/start', data: { turn: 3 } });
		claimTurn(m);
		splice({ target: 'next-turn', start: 0, inserted: [{ role: 'user', id: m.id, content: m.content }] }); // returnClaims
		emit({ type: 'turn/end', data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
	};
	await call(handler, 'POST', '/mesh/receive', signedReceive('returned', 'do', 'yes'));
	onDeliver = null;
	check('S3: a returned claim is NOT aborted — still delivered (it is queued again)', JSON.stringify(statesOf('returned')) === JSON.stringify(['delivered']), JSON.stringify(statesOf('returned')));
	const m = lastMsg();
	emit({ type: 'turn/start', data: { turn: 4 } });
	claimTurn(m);
	emit({ type: 'step/start', data: { turn: 4, step: 1 } });
	take(m);
	emit({ type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } });
	check('S3: the later take completes: delivered → turn_started → turn_completed', JSON.stringify(statesOf('returned')) === JSON.stringify(['delivered', 'turn_started', 'turn_completed']), JSON.stringify(statesOf('returned')));
}

// ── S4: interrupted claim → stays delivered; restoreInterrupted + take → completes ─────────────
{
	onDeliver = (m) => {
		insertTurn(m);
		emit({ type: 'turn/start', data: { turn: 5 } });
		claimTurn(m);
		emit({ type: 'turn/end', data: { turn: 5, reason: { kind: 'interrupted' } } });
	};
	await call(handler, 'POST', '/mesh/receive', signedReceive('interrupted', 'do', 'yes'));
	onDeliver = null;
	check('S4: interrupted turn keeps the claim restorable → stays delivered (no abort)', JSON.stringify(statesOf('interrupted')) === JSON.stringify(['delivered']), JSON.stringify(statesOf('interrupted')));
	const m = lastMsg();
	splice({ target: 'next-turn', start: 0, inserted: [{ role: 'user', id: m.id, content: m.content }] }); // restoreInterrupted
	emit({ type: 'turn/start', data: { turn: 6 } });
	claimTurn(m);
	emit({ type: 'step/start', data: { turn: 6, step: 1 } });
	take(m);
	emit({ type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } });
	check('S4: after restoreInterrupted + take → delivered → turn_started → turn_completed', JSON.stringify(statesOf('interrupted')) === JSON.stringify(['delivered', 'turn_started', 'turn_completed']), JSON.stringify(statesOf('interrupted')));
}

// ── S5: clear()/remove() → outcome:'canceled' discards → turn_aborted immediately ────────────
{
	onDeliver = (m) => { insertTurn(m); };
	await call(handler, 'POST', '/mesh/receive', signedReceive('canceled', 'do', 'yes'));
	onDeliver = null;
	check('S5: a queued message is delivered-only', JSON.stringify(statesOf('canceled')) === JSON.stringify(['delivered']));
	// clear(): the next-step queue is empty (no event); the next-turn queue is cleared with outcome canceled.
	splice({ target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' });
	check('S5: outcome:canceled (clear/remove/replace) → turn_aborted at once, no turn_started', JSON.stringify(statesOf('canceled')) === JSON.stringify(['delivered', 'turn_aborted']), JSON.stringify(statesOf('canceled')));
	check('S5: the canceled abort carries the session that held the queue', lastOf('canceled').session === sessionId);
}

// ── S6: two queues — a next-step message taken while a next-turn message stays queued ─────────
{
	onDeliver = (m) => { insertTurn(m); }; // q-m1 → next-turn queue, no turn
	await call(handler, 'POST', '/mesh/receive', signedReceive('q-m1', 'do', 'yes'));
	onDeliver = (m) => {
		splice({ target: 'next-step', start: 0, inserted: [{ role: 'user', id: m.id, content: m.content }] });
		emit({ type: 'turn/start', data: { turn: 7 } });
		splice({ target: 'next-step', start: 0, removedCount: 1, inserted: [] }); // claim the next-step item
		emit({ type: 'step/start', data: { turn: 7, step: 1 } });
		take(m);
		emit({ type: 'turn/end', data: { turn: 7, reason: { kind: 'max-tokens' } } });
	};
	await call(handler, 'POST', '/mesh/receive', signedReceive('q-m2', 'do', 'yes'));
	onDeliver = null;
	check('S6: the next-step message (claimed, taken, turn ended max-tokens) → turn_aborted', JSON.stringify(statesOf('q-m2')) === JSON.stringify(['delivered', 'turn_started', 'turn_aborted']), JSON.stringify(statesOf('q-m2')));
	check('S6: the queued next-turn message is NOT aborted (the old removedObserved false abort)', JSON.stringify(statesOf('q-m1')) === JSON.stringify(['delivered']), JSON.stringify(statesOf('q-m1')));
}

// ── S7: Q4 after restart — a durable-inbox message preserved at connect can still transition ────
{
	onDeliver = (m) => { insertTurn(m); }; // queued, no turn
	await call(handler, 'POST', '/mesh/receive', signedReceive('restart-1', 'do', 'yes'));
	onDeliver = null;
	const m = lastMsg();
	// the durable session log the connect-time scan reads: the splice still holds restart-1
	const sdir = join(root, 'sessions', '--C-work--', sessionId);
	mkdirSync(sdir, { recursive: true });
	const log = [
		JSON.stringify({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ role: 'user', id: m.id, content: m.content }] } }),
	].join('\n') + '\n';
	writeFileSync(join(sdir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(log, 'utf8')));

	// a fresh handler = a restart/connect
	const listeners2 = new Map();
	const ctx2 = { logger: { info() {}, warn() {}, debug() {} }, effect: (fn) => fn(), agents, on: (name, fn) => { listeners2.set(name, fn); return () => listeners2.delete(name); } };
	const h2 = createMeshHandler(ctx2, settings);
	listeners = listeners2;
	handler = h2; // keep the delivery handler and the event listener on the same instance
	check('S7: connect leaves the durable-inbox-backed delivered row DELIVERED', JSON.stringify(statesOf('restart-1')) === JSON.stringify(['delivered']), JSON.stringify(statesOf('restart-1')));
	// the rebuilt runtime sees the take after the restart
	emit({ type: 'turn/start', data: { turn: 8 } });
	claimTurn(m);
	emit({ type: 'step/start', data: { turn: 8, step: 1 } });
	take(m);
	emit({ type: 'turn/end', data: { turn: 8, reason: { kind: 'completed' } } });
	check('S7: after restart the preserved message still transitions → turn_started → turn_completed', JSON.stringify(statesOf('restart-1')) === JSON.stringify(['delivered', 'turn_started', 'turn_completed']), JSON.stringify(statesOf('restart-1')));
	check('S7: no duplicate delivered row was written by the restart', rowsFor(readRows(), 'restart-1').filter((r) => r.state === 'delivered').length === 1);
	check('S7: turn_started/turn_completed carry the session and the enclosing turn attributed it', rowsFor(readRows(), 'restart-1')[1].session === sessionId && rowsFor(readRows(), 'restart-1')[2].session === sessionId);
}

// ── S8: write-failure counter — never absent while failures are unconfirmed; loopback clear ───
{
	const r2 = join(root, 'r2.jsonl');
	const f2 = join(root, 'r2-failures.json');
	writeFileSync(f2, JSON.stringify({ count: 1, last_at: isoAt(new Date()) }) + '\n');
	const s2 = normalizeConfig({ ...baseCfg, receiptsFile: r2, receiptFailuresFile: f2, sessionRoot: join(root, 'sessions2') });
	const listeners3 = new Map();
	const ctx3 = { logger: { info() {}, warn() {}, debug() {} }, effect: (fn) => fn(), agents, on: (name, fn) => { listeners3.set(name, fn); return () => listeners3.delete(name); } };
	const h3 = createMeshHandler(ctx3, s2);
	const q1 = await call(h3, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'anything-at-all', target_agent: 'lily' }));
	check('S8: no row + receipt_write_failures > 0 → 200 unknown, NEVER absent', q1.code === 200 && q1.json.answer === 'unknown' && q1.json.message_id === 'anything-at-all' && q1.json.receipt_write_failures === 1, JSON.stringify(q1.json));
	const q2 = await call(h3, 'POST', '/mesh/receipt', signedReceipt('zero', { latest: true, target_agent: 'lily' }));
	check('S8: latest with failures and no selectable row → unknown, message_id null', q2.json.answer === 'unknown' && q2.json.message_id === null && q2.json.receipt_write_failures === 1, JSON.stringify(q2.json));
	// the loopback-only explicit clear
	const bad = await call(h3, 'POST', '/mesh/receipt-failures/clear', { remote: '192.168.0.9' });
	check('S8: the clear action from a non-loopback source → 403', bad.code === 403, JSON.stringify(bad.json));
	const ok = await call(h3, 'POST', '/mesh/receipt-failures/clear', { remote: '127.0.0.1' });
	check('S8: the loopback clear succeeds and reports 0 failures', ok.code === 200 && ok.json.status === 'ok' && ok.json.receipt_write_failures === 0, JSON.stringify(ok.json));
	const q3 = await call(h3, 'POST', '/mesh/receipt', signedReceipt('zero', { message_id: 'anything-at-all', target_agent: 'lily' }));
	check('S8: after the clear (zero failures) the same no-row query is absent again', q3.json.answer === 'absent' && q3.json.receipt_write_failures === 0, JSON.stringify(q3.json));
}

// ── S9: step/start opened the claim, then the turn ended BEFORE any user/message ────────────────
{
	const script = (turn, reason) => (m) => {
		insertTurn(m);
		emit({ type: 'turn/start', data: { turn } });
		claimTurn(m);
		emit({ type: 'step/start', data: { turn, step: 1 } });
		// NO user/message: aborted / filtered between step/start and the take (prepareRequest window)
		emit({ type: 'turn/end', data: { turn, reason } });
	};
	onDeliver = script(9, { kind: 'aborted', reason: { kind: 'user' } });
	await call(handler, 'POST', '/mesh/receive', signedReceive('step-abort', 'do', 'yes'));
	check('S9: claimed → step/start → turn ends aborted before user/message → turn_aborted (not stuck delivered)', JSON.stringify(statesOf('step-abort')) === JSON.stringify(['delivered', 'turn_aborted']), JSON.stringify(statesOf('step-abort')));
	onDeliver = script(10, { kind: 'completed' });
	await call(handler, 'POST', '/mesh/receive', signedReceive('step-filtered', 'do', 'yes'));
	onDeliver = null;
	check('S9b: even a completed turn that never took the opened claim → turn_aborted', JSON.stringify(statesOf('step-filtered')) === JSON.stringify(['delivered', 'turn_aborted']), JSON.stringify(statesOf('step-filtered')));
}

// ── S10: restart — the scanned state is keyed by the REAL session id (header record) ───────────
{
	const sdir = join(root, 'sessions', '--C-work--', sessionId);
	const writeLog = (records) => {
		mkdirSync(sdir, { recursive: true });
		const lines = [{ type: 'session', version: 4, id: sessionId }, ...records].map((r) => JSON.stringify(r)).join('\n') + '\n';
		writeFileSync(join(sdir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines, 'utf8')));
	};
	const appendReceipt = (row) => writeFileSync(settings.receiptsFile, JSON.stringify(row) + '\n', { flag: 'a' });
	const freshHandler = () => {
		const ls = new Map();
		const c = { logger: { info() {}, warn() {}, debug() {} }, effect: (fn) => fn(), agents, on: (name, fn) => { ls.set(name, fn); return () => ls.delete(name); } };
		listeners = ls;
		return createMeshHandler(c, settings);
	};

	// S10a: a queued message held across a restart — a post-restart cancel is seen (mirror keyed right)
	writeLog([{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ role: 'user', id: 'um-b1', content: [{ type: 'text', text: '[mesh from zero · id b1-queued · action info · reply no]\nheld' }] }] } }]);
	appendReceipt({ message_id: 'b1-queued', target_agent: 'lily', session: null, state: 'delivered', at: isoAt(new Date()), sender: 'zero', ref: null, reply: 'no', kind: 'message' });
	handler = freshHandler();
	check('S10a: connect keeps the queued b1-queued delivered', JSON.stringify(statesOf('b1-queued')) === JSON.stringify(['delivered']), JSON.stringify(statesOf('b1-queued')));
	splice({ target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' });
	check('S10a: after restart the runtime mirror knew the pre-restart queue → cancel ⇒ turn_aborted', JSON.stringify(statesOf('b1-queued')) === JSON.stringify(['delivered', 'turn_aborted']), JSON.stringify(statesOf('b1-queued')));

	// S10b: active turn across a restart — lastTurn rebuilt; take completes without a new turn/start
	writeLog([
		{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ role: 'user', id: 'um-b2', content: [{ type: 'text', text: '[mesh from zero · id b2-active · action info · reply no]\nin the active turn' }] }] } },
		{ type: 'turn/start', data: { turn: 20 } },
	]);
	appendReceipt({ message_id: 'b2-active', target_agent: 'lily', session: null, state: 'delivered', at: isoAt(new Date()), sender: 'zero', ref: null, reply: 'no', kind: 'message' });
	handler = freshHandler();
	check('S10b: the queued b2-active stays delivered at connect', JSON.stringify(statesOf('b2-active')) === JSON.stringify(['delivered']), JSON.stringify(statesOf('b2-active')));
	const b2content = [{ type: 'text', text: '[mesh from zero · id b2-active · action info · reply no]\nin the active turn' }];
	emit({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } });
	emit({ type: 'step/start', data: { turn: 20, step: 1 } });
	emit({ type: 'user/message', data: { role: 'user', id: 'um-b2', content: b2content, source: { kind: 'plugin:dsh-fleet-mesh' } } });
	emit({ type: 'turn/end', data: { turn: 20, reason: { kind: 'completed' } } });
	check('S10b: active-turn take after restart (no new turn/start) → delivered → turn_started → turn_completed', JSON.stringify(statesOf('b2-active')) === JSON.stringify(['delivered', 'turn_started', 'turn_completed']), JSON.stringify(statesOf('b2-active')));

	// S10c: OLD queued before restart; NEW delivered behind it; head claimed; turn ends before take.
	writeLog([{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ role: 'user', id: 'um-old', content: [{ type: 'text', text: '[mesh from zero · id b3-old · action info · reply no]\nold' }] }] } }]);
	appendReceipt({ message_id: 'b3-old', target_agent: 'lily', session: null, state: 'delivered', at: isoAt(new Date()), sender: 'zero', ref: null, reply: 'no', kind: 'message' });
	handler = freshHandler();
	onDeliver = (m) => {
		splice({ target: 'next-turn', start: 1, inserted: [{ role: 'user', id: m.id, content: m.content }] });
		emit({ type: 'turn/start', data: { turn: 21 } });
		splice({ target: 'next-turn', start: 0, removedCount: 1, inserted: [] }); // claims the HEAD = OLD
		emit({ type: 'step/start', data: { turn: 21, step: 1 } });
		emit({ type: 'turn/end', data: { turn: 21, reason: { kind: 'blocked' } } });
	};
	await call(handler, 'POST', '/mesh/receive', signedReceive('b3-new', 'do', 'yes'));
	onDeliver = null;
	check('S10c: the pre-restart queued OLD (claimed head, dropped before take) → turn_aborted', JSON.stringify(statesOf('b3-old')) === JSON.stringify(['delivered', 'turn_aborted']), JSON.stringify(statesOf('b3-old')));
	check('S10c: NEW (still queued behind OLD) is NOT aborted — the old false-abort bug is gone', JSON.stringify(statesOf('b3-new')) === JSON.stringify(['delivered']), JSON.stringify(statesOf('b3-new')));
}

// ── S11: the per-turn cap resets at the turn boundary (beginTurn was never wired before 0.3.4) ───────
{
	const capCfg = normalizeConfig({
		...baseCfg,
		receiptsFile: join(root, 'receipts-cap.jsonl'),
		receiptFailuresFile: join(root, 'receipts-cap-failures.json'),
		agents: { lily: { preset: 'lily', runawayLimit: 1000, maxInjectedPerTurn: 3, wakeBudgetMs: 0 } },
	});
	handler = createMeshHandler(ctx, capCfg);
	const saveOnDeliver = onDeliver;
	onDeliver = () => {}; // accepted deliveries only reach the receipt row; no inbox events needed here
	const send = async (id) => {
		const r = await call(handler, 'POST', '/mesh/receive', signedReceive(id, 'do', 'no'));
		return r.code + (r.json?.code ? '/' + r.json.code : '');
	};
	const codes = [];
	for (let i = 1; i <= 4; i += 1) codes.push(await send('cap-' + i));
	check('S11: 3 mesh items fill the per-turn cap; the 4th is refused code cap (429)', JSON.stringify(codes) === JSON.stringify(['200', '200', '200', '429/cap']), JSON.stringify(codes));
	emit({ type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } });
	const afterEnd = await send('cap-5');
	check('S11: turn/end resets the per-turn cap — the next send is accepted (was the live 2026-12-18 bug)', afterEnd === '200', afterEnd);
	await send('cap-6');
	await send('cap-7');
	const cappedAgain = await send('cap-8');
	check('S11: a full turn is capped again at 3', cappedAgain === '429/cap', cappedAgain);
	emit({ type: 'turn/start', data: { turn: 8 } });
	const afterStart = await send('cap-9');
	check('S11: turn/start resets the per-turn cap too — the next send is accepted', afterStart === '200', afterStart);
	onDeliver = saveOnDeliver;
}

rmSync(root, { recursive: true, force: true });
console.log('');
console.log(`  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
