// Inbound coalescing / A2A Volume (hermes-mesh 0.1.29 + archive-locator 0.1.30 parity), DSH half.
//
//   node test/coalesce.test.mjs
//
// Pure Coalescer rules (batching, window/tick, max_items, archive markers/pins, rotation,
// malformed rows, peer-name collisions, restart) + the REAL receive handler with coalesce enabled:
// non-urgent store → 200 accepted/coalesced; urgent flushes FIRST then lands; tick flushes by the
// oldest item's age; one digest turn carries all items oldest-first; previews + pins; archive
// retry / full_text=lost; durable restart (pending queue AND a digest held in the durable inbox);
// enabled=false = today's behaviour exactly.
import { createServer } from 'node:http';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import {
	Coalescer,
	isUrgent,
	resolveArchiveLocator,
	peerStem,
	ARCHIVE_MAX_BYTES,
	ARCHIVE_RETRY_MAX,
	DEFAULT_WINDOW_SECONDS,
	DEFAULT_MAX_ITEMS,
	DEFAULT_PREVIEW_CHARS,
	DEFAULT_SWEEP_SECONDS,
} from '../lib/coalesce.mjs';
import { createMeshHandler, normalizeConfig } from '../lib/index.js';
import { loadReceiptRows, rowsFor } from '../lib/receipts.mjs';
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000) {
	const t0 = Date.now();
	while (Date.now() - t0 < timeout) {
		if (fn()) return true;
		await sleep(25);
	}
	return false;
}

const root = mkdtempSync(join(tmpdir(), 'dsh-coalesce-'));
const croot = join(root, 'pure');
const mk = (name, opts = {}) => new Coalescer(join(croot, name), { previewChars: 50, windowSeconds: 600, ...opts });

// ── pure Coalescer ────────────────────────────────────────────────────────────────────────────
console.log('\nurgent vs non-urgent');
{
	eq('action=do is urgent', isUrgent('do', 'no'), true);
	eq('reply=yes is urgent', isUrgent('info', 'yes'), true);
	eq('reply=end is urgent', isUrgent('info', 'end'), true);
	eq('info/no is non-urgent', isUrgent('info', 'no'), false);
	eq('info/empty reply is non-urgent', isUrgent('info', ''), false);
	eq('case/whitespace tolerate INFO / NO', isUrgent(' INFO ', ' NO '), false);
	eq('do with empty reply is urgent', isUrgent('do', ''), true);
}

console.log('\nthe store: waits on disk, arrives once, nothing dropped');
{
	const c = mk('wait');
	for (let i = 0; i < 5; i += 1) c.add('kore', { id: `id${i}`, action: 'info', reply: 'no', body: 'x'.repeat(200) });
	eq('five informational messages sit in the pending file', c.pending('kore').length, 5);
	eq('inside the window nothing is due', c.due(), []);
	eq('once the oldest is past the window the peer is due', c.due(Date.now() / 1000 + 700), ['kore']);
	const { body, taken } = c.buildDigest('kore');
	eq('all five are taken into ONE digest', taken.length, 5);
	eq('one item header per message', body.split('--- [').length - 1, 5);
	check('the digest says it is not asking for a reply', body.includes('not asking for a reply') && body.includes('nothing here needs an answer'));
	check('long bodies are truncated and marked, not lost', body.includes('truncated=yes remaining_chars=150') && body.includes('[…]'));
	check('the item headers keep id + action', body.includes('id=id0  action=info') && body.includes('id=id4  action=info'));
	check('the digest points at the archive path for full text', body.includes(c.archivePath('kore')) && body.includes('kept at '));
	check('and includes the pending count line header', body.startsWith('5 messages from kore, not asking for a reply.'));
}

console.log('\ntake, overflow and cap (max_items 25 default)');
{
	const c = mk('overflow');
	for (let i = 0; i < 30; i += 1) c.add('daji', { id: `d${i}`, action: 'info', reply: 'no', body: `m${i}` });
	const { body, taken } = c.buildDigest('daji');
	eq('the digest takes at most 25 items', taken.length, 25);
	eq('the first 25 are the oldest (order preserved)', taken.map((x) => x.id).slice(0, 3), ['d0', 'd1', 'd2']);
	c.take('daji', taken.length);
	eq('the rest STAYS on disk, nothing dropped', c.pending('daji').map((x) => x.id), ['d25', 'd26', 'd27', 'd28', 'd29']);
	check('the digest says how many more are held and where', body.includes('(5 more held on disk — ') && body.includes(c.path('daji')));
	eq('empty digest is null body / no items', c.buildDigest('nobody'), { body: null, taken: [] });
	const custom = mk('cap', { maxItems: 3 });
	for (let i = 0; i < 5; i += 1) custom.add('p', { id: `c${i}`, action: 'info', reply: 'no', body: 'x' });
	eq('max_items config caps the digest', custom.buildDigest('p').taken.length, 3);
}

console.log('\nrestart, peer naming and crash tolerance');
{
	const c = mk('restart');
	c.add('isa', { id: 'x1', action: 'info', reply: 'no', body: 'hello' });
	const fresh = mk('restart');
	eq('pending rows survive a fresh Coalescer over the same root', fresh.pending('isa').map((x) => x.id), ['x1']);

	const names = mk('names');
	names.add('a b', { id: 's1', action: 'info', reply: 'no', body: 'spaces' });
	names.add('a_b', { id: 's2', action: 'info', reply: 'no', body: 'underscore' });
	check('peer names that sanitize alike get DISTINCT pending files', names.path('a b') !== names.path('a_b'));
	check('and distinct archive files', names.archivePath('a b') !== names.archivePath('a_b'));
	eq('each queue holds only its own peer\'s mail', [names.pending('a b')[0].body, names.pending('a_b')[0].body], ['spaces', 'underscore']);
	check('peers() decodes both true names', names.peers().includes('a b') && names.peers().includes('a_b'));
	check('peerStem("Kore") differs from peerStem("kore") (case-fold safety)', peerStem('Kore') !== peerStem('kore'));

	const bad = mk('due-corrupt');
	writeFileSync(bad.path('aaa'), `${JSON.stringify({ id: 'b0', received_at: 'not-a-number' })}\n`, 'utf8');
	bad.add('zzz', { id: 'g1', action: 'info', reply: 'no', body: 'hi', received_at: 0 });
	eq('due() skips a corrupt peer and still scans the rest', bad.due(Date.now() / 1000), ['zzz']);
	writeFileSync(bad.path('ada'), `${JSON.stringify({ id: 'b0', received_at: 'never', body: 'hi' })}\n`, 'utf8');
	const bd = bad.buildDigest('ada');
	eq('buildDigest tolerates a non-numeric received_at (time shown as ??:??:??)', [bd.taken.length, bd.body.includes('??:??:??')], [1, true]);

	const huge = mk('huge');
	writeFileSync(huge.path('big'), '{"id":"b0","received_at":1e999,"body":"hi"}\n', 'utf8'); // JSON.parse → Infinity
	eq('an overflow (Infinity) stamp degrades to instantly due, never starves the peer', huge.due(1000), ['big']);

	const recount = mk('recount');
	const realPending = recount.pending.bind(recount);
	recount.pending = () => {
		throw new Error('disk went away after the append');
	};
	eq('add() returns -1 when the recount fails (append already succeeded)', recount.add('daji', { id: 'x1', body: 'hi' }), -1);
	recount.pending = realPending;
	eq('and the item really is on disk', recount.pending('daji').map((x) => x.id), ['x1']);

	const junk = mk('junk');
	junk.add('isa', { id: 'o1', action: 'info', reply: 'no', body: 'real' });
	appendFileSync(junk.path('isa'), '123\n[1]\nnull\n{not json\n', 'utf8');
	eq('non-object / malformed JSONL rows are not items', junk.pending('isa').map((x) => x.id), ['o1']);
	const jb = junk.buildDigest('isa');
	eq('and buildDigest does not abort on them', jb.taken.length, 1);
	junk.take('isa', 1);
	const raw = readFileSync(junk.path('isa'), 'utf8');
	check('take() preserves malformed / non-object raw lines verbatim', raw.includes('123') && raw.includes('[1]') && raw.includes('null') && raw.includes('{not json'));
	eq('and removes only the parsed item', junk.pending('isa'), []);

	const torn = mk('torn');
	torn.add('t', { id: 'g1', action: 'info', reply: 'no', body: 'one' });
	appendFileSync(torn.path('t'), '{"id":"g2","body":"two"', 'utf8'); // torn tail, no newline
	torn.add('t', { id: 'g3', action: 'info', reply: 'no', body: 'three' });
	eq('a torn final line is dropped before the next append (no row concatenation)', torn.pending('t').map((x) => x.id), ['g1', 'g3']);
	appendFileSync(torn.path('t'), '{"id":"g4","body":"four"}', 'utf8'); // complete JSON, missing newline
	torn.add('t', { id: 'g5', action: 'info', reply: 'no', body: 'five' });
	eq('a complete final row missing only its newline is kept', torn.pending('t').map((x) => x.id), ['g1', 'g3', 'g4', 'g5']);

	const collide = mk('collide');
	collide.add('foo', { id: 'a1', action: 'info', reply: 'no', body: 'for foo' });
	collide.add('foo.delivered', { id: 'b1', action: 'info', reply: 'no', body: 'for the other peer' });
	check('the archive directory never collides with a peer named foo.delivered', collide.path('foo.delivered') !== collide.archivePath('foo'));
	const cb = collide.buildDigest('foo');
	collide.take('foo', cb.taken.length);
	eq('foo\'s flush leaves foo.delivered\'s queue untouched', collide.pending('foo.delivered').map((x) => x.id), ['b1']);
	check('and foo.delivered is still visible to the sweep', collide.peers().includes('foo.delivered'));
}

console.log('\narchive locator — a pin names a byte RANGE, not a file');
{
	const c = mk('loc');
	c.add('kore', { id: 'k1', received_at: 1, action: 'info', reply: 'no', body: 'a'.repeat(90) });
	c.add('kore', { id: 'k2', received_at: 2, action: 'info', reply: 'no', body: 'b'.repeat(90) });
	c.add('kore', { id: 'k3', received_at: 3, action: 'info', reply: 'no', body: 'short' });
	const loc = c.archiveBatch('kore');
	check('archiveBatch returns a locator {path,offset,length,sha,rows}', loc && ['path', 'offset', 'length', 'sha', 'rows'].every((k) => k in loc));
	check('offset/length are ints, sha is 64 lowercase hex', Number.isInteger(loc.offset) && Number.isInteger(loc.length) && loc.length > 0 && /^[0-9a-f]{64}$/.test(loc.sha));
	const bytes = Buffer.alloc(loc.length);
	{
		const fd = (await import('node:fs')).openSync(loc.path, 'r');
		(await import('node:fs')).readSync(fd, bytes, 0, loc.length, loc.offset);
		(await import('node:fs')).closeSync(fd);
	}
	eq('the pinned range really hashes to the published sha', (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex'), loc.sha);
	const { body } = c.buildDigest('kore', { locator: loc });
	const header = body.split('\n').find((l) => l.includes('id=k1'));
	check('a truncated item marker pins path + offset + length + sha', header.includes(`full_text=${loc.path}`) && header.includes(`offset=${loc.offset}`) && header.includes(`length=${loc.length}`) && header.includes(`sha=${loc.sha}`));
	check('the footer names the archive the full text was kept at', body.includes(`(full text of truncated items kept at ${loc.path})`));
	const fields = Object.fromEntries(header.split(' ').filter((x) => x.includes('=')).map((x) => [x.split('=')[0], x.split('=').slice(1).join('=')]));
	eq('a marker reader (strings) resolves to the complete archived batch, no more', resolveArchiveLocator({ path: fields.full_text, offset: fields.offset, length: fields.length, sha: fields.sha }), { outcome: 'resolved', rows: loc.rows });
	eq('only truncated rows are archived (short k3 is not)', loc.rows.map((r) => r.id), ['k1', 'k2']);

	// pinned without a locator → the old path-only marker is "unpinned", not resolved/expired.
	const plain = mk('loc-unpinned');
	plain.add('kore', { id: 'k1', action: 'info', reply: 'no', body: 'x'.repeat(90) });
	const plainLoc = plain.archiveBatch('kore');
	const oldBody = plain.buildDigest('kore').body; // no locator arg → path-only marker
	const oldHeader = oldBody.split('\n').find((l) => l.includes('id=k1'));
	check('without a locator the marker keeps the path-only shape', oldHeader.includes(`full_text=${plainLoc.path}`) && !oldHeader.includes('offset='));
	eq('a path-only marker resolves as unpinned (not expired, not broken)', resolveArchiveLocator({ path: plainLoc.path }), { outcome: 'unpinned', rows: null });

	// expired: live file gone; and live file whose pinned range no longer hashes.
	const exp = mk('loc-expired');
	exp.add('kore', { id: 'k1', action: 'info', reply: 'no', body: 'x'.repeat(90) });
	let l2 = exp.archiveBatch('kore');
	(await import('node:fs')).unlinkSync(l2.path);
	eq('live archive missing → expired', resolveArchiveLocator(l2), { outcome: 'expired', rows: null });
	l2 = exp.archiveBatch('kore');
	const fd = (await import('node:fs')).openSync(l2.path, 'r+');
	(await import('node:fs')).writeSync(fd, Buffer.from('?'.repeat(l2.length)), 0, l2.length, l2.offset);
	(await import('node:fs')).closeSync(fd);
	eq('pinned range no longer hashes → expired', resolveArchiveLocator(l2), { outcome: 'expired', rows: null });

	const brokenCases = [
		'not-a-mapping',
		null,
		{ offset: 0, length: 4, sha: loc.sha },
		{ path: loc.path, offset: 'soon', length: 4, sha: loc.sha },
		{ path: loc.path, offset: 0, length: 4, sha: 'zz'.repeat(4) },
		{ path: loc.path, offset: 0, length: 4, sha: 'ab'.repeat(16) },
		{ path: loc.path, offset: 0, sha: loc.sha },
		{ path: loc.path, offset: -1, length: 4, sha: loc.sha },
		{ path: loc.path, offset: true, length: 4, sha: loc.sha },
		{ path: loc.path, offset: 0.5, length: 4, sha: loc.sha },
		{ path: mkdirSync(join(croot, 'a-directory'), { recursive: true }) ?? join(croot, 'a-directory'), offset: 0, length: 4, sha: loc.sha },
	];
	eq('every malformed / unreadable locator is broken — never a throw, never partial data', brokenCases.map((b) => resolveArchiveLocator(b)), brokenCases.map(() => ({ outcome: 'broken', rows: null })));

	// rotation: the old pin now lands in the NEW file's bytes → sha refuses (expired).
	const rot = mk('rotation');
	rot.add('p', { id: 'a1', received_at: 1, action: 'info', reply: 'no', body: 'a'.repeat(90) });
	const locA = rot.archiveBatch('p');
	rot.take('p', 1);
	const archive = locA.path;
	const archDir = join(rot.root, '.delivered');
	const stem = peerStem('p');
	// young rotated generations: the 30-day floor must keep them even above the cap of 3.
	for (let i = 0; i < 4; i += 1) writeFileSync(join(archDir, `${stem}.2020010${i}T000000.${i}.jsonl`), '{"old":1}\n', 'utf8');
	appendFileSync(archive, Buffer.alloc(ARCHIVE_MAX_BYTES + 1, 0x79)); // push the live archive past 16 MB
	for (let i = 0; i < 5; i += 1) rot.add('p', { id: `b${i}`, received_at: 10 + i, action: 'info', reply: 'no', body: 'b'.repeat(90) });
	const locB = rot.archiveBatch('p');
	check('the too-large live archive was rotated and a fresh one created', locB.path === archive && statSync(archive).size > locA.offset + locA.length);
	const replayed = readFileSync(archive).subarray(locA.offset, locA.offset + locA.length).toString('utf8').trim().split('\n').map((x) => JSON.parse(x));
	check('the old pin now holds different rows (B\'s, starting at b0, not A\'s a1)', replayed.length >= 1 && replayed[0].id === 'b0' && !replayed.some((r) => r.id === 'a1'));
	eq('so the old locator resolves expired, never as wrong rows', resolveArchiveLocator(locA), { outcome: 'expired', rows: null });
	const gens = readdirSync(archDir).filter((n) => n.startsWith(`${stem}.`) && n.endsWith('.jsonl') && n !== `${stem}.jsonl`);
	check('the 30-day floor outranks the generation cap: young rotated archives are kept', gens.length >= 5);
	rot.take('p', 5);
	eq('archive files under .delivered/ never become peers (no pending queue left)', rot.peers(), []);
}

// ── config defaults & enabled=false = today's behaviour ───────────────────────────────────
const fleetRoot = join(root, 'fleet');
mkdirSync(fleetRoot, { recursive: true });
const { privateKey: zeroKey, publicKey: zeroPub } = generateKeyPairSync('ed25519');
const zeroPrivPem = zeroKey.export({ type: 'pkcs8', format: 'pem' });
const zeroPubPem = zeroPub.export({ type: 'spki', format: 'pem' });
mkdirSync(join(fleetRoot, 'zero'), { recursive: true });
writeFileSync(join(fleetRoot, 'zero', 'identity.yaml'), `id: zero\nname: zero\nrole: Fixture\ntransports:\n  hermes_webhook:\n    auth:\n      public_key: '${zeroPubPem.trim()}'\n`);

const sessionId = 'session-lily-1';
function makeWorld(name, { coalesce = {}, agentOverrides = {}, writeSessionLog = null } = {}) {
	const wroot = join(root, name);
	mkdirSync(wroot, { recursive: true });
	const delivered = [];
	const listeners = new Map();
	const logs = [];
	const agent = {
		id: sessionId,
		session: { header: { id: sessionId, agentPreset: 'lily', createdAt: 1 } },
		followup: (m) => delivered.push(['followup', m]),
		steer: (m) => delivered.push(['steer', m]),
		inject: (m) => delivered.push(['inject', m]),
	};
	const ctx = {
		logger: { info: (m) => logs.push(m), warn: (m) => logs.push(`WARN ${m}`), debug() {} },
		effect: (fn) => fn(),
		agents: { list: () => [agent], get: () => null },
		on: (n, fn) => {
			listeners.set(n, fn);
			return () => listeners.delete(n);
		},
	};
	const settings = normalizeConfig({
		fleetRoot,
		allow: ['192.168.0.0/23'],
		refusalLog: join(wroot, 'refusals.log'),
		deliveryLog: join(wroot, 'deliveries.log'),
		receiptsFile: join(wroot, 'receipts.jsonl'),
		receiptFailuresFile: join(wroot, 'receipts-failures.json'),
		pendingRepliesFile: join(wroot, 'pending-replies.json'),
		findingBudgetFile: join(wroot, 'finding-budget.jsonl'),
		sessionRoot: join(wroot, 'sessions'),
		coalesce: { dir: join(wroot, 'pending'), ...coalesce },
		agents: { lily: { preset: 'lily', runawayLimit: 1000, maxInjectedPerTurn: 1000, wakeBudgetMs: 0, ...agentOverrides } },
	});
	if (typeof writeSessionLog === 'function') writeSessionLog(join(wroot, 'sessions'));
	const handler = createMeshHandler(ctx, settings);
	const emit = (ev) => listeners.get('session/event')?.({ header: { id: sessionId } }, ev);
	const call = (method, path, { headers = {}, body = Buffer.alloc(0) } = {}) =>
		new Promise((resolve) => {
			const req = new EventEmitter();
			req.method = method;
			req.url = path;
			req.headers = headers;
			req.socket = { remoteAddress: '127.0.0.1' };
			req.destroy = () => {};
			const res = {
				writeCode: 0,
				writeHead(code) {
					this.statusCode = code;
					this.headersSent = true;
				},
				end(chunk) {
					const text = chunk ? String(chunk) : '';
					resolve({ code: this.statusCode, json: text ? JSON.parse(text) : null });
				},
				destroy() {
					resolve({ code: 0, json: null });
				},
			};
			handler(req, res);
			setImmediate(() => {
				if (body.length) req.emit('data', body);
				req.emit('end');
			});
		});
	const signedReceive = ({ id, action = 'info', reply = 'no', body = 'hello', ref = null }) => {
		const envelope = buildEnvelope({ from: 'zero', to: 'lily', id, action, reply, ref, body });
		const raw = Buffer.from(wireBody('zero', envelope));
		const ts = String(Math.floor(Date.now() / 1000));
		const signature = signPayload(createPrivateKey(zeroPrivPem), ts, raw);
		return call('POST', '/mesh/receive', { headers: { 'x-mesh-signature': signature, 'x-mesh-timestamp': ts, 'content-type': 'application/json' }, body: raw });
	};
	const readRows = () => loadReceiptRows(settings.receiptsFile).rows.map((r) => ({ ...r }));
	const latestOf = (id) => {
		const r = rowsFor(readRows(), id);
		return r[r.length - 1] ?? null;
	};
	const deliverEvents = (msg, turn) => {
		emit({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ role: 'user', id: msg.id, content: msg.content }] } });
		emit({ type: 'turn/start', data: { turn } });
		emit({ type: 'user/message', data: { role: 'user', id: msg.id, content: msg.content, source: { kind: 'plugin:dsh-fleet-mesh' } } });
		emit({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
	};
	return { root: wroot, settings, handler, agent, delivered, listeners, logs, emit, call, signedReceive, readRows, latestOf, deliverEvents };
}

console.log('\nconfig defaults mirror hermes; coalescing is opt-in');
{
	const d = normalizeConfig({}).coalesce;
	eq('defaults: enabled false, window 600, max_items 25, preview_chars 700, sweep_seconds 30', [d.enabled, d.window_seconds, d.max_items, d.preview_chars, d.sweep_seconds], [false, DEFAULT_WINDOW_SECONDS, DEFAULT_MAX_ITEMS, DEFAULT_PREVIEW_CHARS, DEFAULT_SWEEP_SECONDS]);
	const c = normalizeConfig({ coalesce: { enabled: true, window_seconds: 120 } }).coalesce;
	eq('a deployment can set enabled + 120 s window; the other defaults stay', [c.enabled, c.window_seconds, c.max_items, c.preview_chars, c.sweep_seconds], [true, 120, 25, 700, 30]);
	eq('hermes snake_case and camelCase both accepted', normalizeConfig({ coalesce: { enabled: true, windowSeconds: 5, maxItems: 7, previewChars: 10, sweepSeconds: 0.5 } }).coalesce, { enabled: true, window_seconds: 5, max_items: 7, preview_chars: 10, sweep_seconds: 0.5, dir: normalizeConfig({}).coalesce.dir });

	// enabled=false: today's behaviour exactly — info/no is delivered immediately, no pending file.
	const w = makeWorld('disabled', { coalesce: { enabled: false } });
	const r = await w.signedReceive({ id: 'off-1', action: 'info', reply: 'no', body: 'plain' });
	eq('enabled=false: info/no is delivered immediately (not coalesced)', [r.code, r.json], [200, { status: 'ok', delivered: true, mode: 'inject', to: 'lily' }]);
	eq('enabled=false: the agent got the turn at once', w.delivered.length, 1);
	check('enabled=false: no pending directory was created', !existsSync(join(w.root, 'pending')));
	eq('enabled=false: receipt row is the ordinary delivered row', w.latestOf('off-1')?.state, 'delivered');
	eq('enabled=false: no coalesce log lines', w.logs.some((l) => l.includes('coalesce:')), false);
	w.handler.coalesce.stop();
}

// ── the real receive handler with coalescing enabled ─────────────────────────────────────
console.log('\nflow: non-urgent stored; urgent flushes the digest FIRST, then lands');
{
	const w = makeWorld('flow', { coalesce: { enabled: true, window_seconds: 600, sweep_seconds: 60 } });
	const m1 = await w.signedReceive({ id: 'm-1', action: 'info', reply: 'no', body: 'first note' });
	eq('non-urgent 1 → 200 accepted, coalesced, pending 1', [m1.code, m1.json], [200, { status: 'accepted', delivery_id: 'm-1', coalesced: true, pending: 1 }]);
	const m2 = await w.signedReceive({ id: 'm-2', action: 'info', reply: 'no', body: 'second note' });
	eq('non-urgent 2 → pending 2', [m2.code, m2.json?.coalesced, m2.json?.pending], [200, true, 2]);
	eq('nothing was delivered as a turn yet', w.delivered.length, 0);
	eq('the pending queue file holds BOTH rows on disk (oldest first)', (() => { const coal = w.handler.coalesce.coalescers.get('lily'); return coal.pending('zero').map((x) => x.id); })(), ['m-1', 'm-2']);
	const coal = w.handler.coalesce.coalescers.get('lily');
	eq('the pending row persists the envelope fields (id/action/reply/body/ref/kind)', (() => { const p = coal.pending('zero')[0]; return [p.action, p.reply, p.body, p.ref, p.kind, typeof p.received_at]; })(), ['info', 'no', 'first note', null, 'message', 'number']);
	eq('receipt/1: each coalesced item got its delivered row at intake (session null)', ['m-1', 'm-2'].map((id) => { const l = w.latestOf(id); return [l?.state, l?.session, l?.reply, l?.kind]; }), [['delivered', null, 'no', 'message'], ['delivered', null, 'no', 'message']]);
	check('observability: a coalesce stored log line exists', w.logs.some((l) => l.includes('coalesce: stored from=zero id=m-1') && l.includes('pending=1')));
	// an URGENT envelope (action=do) flushes pending first, then lands immediately.
	const u = await w.signedReceive({ id: 'm-3', action: 'do', reply: 'no', body: 'urgent now' });
	eq('urgent action=do is delivered (not coalesced)', [u.code, u.json?.delivered, u.json?.coalesced], [200, true, undefined]);
	await waitFor(() => w.delivered.length >= 2, 1000);
	eq('two turns were produced: the digest first, then the urgent message', w.delivered.length, 2);
	const [digestMode, digestMsg] = w.delivered[0];
	const [, urgentMsg] = w.delivered[1];
	const digestText = digestMsg.content[0].text;
	check('digest is one prompt carrying BOTH older items, oldest first', digestText.includes('2 messages from zero') && digestText.indexOf('id=m-1') < digestText.indexOf('id=m-2') && digestText.includes('first note') && digestText.includes('second note'));
	check('digest banner identifies it as a digest and the prompt has one marker per item', digestText.startsWith('[mesh digest from zero · id digest-') && digestText.includes('[mesh from zero · id m-1 · action info · reply no]') && digestText.includes('[mesh from zero · id m-2 · action info · reply no]'));
	check('urgent message arrives whole, unmarked, AFTER the digest', urgentMsg.content[0].text.includes('urgent now') && !urgentMsg.content[0].text.includes('truncated='));
	eq('delivery modes follow DSH policy (wake list empty → inject)', [digestMode, w.delivered[1][0]], ['inject', 'inject']);
	eq('pending queue is empty after the flush', coal.pending('zero'), []);
	eq('the urgent item gets the ordinary delivered row (no coalesced pending)', [w.latestOf('m-3')?.state, w.latestOf('m-3')?.session], ['delivered', null]);

	// the digest's take: one user message, N item ids → turn_started + turn_completed for EACH.
	w.deliverEvents(digestMsg, 7);
	const st = ['m-1', 'm-2'].map((id) => rowsFor(w.readRows(), id).map((r) => r.state));
	eq('digest take writes turn_started → turn_completed for BOTH carried items', st, [['delivered', 'turn_started', 'turn_completed'], ['delivered', 'turn_started', 'turn_completed']]);
	eq('the completed rows carry the DSH session + target', ['m-1', 'm-2'].map((id) => { const l = w.latestOf(id); return [l.session, l.target_agent]; }), [[sessionId, 'lily'], [sessionId, 'lily']]);
	check('turn_started rows come before turn_completed rows for each item', rowsFor(w.readRows(), 'm-1').map((r) => r.state).join('>') === 'delivered>turn_started>turn_completed');
	w.deliverEvents(urgentMsg, 8);
	eq('the urgent message itself completes as a normal single-message turn', w.latestOf('m-3')?.state, 'turn_completed');
	check('observability: a digest log line exists', w.logs.some((l) => l.includes('coalesce: digest target=lily from=zero items=2')));
	w.handler.coalesce.stop();
}

console.log('\nflow: reply != no is urgent; digest flushes first; duplicate while pending');
{
	const w = makeWorld('urgent-reply', { coalesce: { enabled: true, window_seconds: 600, sweep_seconds: 60 } });
	await w.signedReceive({ id: 'r-1', action: 'info', reply: 'no', body: 'waiting one' });
	await w.signedReceive({ id: 'r-2', action: 'info', reply: 'no', body: 'waiting two' });
	const dup = await w.signedReceive({ id: 'r-1', action: 'info', reply: 'no', body: 'duplicate resend' });
	eq('a duplicate id while pending is refused as duplicate (200, nothing new stored)', [dup.code, dup.json?.code, dup.json?.delivered], [200, 'duplicate', false]);
	eq('and the pending queue still has exactly the two original rows', w.handler.coalesce.coalescers.get('lily').pending('zero').map((x) => x.id), ['r-1', 'r-2']);
	const u = await w.signedReceive({ id: 'r-3', action: 'info', reply: 'yes', body: 'a question needing reply' });
	eq('reply=yes is urgent and is delivered, not coalesced', [u.code, u.json?.delivered], [200, true]);
	await waitFor(() => w.delivered.length >= 2, 1000);
	eq('digest first, reply=yes message second', w.delivered.length, 2);
	check('both older waiting items are in the digest', w.delivered[0][1].content[0].text.includes('id=r-1') && w.delivered[0][1].content[0].text.includes('id=r-2'));
	check('the urgent question is the second turn', w.delivered[1][1].content[0].text.includes('a question needing reply'));
	eq('pending drained', w.handler.coalesce.coalescers.get('lily').pending('zero'), []);
	w.handler.coalesce.stop();
}

console.log('\nflow: an urgent flush updates policy state (the digest turn is not forgotten)');
{
	// cap = 2: the flush digest (inject #1) and the urgent message (inject #2) fill it. The next
	// digest is DEFERRED (rows stay on disk) rather than delivered over the cap. If the urgent path
	// recorded the pre-flush state, injectedThisTurn would be 1 here and a second digest would slip
	// through — this arm pins the refresh.
	const w = makeWorld('policy', { coalesce: { enabled: true, window_seconds: 600, sweep_seconds: 60 }, agentOverrides: { maxInjectedPerTurn: 2 } });
	await w.signedReceive({ id: 'pc-1', action: 'info', reply: 'no', body: 'capped one' });
	await w.signedReceive({ id: 'pc-2', action: 'info', reply: 'no', body: 'capped two' });
	const u = await w.signedReceive({ id: 'pc-3', action: 'do', reply: 'no', body: 'urgent to fill the cap' });
	eq('urgent delivered after digest flush (both inject: 2 of 2)', [u.json?.delivered, w.delivered.length], [true, 2]);
	await w.signedReceive({ id: 'pc-4', action: 'info', reply: 'no', body: 'later info' });
	eq('a later non-urgent info is still stored (coalescing does not consume the cap)', w.handler.coalesce.coalescers.get('lily').pending('zero').map((x) => x.id), ['pc-4']);
	const flushed = await w.handler.coalesce.flushPeer('lily', 'zero');
	eq('the digest over the per-turn cap is deferred, not delivered', [flushed, w.delivered.length], [false, 2]);
	eq('its rows stay on disk (nothing dropped)', w.handler.coalesce.coalescers.get('lily').pending('zero').map((x) => x.id), ['pc-4']);
	check('and the deferral is logged with the guard code', w.logs.some((l) => l.includes('digest for zero -> lily deferred: cap')));
	w.handler.coalesce.stop();
}

console.log('\nflow: the window/tick — the OLDEST item\'s age triggers the flush');
{
	const w = makeWorld('tick', { coalesce: { enabled: true, window_seconds: 0.25, sweep_seconds: 0.05 } });
	const t0 = Date.now();
	await w.signedReceive({ id: 't-1', action: 'info', reply: 'no', body: 'tick note one' });
	await w.signedReceive({ id: 't-2', action: 'info', reply: 'no', body: 'tick note two' });
	eq('immediately after intake nothing is delivered', w.delivered.length, 0);
	const flushed = await waitFor(() => w.delivered.length >= 1, 2500);
	check('the sweep tick flushed the digest without any urgent message', flushed);
	eq('exactly ONE digest turn carried both items', w.delivered.length, 1);
	check('digest carries both, oldest first', w.delivered[0][1].content[0].text.includes('2 messages from zero') && w.delivered[0][1].content[0].text.indexOf('id=t-1') < w.delivered[0][1].content[0].text.indexOf('id=t-2'));
	check('the flush happened only after the window had passed (>= ~200 ms)', Date.now() - t0 >= 200);
	eq('pending empty; the old queued rows were delivered, not lost', w.handler.coalesce.coalescers.get('lily').pending('zero'), []);
	check('a digest log line was emitted by the tick path', w.logs.some((l) => l.includes('coalesce: digest target=lily from=zero items=2')));
	w.handler.coalesce.stop();
}

console.log('\nflow: max_items caps one digest; overflow stays pending for the next');
{
	const w = makeWorld('maxitems', { coalesce: { enabled: true, window_seconds: 0, max_items: 3, sweep_seconds: 60 } });
	for (let i = 1; i <= 5; i += 1) await w.signedReceive({ id: `x-${i}`, action: 'info', reply: 'no', body: `item ${i}` });
	await w.handler.coalesce.flushPeer('lily', 'zero');
	eq('first digest carries the cap of 3 items', w.delivered.length, 1);
	const d1 = w.delivered[0][1].content[0].text;
	check('it carries the first three, oldest first, and says 2 more are held', d1.includes('3 messages from zero') && d1.includes('id=x-1') && d1.includes('id=x-2') && d1.includes('id=x-3') && !d1.includes('id=x-4') && d1.includes('(2 more held on disk — '));
	eq('the remaining 2 stay on disk', w.handler.coalesce.coalescers.get('lily').pending('zero').map((x) => x.id), ['x-4', 'x-5']);
	await w.handler.coalesce.flushPeer('lily', 'zero');
	eq('a second flush delivers the remaining two as one digest', w.delivered.length, 2);
	check('second digest carries x-4, x-5 in order', w.delivered[1][1].content[0].text.includes('2 messages from zero') && w.delivered[1][1].content[0].text.includes('id=x-4') && w.delivered[1][1].content[0].text.includes('id=x-5'));
	eq('nothing left', w.handler.coalesce.coalescers.get('lily').pending('zero'), []);
	eq('all five have delivered rows', ['x-1', 'x-2', 'x-3', 'x-4', 'x-5'].map((id) => w.latestOf(id)?.state), ['delivered', 'delivered', 'delivered', 'delivered', 'delivered']);
	w.handler.coalesce.stop();
}

console.log('\nflow: previews + pins, and an urgent long body arrives whole');
{
	const w = makeWorld('pins', { coalesce: { enabled: true, window_seconds: 0, preview_chars: 70, sweep_seconds: 60 } });
	const longA = `LONG-A-${'a'.repeat(300)}-END-A`;
	const longB = `LONG-B-${'b'.repeat(300)}-END-B`;
	await w.signedReceive({ id: 'p-1', action: 'info', reply: 'no', body: longA });
	await w.signedReceive({ id: 'p-2', action: 'info', reply: 'no', body: 'short body' });
	await w.signedReceive({ id: 'p-3', action: 'info', reply: 'no', body: longB });
	await w.handler.coalesce.flushPeer('lily', 'zero');
	eq('one digest for the three items', w.delivered.length, 1);
	const text = w.delivered[0][1].content[0].text;
	const lines = text.split('\n');
	const h1 = lines.find((l) => l.includes('id=p-1'));
	const h2 = lines.find((l) => l.includes('id=p-2'));
	const h3 = lines.find((l) => l.includes('id=p-3'));
	check('truncated item is marked truthfully: truncated=yes remaining_chars=N', h1.includes('truncated=yes remaining_chars=') && h1.includes('full_text='));
	check('short item is marked truncated=no and no full_text', h2.includes('truncated=no') && !h2.includes('full_text='));
	check('preview is cut at preview_chars and ends with […]', text.includes(`${longA.slice(0, 70).trimEnd()} […]`) && text.includes(`${longB.slice(0, 70).trimEnd()} […]`));
	check('the full long body is NOT in the digest', !text.includes('END-A') && !text.includes('END-B'));
	const f1 = Object.fromEntries(h1.split(' ').filter((x) => x.includes('=')).map((x) => [x.split('=')[0], x.split('=').slice(1).join('=')]));
	check('marker pins full_text=<path> offset=<n> length=<n> sha=<64hex>', typeof f1.full_text === 'string' && f1.full_text.length > 0 && /^\d+$/.test(f1.offset) && /^\d+$/.test(f1.length) && /^[0-9a-f]{64}$/.test(f1.sha));
	const resolved = resolveArchiveLocator({ path: f1.full_text, offset: f1.offset, length: f1.length, sha: f1.sha });
	eq('the pin resolves to the archived batch (both long rows, full text)', [resolved.outcome, resolved.rows?.map((r) => r.id)], ['resolved', ['p-1', 'p-3']]);
	check('the archived full text is carried verbatim', resolved.rows?.[0]?.body === longA && resolved.rows?.[1]?.body === longB);
	check('the footer names the archive kept at path', text.includes(`(full text of truncated items kept at ${f1.full_text})`));
	eq('all three items taken; pending empty', w.handler.coalesce.coalescers.get('lily').pending('zero'), []);

	// urgent long body: never coalesced, arrives WHOLE and carries no truncation marker.
	const urgentBody = `URGENT-${'u'.repeat(500)}-END-U`;
	const u = await w.signedReceive({ id: 'p-4', action: 'do', reply: 'no', body: urgentBody });
	eq('urgent long message delivered', [u.code, u.json?.delivered], [200, true]);
	const uText = w.delivered[w.delivered.length - 1][1].content[0].text;
	check('urgent body arrives whole and unmarked', uText.includes(urgentBody) && !uText.includes('truncated=') && !uText.includes('full_text='));
	w.handler.coalesce.stop();
}

console.log('\nflow: archive failure degrades — unavailable markers, copy retry, then lost at the bound');
{
	const w = makeWorld('archivefail', { coalesce: { enabled: true, window_seconds: 0, preview_chars: 50, sweep_seconds: 60 } });
	const coal = w.handler.coalesce.coalescers.get('lily');
	const realArchive = coal.archiveBatch.bind(coal);
	let failArchive = true;
	let archiveCalls = 0;
	coal.archiveBatch = (...args) => {
		archiveCalls += 1;
		if (failArchive) throw new Error('simulated disk full');
		return realArchive(...args);
	};
	const longBody = `LONG-${'z'.repeat(200)}-END`;
	await w.signedReceive({ id: 'f-1', action: 'info', reply: 'no', body: longBody });
	await w.signedReceive({ id: 'f-2', action: 'info', reply: 'no', body: 'tiny' });
	await w.handler.coalesce.flushPeer('lily', 'zero');
	eq('T12: an archive-copy failure does NOT prevent the digest delivery', w.delivered.length, 1);
	const d1 = w.delivered[0][1].content[0].text;
	check('T12: the truncated item is marked full_text=unavailable with NO path', d1.includes('full_text=unavailable') && !d1.includes('full_text=/') && !d1.includes('offset='));
	check('T12: the footer says the full text is unavailable and the rows stay for retry', d1.includes('full text of truncated items unavailable') && d1.includes('pending rows stay on disk'));
	eq('T12: rows stay on disk for the copy retry (nothing taken)', coal.pending('zero').map((x) => x.id), ['f-1', 'f-2']);
	eq('T12: the archive-copy failure is recorded in memory (n=2, attempts=0)', w.handler.coalesce.archiveDegraded.get('lily\u0000zero'), { n: 2, attempts: 0 });
	check('T12: a warning was logged', w.logs.some((l) => l.includes('archive copy for zero failed')));

	// retry path: while the copy still fails, NOTHING is re-delivered.
	for (let i = 0; i < ARCHIVE_RETRY_MAX; i += 1) {
		const ok = await w.handler.coalesce.flushPeer('lily', 'zero');
		if (ok) break;
	}
	eq('T12b: the copy is retried up to the bound; no duplicate digest is minted', w.delivered.length, 1);
	eq('T12b: attempts reached the bound', w.handler.coalesce.archiveDegraded.get('lily\u0000zero')?.attempts, ARCHIVE_RETRY_MAX);
	eq('T12b: the rows are STILL on disk (never lost to a failed copy)', coal.pending('zero').length, 2);

	// one more flush: the bound is spent → ONE final digest marked full_text=lost and the rows taken.
	await w.handler.coalesce.flushPeer('lily', 'zero');
	eq('T16: the abandonment digest is the second (and only other) digest', w.delivered.length, 2);
	const lost = w.delivered[1][1].content[0].text;
	check('T16: the abandonment digest says full_text=lost and names the abandoned copy', lost.includes('truncated=yes remaining_chars=') && lost.includes('full_text=lost') && lost.includes('archive copy failed') && lost.includes('Stop looking.'));
	check('T16: no path/locator is offered for lost text', !lost.includes('full_text=/') && !lost.includes('offset='));
	eq('T16: the rows are taken with the abandonment digest', coal.pending('zero'), []);
	eq('T16: the degraded debt is cleared', w.handler.coalesce.archiveDegraded.has('lily\u0000zero'), false);
	check('archiveBatch was called for the initial attempt + at least the retries', archiveCalls >= 1 + ARCHIVE_RETRY_MAX);

	// copy retry that SUCCEEDS: archive + take happen, NO new digest, pending drained.
	const w2 = makeWorld('archiveretryok', { coalesce: { enabled: true, window_seconds: 0, preview_chars: 50, sweep_seconds: 60 } });
	const coal2 = w2.handler.coalesce.coalescers.get('lily');
	const real2 = coal2.archiveBatch.bind(coal2);
	let fail2 = true;
	coal2.archiveBatch = (...args) => {
		if (fail2) throw new Error('transient');
		return real2(...args);
	};
	await w2.signedReceive({ id: 'g-1', action: 'info', reply: 'no', body: longBody });
	await w2.handler.coalesce.flushPeer('lily', 'zero');
	eq('degraded digest delivered once (unavailable)', [w2.delivered.length, w2.delivered[0][1].content[0].text.includes('full_text=unavailable')], [1, true]);
	fail2 = false;
	const retryOk = await w2.handler.coalesce.flushPeer('lily', 'zero');
	eq('the copy retry succeeds and does not mint a second digest', [retryOk, w2.delivered.length], [true, 1]);
	eq('and it archives + takes the rows', [coal2.pending('zero').length, w2.handler.coalesce.archiveDegraded.has('lily\u0000zero')], [0, false]);
	const after = await real2('zero');
	eq('rows are already taken, so a further archive call has nothing to copy', after, null);
	check('a retry-ok log line exists', w2.logs.some((l) => l.includes('archive retry ok for zero')));
	w.handler.coalesce.stop();
	w2.handler.coalesce.stop();
}

console.log('\nflow: durable restart — pending queue survives; delivered rows are not aborted');
{
	const w1 = makeWorld('restart', { coalesce: { enabled: true, window_seconds: 600, sweep_seconds: 60 } });
	await w1.signedReceive({ id: 'q-1', action: 'info', reply: 'no', body: 'before restart one' });
	await w1.signedReceive({ id: 'q-2', action: 'info', reply: 'no', body: 'before restart two' });
	w1.handler.coalesce.stop();

	// A new handler over the same state dir = a process restart. Its connect reconciliation must
	// leave the coalesced delivered rows ALONE (they are still in the pending queue).
	const w2 = makeWorld('restart', { coalesce: { enabled: true, window_seconds: 0, sweep_seconds: 60 } });
	eq('after restart the pending queue still holds both rows', w2.handler.coalesce.coalescers.get('lily').pending('zero').map((x) => x.id), ['q-1', 'q-2']);
	eq('reconcile at connect did NOT abort coalesced pending rows (still delivered)', ['q-1', 'q-2'].map((id) => w2.latestOf(id)?.state), ['delivered', 'delivered']);
	await w2.handler.coalesce.flushPeer('lily', 'zero');
	eq('the restarted process flushes both into one digest turn', [w2.delivered.length, w2.delivered[0][1].content[0].text.includes('2 messages from zero')], [1, true]);
	const msg = w2.delivered[0][1];
	w2.deliverEvents(msg, 21);
	eq('and the take writes turn_started → turn_completed for both after the restart', ['q-1', 'q-2'].map((id) => rowsFor(w2.readRows(), id).map((r) => r.state)), [['delivered', 'turn_started', 'turn_completed'], ['delivered', 'turn_started', 'turn_completed']]);
	w2.handler.coalesce.stop();
}

console.log('\nflow: a digest queued in the durable inbox across a restart still maps every item');
{
	// Deliver a digest, then write the session log as if the digest user message was spliced into
	// the inbox and the process died before the take. A new handler's scanDurableInbox must see
	// ALL item ids via the digest prompt's per-item markers (envelopeIdsFromText).
	const w1 = makeWorld('inbox-restart', { coalesce: { enabled: true, window_seconds: 0, sweep_seconds: 60 } });
	await w1.signedReceive({ id: 'k-1', action: 'info', reply: 'no', body: 'inbox one' });
	await w1.signedReceive({ id: 'k-2', action: 'info', reply: 'no', body: 'inbox two' });
	await w1.handler.coalesce.flushPeer('lily', 'zero');
	const digestMsg = w1.delivered[0][1];
	check('the digest prompt carries a marker for each item id', digestMsg.content[0].text.includes('[mesh from zero · id k-1') && digestMsg.content[0].text.includes('[mesh from zero · id k-2'));
	// simulate the session log: splice inserted into next-turn, no turn yet.
	const sdir = join(w1.root, 'sessions', '--C-work--', sessionId);
	mkdirSync(sdir, { recursive: true });
	const rec = { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ role: 'user', id: digestMsg.id, content: digestMsg.content }] } };
	writeFileSync(join(sdir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`${JSON.stringify(rec)}\n`, 'utf8')));
	w1.handler.coalesce.stop();

	const w2 = makeWorld('inbox-restart', { coalesce: { enabled: true, window_seconds: 0, sweep_seconds: 60 } });
	eq('restart reconcile: both digest items are backed by the durable inbox → still delivered, not aborted', ['k-1', 'k-2'].map((id) => w2.latestOf(id)?.state), ['delivered', 'delivered']);
	const digestTurnMsg = { id: digestMsg.id, content: digestMsg.content };
	w2.deliverEvents(digestTurnMsg, 31);
	eq('the take after restart writes turn_started → turn_completed for BOTH items', ['k-1', 'k-2'].map((id) => rowsFor(w2.readRows(), id).map((r) => r.state)), [['delivered', 'turn_started', 'turn_completed'], ['delivered', 'turn_started', 'turn_completed']]);
	w2.handler.coalesce.stop();
}

console.log('\nflow: a digest whose rows are dropped as cancelled is turn_aborted for every item');
{
	const w = makeWorld('cancel', { coalesce: { enabled: true, window_seconds: 0, sweep_seconds: 60 } });
	await w.signedReceive({ id: 'c-1', action: 'info', reply: 'no', body: 'cancel one' });
	await w.signedReceive({ id: 'c-2', action: 'info', reply: 'no', body: 'cancel two' });
	await w.handler.coalesce.flushPeer('lily', 'zero');
	const msg = w.delivered[0][1];
	// splice inserted, then removed with outcome canceled (a queued message discarded) → both abort.
	w.emit({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ role: 'user', id: msg.id, content: msg.content }] } });
	w.emit({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } });
	eq('a cancelled digest aborts EVERY carried item, never completes', ['c-1', 'c-2'].map((id) => w.latestOf(id)?.state), ['turn_aborted', 'turn_aborted']);
	w.handler.coalesce.stop();
}

console.log('\nflow: inbound finding=1 coalesced still counts against the finding budget');
{
	const w = makeWorld('finding', { coalesce: { enabled: true, window_seconds: 600, sweep_seconds: 60 } });
	const about = `fleet/shared/scripts/x.py@${'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'}`;
	const env = buildEnvelope({ from: 'zero', to: 'lily', id: 'f-1', action: 'info', reply: 'no', about, finding: '1', body: 'a finding stored as info' });
	const raw = Buffer.from(wireBody('zero', env));
	const ts = String(Math.floor(Date.now() / 1000));
	const r = await w.call('POST', '/mesh/receive', { headers: { 'x-mesh-signature': signPayload(createPrivateKey(zeroPrivPem), ts, raw), 'x-mesh-timestamp': ts, 'content-type': 'application/json' }, body: raw });
	eq('an inbound finding=1 non-urgent message is coalesced', [r.code, r.json?.coalesced], [200, true]);
	const rows = readFileSync(w.settings.findingBudgetFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	eq('and its accepted inbound finding is recorded in the (pair, path) budget', [rows.length, rows[0].pair, rows[0].path, rows[0].direction, rows[0].message_id], [1, 'lily|zero', 'fleet/shared/scripts/x.py', 'in', 'f-1']);
	w.handler.coalesce.stop();
}

rmSync(root, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
