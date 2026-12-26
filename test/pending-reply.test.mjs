// pending-reply marker (WO-20261215-2; hermes-mesh 0.1.32 parity), DSH half.
//
//   node test/pending-reply.test.mjs
//
// The ledger (`pending-replies.json` beside receipts.jsonl by default) is one entry per pending
// outbound reply=yes message id. Every mesh_send response carries `pending_reply`:
//   clear | pending {count, oldest{id,sent_at,age_s}, note} | unknown {note}
// computed PRE-send; a failed check reads unknown, never clear; warns only, never refuses.
import { createServer } from 'node:http';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PendingReplyStore } from '../lib/pending.mjs';
import { createToolDescriptors, pendingReplyView } from '../lib/tools.mjs';
import { createMeshHandler, normalizeConfig } from '../lib/index.js';
import { buildEnvelope, wireBody, parseEnvelope } from '../lib/envelope.mjs';
import { signPayload } from '../lib/crypto.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
	if (cond) {
		pass += 1;
		console.log(`  ok   ${name}`);
	} else {
		fail += 1;
		console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
	}
}
const eq = (name, actual, expected) => check(name, JSON.stringify(actual) === JSON.stringify(expected), `actual ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`);

const root = mkdtempSync(join(tmpdir(), 'dsh-pending-reply-'));

// ── the ledger as a rule (injectable clock) ────────────────────────────────────────────────
console.log('\nthe pending-reply ledger');
{
	const file = join(root, 'store', 'pending-replies.json');
	const clock = { ms: 1_800_000_000_000 };
	const store = new PendingReplyStore(file, { now: () => clock.ms });
	const state = () => store.load().state;

	eq('a missing ledger reads clear (no write failures)', store.check('cleopatra'), { state: 'clear', peer: 'cleopatra' });
	eq('noteSent records a delivered reply=yes', await store.noteSent('m-1', 'Cleopatra', { action: 'do' }), true);
	const p = store.check('Cleopatra');
	eq('the first reply=yes reads clear, then the next send reads pending', [p.state, p.peer, p.count], ['pending', 'cleopatra', 1]);
	eq('oldest names the message id, sent_at and age_s', [p.oldest.id, p.oldest.sent_at, p.oldest.age_s], ['m-1', clock.ms / 1000, 0]);
	check('the note carries the §Pending-Reply instruction', p.note.includes('§Pending-Reply') && p.note.includes('m-1') && p.note.includes('unanswered reply=yes to cleopatra'));

	clock.ms += 12_345;
	eq('age_s is measured from sent_at, 1-decimal seconds', store.check('cleopatra').oldest.age_s, 12.3);
	check('the note says int(age)s ago', store.check('cleopatra').note.includes('12s ago'));

	await store.noteSent('m-2', 'cleopatra', { action: 'info' });
	await store.noteSent('m-3', 'bob', { action: 'do' });
	eq('count counts only this peer; oldest is the earliest entry', [store.check('cleopatra').count, store.check('cleopatra').oldest.id, store.check('bob').count], [2, 'm-1', 1]);
	eq('noteSent of an id already on file is idempotent (true, no duplicate)', [await store.noteSent('m-1', 'cleopatra'), store.check('cleopatra').count], [true, 2]);

	clock.ms += 10 * 86400 * 1000;
	const old = store.check('cleopatra');
	eq('NO TTL: ten days later the marker is still pending', [old.state, old.count, old.oldest.id], ['pending', 2, 'm-1']);
	check('and the note reports the large age', old.oldest.age_s >= 10 * 86400 - 1);

	// clear by ref: whatever the reply label; sender must match when given.
	eq('clearByRef from the wrong sender clears nothing', await store.clearByRef('m-1', { sender: 'bob' }), 0);
	eq('and the entry is still there', store.check('cleopatra').count, 2);
	eq('clearByRef with an empty ref clears nothing', await store.clearByRef('', { sender: 'cleopatra' }), 0);
	eq('clearByRef with an unmatched ref clears nothing', await store.clearByRef('nope', { sender: 'cleopatra' }), 0);
	eq('clearByRef from the peer clears exactly that entry', await store.clearByRef('m-1', { sender: 'cleopatra' }), 1);
	eq('leaving the other entry for that peer', [store.check('cleopatra').count, store.check('cleopatra').oldest.id], [1, 'm-2']);
	eq('and bob is untouched', store.check('bob').count, 1);

	// reply=end from a peer closes the obligation to that peer.
	eq('clearForPeer clears every entry for that peer', await store.clearForPeer('cleopatra'), 1);
	eq('cleopatra is clear now; bob still pending', [store.check('cleopatra').state, store.check('bob').state], ['clear', 'pending']);

	// explicit recorded override: append-only overrides[], clears that peer's entries.
	const ov = await store.applyOverride('bob', '  shipped by hand  ');
	eq('applyOverride reports overridden + cleared', ov, { overridden: true, cleared: 1 });
	const after = state();
	eq('the override is recorded with the trimmed reason and cleared ids', [after.pending.length, after.overrides.length, after.overrides[0].peer, after.overrides[0].reason, after.overrides[0].cleared], [0, 1, 'bob', 'shipped by hand', ['m-3']]);
	eq('whitespace-only reason is NOT an override', await store.applyOverride('bob', '   '), { overridden: false, cleared: 0 });
	eq('and records nothing', state().overrides.length, 1);
	eq('the ledger shape is hermes-compatible: {version:1, pending:[], overrides:[]}', [state().version, Array.isArray(state().pending), Array.isArray(state().overrides)], [1, true, true]);
	eq('the lock file is released after writes', existsSync(`${file}.lock`), false);
}

// ── failed checks read unknown, never clear; write failures are LOUD ──────────────────────
console.log('\nfailed reads and writes');
{
	const dir = join(root, 'fail');
	mkdirSync(dir, { recursive: true });
	const file = join(dir, 'pending-replies.json');
	const logs = [];
	const store = new PendingReplyStore(file, { logger: (m) => logs.push(m) });
	writeFileSync(file, '{not json', 'utf8');
	const corrupt = store.check('cleopatra');
	eq('corrupt ledger → unknown, never clear', corrupt.state, 'unknown');
	check('the note says this is NOT a clear', corrupt.note.includes('NOT a clear') && corrupt.note.includes('ledger corrupt'));
	const shaped = join(dir, 'shape.json');
	writeFileSync(shaped, JSON.stringify({ version: 1, pending: 'nope' }), 'utf8');
	eq('wrong-shaped ledger → unknown', new PendingReplyStore(shaped).check('x').state, 'unknown');

	// missing ledger while write failures are on record is NOT evidence of clear.
	const markerFile = join(dir, 'missing.write-failures.json');
	writeFileSync(markerFile, JSON.stringify({ count: 2, last_at: Date.now() / 1000 }), 'utf8');
	const missing = new PendingReplyStore(join(dir, 'missing.json'), { failureMarkerFile: markerFile });
	const m = missing.check('cleopatra');
	eq('missing ledger + write failures on record → unknown', m.state, 'unknown');
	check('note explains absence is not evidence of clear', m.note.includes('missing while write failures') && m.note.includes('not evidence of clear'));
	eq('clearWriteFailures clears the durable marker first', missing.clearWriteFailures(), { ok: true });
	eq('then a missing ledger reads clear again', missing.check('cleopatra').state, 'clear');

	// write failure: the path's parent is a FILE, so lock/write cannot be created.
	const blocker = join(dir, 'not-a-dir');
	writeFileSync(blocker, 'x', 'utf8');
	const badFile = join(blocker, 'pending-replies.json');
	const badLogs = [];
	const badMarker = join(dir, 'bad-write-failures.json');
	const bad = new PendingReplyStore(badFile, { failureMarkerFile: badMarker, logger: (x) => badLogs.push(x) });
	eq('noteSent on an unwritable ledger returns false', await bad.noteSent('m-1', 'cleopatra'), false);
	eq('the write failure counter is incremented', bad.failures().count >= 1, true);
	check('and the failure is loud (logger warned)', badLogs.some((l) => l.includes('write FAILED') && l.includes('NOT on file')));
	eq('and the durable failure marker was attempted', existsSync(bad.failureMarkerFile), true);
	eq('check on missing ledger with failures on record → unknown', bad.check('cleopatra').state, 'unknown');
	const badOv = await bad.applyOverride('cleopatra', 'reason');
	eq('a failed override echoes overridden:false, cleared:0', badOv, { overridden: false, cleared: 0 });

	// a corrupt ledger is quarantined by a mutating op, never fatal.
	const qfile = join(dir, 'quarantine.json');
	writeFileSync(qfile, 'garbage', 'utf8');
	const q = new PendingReplyStore(qfile, { logger: () => {} });
	eq('a mutating op on a corrupt ledger succeeds by starting fresh', await q.noteSent('m-9', 'x'), true);
	eq('the corrupt file is moved aside', existsSync(`${qfile}.corrupt`), true);
	eq('and the new entry is on file', q.check('x').oldest.id, 'm-9');
}

// ── mesh_send flow: pending_reply on every response, set/clear semantics ─────────────────
const fleetRoot = join(root, 'fleet');
mkdirSync(fleetRoot, { recursive: true });
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
const keyPath = join(root, 'linda.pem');
writeFileSync(keyPath, privPem);
const identityFor = (name, url) => `id: ${name}\nname: ${name}\nrole: Fixture\ntransports:\n  hermes_webhook:\n    url: ${url}\n    auth:\n      public_key: '${pubPem.trim()}'\n`;

const receiveCalls = {};
const receiveMode = { cleopatra: 'ok', bob: 'ok', hard: 'hard401' };
const peerServer = createServer((req, res) => {
	const chunks = [];
	req.on('data', (c) => chunks.push(c));
	req.on('end', () => {
		const send = (code, obj) => {
			res.writeHead(code, { 'content-type': 'application/json' });
			res.end(JSON.stringify(obj));
		};
		const m = /^\/p\/([^/]+)\/mesh\/(receipt|receive)$/.exec(req.url ?? '');
		if (!m) return send(404, { error: 'no route' });
		const [, name, kind] = m;
		if (kind === 'receipt') return send(200, { protocol: 'receipt/1', target_agent: name, answer: 'absent' });
		receiveCalls[name] = (receiveCalls[name] ?? 0) + 1;
		if (receiveMode[name] === 'hard401') return send(401, { error: 'unauthorized' });
		return send(200, { status: 'ok', delivered: true, mode: 'inject', to: name });
	});
});
await new Promise((r) => peerServer.listen(0, '127.0.0.1', r));
const peerBase = `http://127.0.0.1:${peerServer.address().port}`;
for (const name of ['cleopatra', 'bob', 'hard']) {
	mkdirSync(join(fleetRoot, name), { recursive: true });
	writeFileSync(join(fleetRoot, name, 'identity.yaml'), identityFor(name, `${peerBase}/p/${name}/mesh/receive`));
}
// a peer whose port is closed: receipt query unknown, delivery UNCONFIRMED (unreachable).
const deadServer = createServer(() => {});
await new Promise((r) => deadServer.listen(0, '127.0.0.1', r));
const deadPort = deadServer.address().port;
await new Promise((r) => deadServer.close(r));
mkdirSync(join(fleetRoot, 'unreachable'), { recursive: true });
writeFileSync(join(fleetRoot, 'unreachable', 'identity.yaml'), identityFor('unreachable', `http://127.0.0.1:${deadPort}/mesh/receive`));

const toolsLedger = join(root, 'linda-pending-replies.json');
const settings = normalizeConfig({ allowLoopback: true,
	fleetRoot,
	refusalLog: join(root, 'refusals.log'),
	deliveryLog: join(root, 'deliveries.log'),
	sessionRoot: join(root, 'sessions'),
	receiptsFile: join(root, 'linda-receipts.jsonl'),
	receiptFailuresFile: join(root, 'linda-receipts-failures.json'),
	findingBudgetFile: join(root, 'linda-finding-budget.jsonl'),
	pendingRepliesFile: toolsLedger,
	agents: { linda: { preset: 'linda', keyPath, url: `${peerBase}/p/linda/mesh/receive` } },
});
const tools = Object.fromEntries(createToolDescriptors(settings).map((d) => [d.name, d]));
const ledgerStore = () => new PendingReplyStore(toolsLedger);
const pendingEntries = (peer) => (ledgerStore().load().state?.pending ?? []).filter((e) => e.peer === peer);
const resetToolsLedger = () => {
	for (const f of [toolsLedger, `${toolsLedger}.lock`, toolsLedger.replace(/\.json$/, '.write-failures.json'), `${toolsLedger}.corrupt`]) {
		try {
			unlinkSync(f);
		} catch {
			/* absent */
		}
	}
};

console.log('\nmesh_send — pending_reply is three-valued and computed PRE-send');
resetToolsLedger();
{
	// reply=no never sets a marker (no ledger on disk at all → clear).
	const no = await tools.mesh_send.execute({ agent: 'bob', message: 'just a notice', action: 'info', reply: 'no' });
	eq('a reply=no send delivers and reads clear', [no.state, no.pending_reply?.state], ['delivered', 'clear']);
	eq('and sets no marker', pendingEntries('bob').length, 0);

	// first reply=yes reads clear (pre-send); the NEXT send reads pending.
	const first = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'a question', action: 'do', reply: 'yes' });
	eq('the first reply=yes carries pending_reply clear — it does not answer itself', [first.state, first.pending_reply.state], ['delivered', 'clear']);
	const firstEntry = pendingEntries('cleopatra');
	eq('the marker is on file after delivery: one entry for the message id', [firstEntry.length, firstEntry[0].id, firstEntry[0].peer, firstEntry[0].action], [1, first.message_id, 'cleopatra', 'do']);

	const second = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'a follow-up while waiting', action: 'info', reply: 'no' });
	eq('the next send is WARNED (pending) but still delivered (never refused)', [second.state, second.pending_reply.state, second.pending_reply.count], ['delivered', 'pending', 1]);
	eq('pending_reply points at the oldest unanswered id', second.pending_reply.oldest.id, first.message_id);
	check('pending_reply carries age_s and the §Pending-Reply note', Number.isFinite(second.pending_reply.oldest.age_s) && second.pending_reply.note.includes('§Pending-Reply'));
	eq('a different peer reads clear', (await tools.mesh_send.execute({ agent: 'bob', message: 'hi bob', action: 'info', reply: 'no' })).pending_reply.state, 'clear');

	// explicit recorded override: pre-send view is still pending; overridden echoes what was recorded.
	const beforeOverrides = (ledgerStore().load().state?.overrides ?? []).length;
	const ov = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'override and continue', action: 'info', reply: 'no', override_pending: '  reviewed by hand  ' });
	eq('override_pending send delivers', ov.state, 'delivered');
	eq('pending_reply was computed pre-send (pending) and echoes overridden:true', [ov.pending_reply.state, ov.pending_reply.overridden], ['pending', true]);
	eq('the override cleared the pending entry', pendingEntries('cleopatra').length, 0);
	const ovs = ledgerStore().load().state?.overrides ?? [];
	eq('the override is append-only with the trimmed reason + cleared id', [ovs.length - beforeOverrides, ovs[ovs.length - 1].peer, ovs[ovs.length - 1].reason, ovs[ovs.length - 1].cleared], [1, 'cleopatra', 'reviewed by hand', [first.message_id]]);
	eq('and the next send reads clear', (await tools.mesh_send.execute({ agent: 'cleopatra', message: 'after override', action: 'info', reply: 'no' })).pending_reply.state, 'clear');

	// whitespace-only override is not an override: pending stays, no echo, no record.
	const q2 = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'new question', action: 'do', reply: 'yes' });
	eq('another reply=yes reads clear and records a new pending id', [q2.pending_reply.state, pendingEntries('cleopatra').length], ['clear', 1]);
	const ovCount = (ledgerStore().load().state?.overrides ?? []).length;
	const ws = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'whitespace override', action: 'info', reply: 'no', override_pending: '   ' });
	eq('whitespace override sends and still reads pending', [ws.state, ws.pending_reply.state], ['delivered', 'pending']);
	eq('and does NOT echo overridden', Object.prototype.hasOwnProperty.call(ws.pending_reply, 'overridden'), false);
	eq('and records no override / leaves the pending entry', [(ledgerStore().load().state?.overrides ?? []).length, pendingEntries('cleopatra').length], [ovCount, 1]);

	// a refused send never echoes overridden (and the override block is not reached).
	const refused = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'bad door', action: 'info', reply: 'no', session: 'a b', override_pending: 'should not record' });
	eq('a send refused at argument validation does not apply the override', [refused.status, Object.prototype.hasOwnProperty.call(refused.pending_reply, 'overridden'), pendingEntries('cleopatra').length], ['invalid_session', false, 1]);
	const refused2 = await tools.mesh_send.execute({ agent: 'nobody', message: 'x', action: 'info', reply: 'no', override_pending: 'should not record' });
	eq('an unknown-peer refusal carries pending_reply (clear for that peer) and no overridden', [refused2.status, refused2.pending_reply?.state, Object.prototype.hasOwnProperty.call(refused2.pending_reply ?? {}, 'overridden')], ['unknown-peer', 'clear', false]);
	eq('the override record count is unchanged by refused sends', (ledgerStore().load().state?.overrides ?? []).length, ovCount);

	// every response carries pending_reply, including not-configured.
	resetToolsLedger();
	const noIdentity = createToolDescriptors({ ...settings, agents: {} })[1];
	const nc = await noIdentity.execute({ agent: 'cleopatra', message: 'x' });
	eq('not-configured response also carries pending_reply', [nc.status, nc.pending_reply?.state], ['not-configured', 'clear']);
	eq('no agent argument → unknown with a note (check did not run)', [pendingReplyView(settings, '').state, typeof pendingReplyView(settings, '').note], ['unknown', 'string']);

	// a stale marker (10 days old) still warns and never blocks; no TTL.
	resetToolsLedger();
	writeFileSync(toolsLedger, JSON.stringify({ version: 1, pending: [{ id: 'old-1', peer: 'cleopatra', action: 'do', thread: null, sent_at: Date.now() / 1000 - 10 * 86400 }], overrides: [] }), 'utf8');
	const stale = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'still going', action: 'info', reply: 'no' });
	eq('a 10-day-old pending marker still warns and the send still delivers', [stale.state, stale.pending_reply.state, stale.pending_reply.oldest.id], ['delivered', 'pending', 'old-1']);
	check('age_s reflects the old timestamp', stale.pending_reply.oldest.age_s > 9 * 86400);

	// hard failure (401): does NOT set the marker.
	resetToolsLedger();
	const hard = await tools.mesh_send.execute({ agent: 'hard', message: 'asks for a reply', action: 'do', reply: 'yes' });
	eq('a hard failure (401) is reported, not delivered', [hard.state, hard.status], ['error', 'unauthorized']);
	eq('hard failure does NOT set a pending marker', pendingEntries('hard').length, 0);
	eq('and its pending_reply was clear pre-send', hard.pending_reply.state, 'clear');

	// unconfirmed delivery (unreachable/timeout) DOES set the marker: it may be out.
	const unconf = await tools.mesh_send.execute({ agent: 'unreachable', message: 'may have landed', action: 'do', reply: 'yes' });
	eq('an unconfirmed delivery is reported as unreachable', [unconf.state, unconf.status], ['error', 'unreachable']);
	eq('UNCONFIRMED reply=yes sets the pending marker', [pendingEntries('unreachable').length, pendingEntries('unreachable')[0]?.id], [1, unconf.message_id]);
	eq('its pre-send view was clear (the marker is not self-answered)', unconf.pending_reply.state, 'clear');

	// override write failure echoes false, never true, and never refuses the send.
	resetToolsLedger();
	const blockedParent = join(root, 'ledger-blocker');
	writeFileSync(blockedParent, 'x', 'utf8');
	const badSettings = { ...settings, pendingRepliesFile: join(blockedParent, 'pending.json') };
	const badTools = Object.fromEntries(createToolDescriptors(badSettings).map((d) => [d.name, d]));
	const failedOv = await badTools.mesh_send.execute({ agent: 'bob', message: 'goes anyway', action: 'info', reply: 'no', override_pending: 'trying' });
	eq('an override whose write fails echoes overridden:false and the send still proceeds', [failedOv.state, failedOv.pending_reply?.overridden], ['delivered', false]);
}

// ── inbound clearing through the wired handler (ref / sender / reply=end / DSN) ────────────
console.log('\ninbound clears: ref match, reply=end, sender match; DSN and non-replies clear nothing');
{
	// `zero` and `bob` sign with the same fixture key; both exist in the store.
	for (const name of ['zero', 'bob']) {
		mkdirSync(join(fleetRoot, name), { recursive: true });
		writeFileSync(join(fleetRoot, name, 'identity.yaml'), identityFor(name, `${peerBase}/p/${name}/mesh/receive`));
	}
	const handlerPending = join(root, 'lily-pending-replies.json');
	const hstore = new PendingReplyStore(handlerPending);
	await hstore.noteSent('req-1', 'zero', { action: 'do' });
	await hstore.noteSent('req-2', 'zero', { action: 'do' });
	await hstore.noteSent('other-1', 'bob', { action: 'do' });
	const ids = () => (hstore.load().state?.pending ?? []).map((e) => e.id).sort();
	eq('three obligations seeded (two for zero, one for bob)', ids(), ['other-1', 'req-1', 'req-2']);

	const delivered = [];
	const sessionId = 'session-lily-1';
	const agent = { id: sessionId, session: { header: { id: sessionId, agentPreset: 'lily', createdAt: 1 } }, followup: (m) => delivered.push(m), steer: (m) => delivered.push(m), inject: (m) => delivered.push(m) };
	const ctx = {
		logger: { info() {}, warn() {}, debug() {} },
		effect: (fn) => fn(),
		agents: { list: () => [agent], get: () => null },
		on: () => () => {},
	};
	const hsettings = normalizeConfig({ allowLoopback: true,
		fleetRoot,
		allow: ['192.168.0.0/23'],
		refusalLog: join(root, 'h-refusals.log'),
		deliveryLog: join(root, 'h-deliveries.log'),
		sessionRoot: join(root, 'h-sessions'),
		receiptsFile: join(root, 'h-receipts.jsonl'),
		receiptFailuresFile: join(root, 'h-receipts-failures.json'),
		pendingRepliesFile: handlerPending,
		agents: { lily: { preset: 'lily', runawayLimit: 1000, maxInjectedPerTurn: 1000, wakeBudgetMs: 0 } },
	});
	const handler = createMeshHandler(ctx, hsettings);
	const call = ({ from = 'zero', id, ref = null, reply = 'no', action = 'info', dsn = false }) => {
		const envelope = buildEnvelope({ from, to: 'lily', id, action, reply, ref, body: 'inbound' });
		const raw = Buffer.from(wireBody(from, envelope));
		const ts = String(Math.floor(Date.now() / 1000));
		const signature = signPayload(createPrivateKey(privPem), ts, raw);
		const headers = { 'x-mesh-signature': signature, 'x-mesh-timestamp': ts, 'content-type': 'application/json' };
		if (dsn) headers['x-mesh-dsn'] = '1';
		return new Promise((resolve) => {
			const req = new EventEmitter();
			req.method = 'POST';
			req.url = '/mesh/receive';
			req.headers = headers;
			req.socket = { remoteAddress: '127.0.0.1' };
			req.destroy = () => {};
			const res = {
				writeHead(code) { this.statusCode = code; this.headersSent = true; },
				end(chunk) { const text = chunk ? String(chunk) : ''; resolve({ code: this.statusCode, json: text ? JSON.parse(text) : null }); },
				destroy() { resolve({ code: 0 }); },
			};
			handler(req, res);
			setImmediate(() => { req.emit('data', raw); req.emit('end'); });
		});
	};

	const a = await call({ id: 'in-1', action: 'info', reply: 'no' });
	eq('a non-reply inbound message is accepted', [a.code, a.json?.delivered], [200, true]);
	eq('a non-reply inbound message clears nothing', ids(), ['other-1', 'req-1', 'req-2']);
	const b = await call({ id: 'in-2', ref: 'not-a-pending-id', reply: 'no' });
	eq('an unmatched ref clears nothing', [b.code, ids()], [200, ['other-1', 'req-1', 'req-2']]);
	const c = await call({ id: 'in-3', ref: 'req-1', reply: 'no', action: 'info' });
	eq('an inbound message whose ref matches clears that entry — whatever its reply label', [c.code, ids()], [200, ['other-1', 'req-2']]);
	const d = await call({ id: 'in-4', ref: 'req-2', reply: 'no', dsn: true });
	eq('a DSN is a notification, not a reply: its ref clears nothing', [d.code, ids()], [200, ['other-1', 'req-2']]);
	const e = await call({ from: 'bob', id: 'in-5', ref: 'req-2', reply: 'no' });
	eq('a ref from the WRONG sender clears nothing', [e.code, ids()], [200, ['other-1', 'req-2']]);
	const f = await call({ from: 'zero', id: 'in-6', reply: 'end', action: 'info' });
	eq('reply=end from that peer closes all of its obligations', [f.code, ids()], [200, ['other-1']]);
	const g = await call({ from: 'zero', id: 'in-7', ref: 'other-1', reply: 'no' });
	eq('another peer\'s id cannot be cleared by zero\'s ref', [g.code, ids()], [200, ['other-1']]);
	const h = await call({ from: 'bob', id: 'in-8', reply: 'end', action: 'info' });
	eq('reply=end from bob clears bob\'s remaining obligation', [h.code, ids()], [200, []]);
	eq('every inbound message was delivered as usual', delivered.length, 8);
}

peerServer.closeAllConnections?.();
await new Promise((r) => peerServer.close(r));
rmSync(root, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
