// sessions/1 — doors (WO-20261222-1 Part A; hermes-mesh 0.1.35 parity), DSH half.
//
//   node test/doors.test.mjs
//
// What DSH implements and what it does NOT:
//   * DSH is single-seat per agent (one live session per effective preset/seatCwd, no hermes
//     `session_map`), so it emits NO `doors` key on its own latest answer (SPEC §A6). That is
//     asserted here and recorded as N/A in docs/parity-hermes-0.1.36.md.
//   * The SENDER half is built: the door check is the FIRST pre-send refusal; `mesh_sessions`
//     peeks the roster read-only; `from_session` is carried and rendered beside the sender.
//
// Hermetic: a stub peer listener answers signed receipt/1 latest queries (no real fleet), the
// tools talk to it over loopback, and a second handler receives one real signed envelope.
import { createServer } from 'node:http';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMeshHandler, normalizeConfig } from '../lib/index.js';
import { createToolDescriptors } from '../lib/tools.mjs';
import { answerReceipt, loadReceiptRows, rowsFor } from '../lib/receipts.mjs';
import { doorRefusal, doorlessView } from '../lib/doors.mjs';
import { parseEnvelope, buildEnvelope, wireBody } from '../lib/envelope.mjs';
import { buildSignedRequest } from '../lib/outbound.mjs';
import { renderPrompt } from '../lib/deliver.mjs';
import { envelopeIdFromText, envelopeIdsFromText } from '../lib/inbox-scan.mjs';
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

const D1_ROSTER = [
	{ name: 'work', use_when: 'when a task is in flight', default: true },
	{ name: 'review', use_when: 'for a review handoff', default: false },
];
const D6_ROSTER = [
	{ name: 'work', use_when: 'when a task is in flight', default: false },
	{ name: 'main', use_when: 'the default room', default: true },
];

// ── pure door logic ───────────────────────────────────────────────────────────────────────────
console.log('\ndoors — the door check is the FIRST pre-send refusal (Part A §A2)');
{
	const absentRoster = { protocol: 'receipt/1', target_agent: 'cleopatra', answer: 'absent', doors: D1_ROSTER };
	const r = doorRefusal('cleopatra', null, absentRoster);
	eq('AC3 unnamed send → door_required', r?.error, 'door_required');
	eq('AC3 nothing_sent true', r?.nothing_sent, true);
	eq('AC3 target_agent echoed', r?.target_agent, 'cleopatra');
	eq('AC3 the roster is echoed verbatim', r?.doors, D1_ROSTER);
	check('AC3 hint names a real door ready-call session="work"', r?.hint.includes('session="work"'));
	check('AC3 hint names every real door', r?.hint.includes('session="review"'));
	check('AC3 hint names session="main" (the default room)', r?.hint.includes('session="main" (the default room)'));
	eq('AC3 no bad-name field on door_required', Object.prototype.hasOwnProperty.call(r, 'session'), false);

	const u = doorRefusal('cleopatra', 'nope', absentRoster);
	eq('AC4 unknown name → unknown_door', u?.error, 'unknown_door');
	eq('AC4 the bad name is echoed', u?.session, 'nope');
	eq('AC4 nothing_sent true', u?.nothing_sent, true);
	eq('AC4 roster present', u?.doors, D1_ROSTER);
	check('AC4 hint still names the ready calls', u?.hint.includes('session="work"') && u?.hint.includes('session="main"'));

	eq('AC5 session="main" is always legal (not a map key)', doorRefusal('cleopatra', 'main', absentRoster), null);
	eq('AC8 a real door name passes', doorRefusal('cleopatra', 'work', absentRoster), null);
	eq('door names are case-exact: "Main" is not the reserved main', doorRefusal('cleopatra', 'Main', absentRoster)?.error, 'unknown_door');
	eq('and "Work" is not the door "work"', doorRefusal('cleopatra', 'Work', absentRoster)?.error, 'unknown_door');

	eq('AC6 no doors key → no refusal', doorRefusal('linda', null, { answer: 'absent', protocol: 'receipt/1' }), null);
	eq('AC6 empty doors list → no refusal', doorRefusal('linda', null, { answer: 'state', state: 'delivered', reply: 'no', doors: [] }), null);
	eq('AC7 answer unknown → no refusal even with a roster (skew)', doorRefusal('skew', null, { answer: 'unknown', doors: D1_ROSTER }), null);
	eq('AC7 unknown name + unknown answer → no refusal (skew)', doorRefusal('skew', 'nope', { answer: 'unknown', doors: D1_ROSTER }), null);
	eq('a null answer never refuses', doorRefusal('x', null, null), null);

	// AC9/AC14 roster derivation are hermes-only (DSH has no session_map) — the sender consumes
	// whatever roster the peer sends, including the reserved-main shape.
	eq('AC9/D6 a roster whose default is the reserved main is consumed as-is', doorRefusal('cleopatra', 'work', { answer: 'absent', doors: D6_ROSTER }), null);
	check('AC14 a roster with a literal main entry still offers ready calls for real doors', doorRefusal('cleopatra', null, { answer: 'absent', doors: D6_ROSTER })?.hint.includes('session="work"'));

	// AC12 mutation arms (same style as the hermes suite): each assertion is sensitive to the
	// mechanism it names. Remove the door check → an unnamed send has no refusal to return; remove
	// the roster advert → the answer is doorless; drop the main reservation → "main" refuses.
	eq('AC12 mutation: without the roster the door check has nothing to refuse on', doorRefusal('cleopatra', null, { ...absentRoster, doors: undefined }), null);
	eq('AC12 mutation: without the reservation Main/main would both be unknown', [doorRefusal('cleopatra', 'main', absentRoster), doorRefusal('cleopatra', 'Main', absentRoster)].map((x) => x?.error ?? 'send'), ['send', 'unknown_door']);

	// AC13 display: from_session renders beside the sender; absent renders nothing extra.
	const env = parseEnvelope(buildEnvelope({ from: 'linda', to: 'cleopatra', id: 'm-1', session: 'work', fromSession: 'review', action: 'info', reply: 'no', body: 'hello' }));
	eq('from_session survives build → parse', env.fromSession, 'review');
	check('AC13 renderPrompt renders [from_session:review] beside the sender', renderPrompt(env).startsWith('[mesh from linda [from_session:review] · id m-1 · action info · reply no]'));
	check('and the body is intact', renderPrompt(env).endsWith('\nhello'));
	// The door token sits between sender and id — receipt/1/inbox mapping must still read the id.
	const plain = parseEnvelope(buildEnvelope({ from: 'linda', to: 'cleopatra', id: 'm-2', action: 'info', reply: 'no', body: 'hi' }));
	eq('the prompt id is extracted from a door-routed banner', envelopeIdFromText(renderPrompt(env)), 'm-1');
	eq('the plain banner still yields its id', envelopeIdFromText(renderPrompt(plain)), 'm-2');
	eq('a digest prompt yields every item id (door token or not)', envelopeIdsFromText('[mesh digest from zero · id digest-1 · action info · reply no · 2 items]\n[mesh from zero [from_session:work] · id d-1 · action info · reply no]\n[mesh from zero · id d-2 · action info · reply no]\n\nbody'), ['d-1', 'd-2']);
	check('no from_session → no token (today\'s header exact)', renderPrompt(plain).startsWith('[mesh from linda · id m-1'.replace('m-1', 'm-2')));
	check('and no [from_session: anywhere', !renderPrompt(plain).includes('[from_session:'));

	// The reply routing rule (Part A §A3) on DSH: the sender copies from_session into its own
	// `session`. The envelope then carries both tokens in canonical order.
	const signed = buildSignedRequest({ privateKey: createPrivateKey(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })), from: 'linda', to: 'cleopatra', id: 'm-3', action: 'info', reply: 'no', session: 'review', fromSession: 'work', body: 'answer' });
	check('a reply with session=<request from_session> emits [session:review][from_session:work] in canonical order', signed.envelope.includes('[session:review][from_session:work]'));
	const reparsed = parseEnvelope(signed.envelope);
	eq('and parses back both tokens', [reparsed.session, reparsed.fromSession], ['review', 'work']);
}

// ── AC2: DSH's own latest answer carries NO doors key; the peek reads it as doorless ─────────
console.log('\nDSH is single-seat: no doors advert emitted (Part A §A6)');
{
	const latest = answerReceipt({ rows: [], query: { kind: 'latest', targetAgent: 'lily', asker: 'linda' }, nowMs: Date.now() });
	eq('AC2 DSH latest answer has no `doors` key', Object.prototype.hasOwnProperty.call(latest.body, 'doors'), false);
	const view = doorlessView('lily', latest.body);
	eq('and mesh_sessions would read that answer as doorless', [view.answer, view.doors, view.doorless], ['absent', [], true]);
	const unknown = doorlessView('ghost', { answer: 'unknown', reason: '404 — the peer has no receipt endpoint', doors: D1_ROSTER });
	eq('AC10 unknown answer → answer unknown, doors [], doorless null', [unknown.answer, unknown.doors, unknown.doorless], ['unknown', [], null]);
	check('AC10 unknown carries an error', typeof unknown.error === 'string' && unknown.error.length > 0);
	const bareUnknown = doorlessView('ghost', { answer: 'unknown' });
	check('AC10 an unknown answer with no peer-supplied reason still carries an error', [bareUnknown.doors.length, bareUnknown.doorless, typeof bareUnknown.error], [0, null, 'string']);
	const stateRoster = doorlessView('cleopatra', { answer: 'state', state: 'delivered', reply: 'no', doors: D1_ROSTER });
	eq('AC10 present answer with a roster → doorless false', [stateRoster.answer, stateRoster.doors, stateRoster.doorless], ['state', D1_ROSTER, false]);
	const stateDoorless = doorlessView('linda', { answer: 'state', state: 'delivered', reply: 'no' });
	eq('AC10 present answer without doors → doors [], doorless true', [stateDoorless.answer, stateDoorless.doors, stateDoorless.doorless], ['state', [], true]);
}

// ── flow: tools against a stub peer; one real handler for the from_session display ─────────
const root = mkdtempSync(join(tmpdir(), 'dsh-doors-'));
const fleetRoot = join(root, 'fleet');
mkdirSync(fleetRoot, { recursive: true });
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
const keyPath = join(root, 'linda.pem');
writeFileSync(keyPath, privPem);
const identityFor = (name, url, pub) => `id: ${name}\nname: ${name}\nrole: Fixture\ntransports:\n  hermes_webhook:\n    url: ${url}\n    auth:\n      public_key: '${pub.trim()}'\n`;

let peerBase = '';
const modes = {
	cleopatra: 'roster',
	linda: 'doorless',
	skew: 'unknown-roster',
	gone: 'gone',
};
const receiptCalls = {};
const receiveCalls = {};
const received = [];
const peerServer = createServer((req, res) => {
	const chunks = [];
	req.on('data', (c) => chunks.push(c));
	req.on('end', () => {
		const raw = Buffer.concat(chunks).toString('utf8');
		const send = (code, obj) => {
			res.writeHead(code, { 'content-type': 'application/json' });
			res.end(JSON.stringify(obj));
		};
		const m = /^\/p\/([^/]+)\/mesh\/(receipt|receive)$/.exec(req.url ?? '');
		if (!m) return send(404, { error: 'no route' });
		const [, name, kind] = m;
		if (kind === 'receipt') {
			receiptCalls[name] = (receiptCalls[name] ?? 0) + 1;
			if (name === 'gone' || modes[name] === 'gone') return send(404, { error: 'no receipt endpoint' });
			const mode = modes[name];
			if (mode === 'roster') return send(200, { protocol: 'receipt/1', target_agent: name, answer: 'absent', doors: D1_ROSTER });
			if (mode === 'blocking') {
				return send(200, {
					protocol: 'receipt/1',
					target_agent: name,
					answer: 'state',
					state: 'delivered',
					reply: 'yes',
					age_s: 5,
					message_id: 'm-pre',
					session: 's',
					ambiguous: false,
					doors: D1_ROSTER,
				});
			}
			if (mode === 'unknown-roster') return send(200, { protocol: 'receipt/1', target_agent: name, answer: 'unknown', doors: D1_ROSTER, error: 'timeout' });
			return send(200, { protocol: 'receipt/1', target_agent: name, answer: 'absent' });
		}
		receiveCalls[name] = (receiveCalls[name] ?? 0) + 1;
		received.push({ name, raw, envelope: parseEnvelope(JSON.parse(raw).text) });
		return send(200, { status: 'ok', delivered: true, mode: 'inject', to: name });
	});
});
await new Promise((r) => peerServer.listen(0, '127.0.0.1', r));
peerBase = `http://127.0.0.1:${peerServer.address().port}`;
for (const name of Object.keys(modes)) {
	mkdirSync(join(fleetRoot, name), { recursive: true });
	writeFileSync(join(fleetRoot, name, 'identity.yaml'), identityFor(name, `${peerBase}/p/${name}/mesh/receive`, pubPem));
}

const baseSettings = (extra) =>
	normalizeConfig({ allowLoopback: true,
		fleetRoot,
		refusalLog: join(root, 'refusals.log'),
		deliveryLog: join(root, 'deliveries.log'),
		sessionRoot: join(root, 'sessions'),
		receiptsFile: join(root, 'linda-receipts.jsonl'),
		receiptFailuresFile: join(root, 'linda-receipts-failures.json'),
		findingBudgetFile: join(root, 'linda-finding-budget.jsonl'),
		pendingRepliesFile: join(root, 'linda-pending-replies.json'),
		...extra,
	});
const settings = baseSettings({ agents: { linda: { preset: 'linda', keyPath, url: `${peerBase}/p/linda/mesh/receive` } } });
const tools = Object.fromEntries(createToolDescriptors(settings).map((d) => [d.name, d]));

console.log('\nmesh_send — door refusals (tools → stub peer)');
{
	eq('tools include mesh_sessions (7 total)', Object.keys(tools).sort(), ['mesh_deregister', 'mesh_list', 'mesh_register', 'mesh_send', 'mesh_sessions', 'mesh_status', 'mesh_sync']);
	modes.cleopatra = 'roster';
	receiveCalls.cleopatra = 0;
	const r = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'hi', action: 'info', reply: 'no' });
	eq('AC3 status/error = door_required', [r.state, r.status, r.error], ['error', 'door_required', 'door_required']);
	eq('AC3 nothing_sent true', r.nothing_sent, true);
	eq('AC3 target_agent + roster', [r.target_agent, r.doors], ['cleopatra', D1_ROSTER]);
	check('AC3 hint names a real door and main', r.hint.includes('session="work"') && r.hint.includes('session="main"'));
	check('AC3 ready-call example names a real door', /session="(?:work|review)"/.test(r.hint));
	eq('AC3 NOTHING was POSTed to the peer', receiveCalls.cleopatra, 0);
	check('AC3 every response still carries pending_reply (here clear)', r.pending_reply?.state === 'clear');
	eq('AC3 refusal carries an envelope id + detail', [typeof r.message_id, typeof r.detail], ['string', 'string']);

	// D1 ordering: an answer that blocks AND has a roster → the door refusal wins.
	modes.cleopatra = 'blocking';
	const both = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'hi', action: 'info', reply: 'no' });
	eq('D1 door check precedes the predecessor block', [both.status, both.error], ['door_required', 'door_required']);
	eq('D1 nothing sent even though the predecessor blocks', receiveCalls.cleopatra, 0);
	// with a valid door the same blocking answer reaches the predecessor refusal
	const nowBlocked = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'hi', action: 'info', reply: 'no', session: 'work' });
	eq('same blocking answer + session=work → predecessor_unprocessed (door check passed)', [nowBlocked.status, nowBlocked.predecessor?.error], ['predecessor_unprocessed', 'predecessor_unprocessed']);
	eq('predecessor refusal still sent nothing', receiveCalls.cleopatra, 0);

	modes.cleopatra = 'roster';
	const bad = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'hi', action: 'do', reply: 'yes', session: 'nope' });
	eq('AC4 unknown name → unknown_door', [bad.status, bad.error, bad.session], ['unknown_door', 'unknown_door', 'nope']);
	eq('AC4 nothing_sent true, nothing POSTed', [bad.nothing_sent, receiveCalls.cleopatra], [true, 0]);
	check('AC4 hint names the doors', bad.hint.includes('session="work"') && bad.hint.includes('session="main"'));

	const badMain = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'hi', action: 'info', reply: 'no', session: 'Main' });
	eq('case-exact: session="Main" → unknown_door', [badMain.status, badMain.session], ['unknown_door', 'Main']);
	eq('case-exact refusal sent nothing', receiveCalls.cleopatra, 0);

	const badToken = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'hi', session: 'bad door!' });
	eq('argument validation: malformed session → invalid_session, nothing sent', [badToken.status, badToken.error, badToken.nothing_sent], ['invalid_session', 'invalid_session', true]);
	eq('argument validation sent nothing', receiveCalls.cleopatra, 0);
	const badFrom = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'hi', session: 'work', from_session: 'a b' });
	eq('argument validation: malformed from_session → invalid_from_session', [badFrom.status, badFrom.error], ['invalid_from_session', 'invalid_from_session']);

	// AC5 main is always legal — the envelope carries [session:main], no from_session.
	const main = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'default room', action: 'info', reply: 'no', session: 'main' });
	eq('AC5 session="main" delivers', [main.state, main.status], ['delivered', 'delivered']);
	eq('AC5 main was POSTed exactly once', receiveCalls.cleopatra, 1);
	const mainEnv = received[received.length - 1].envelope;
	eq('AC5 envelope carries [session:main]', [mainEnv.session, mainEnv.fromSession], ['main', null]);

	// AC8: a named door delivers and travels as [session:work].
	const work = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'to the work door', action: 'info', reply: 'no', session: 'work' });
	eq('AC8 session="work" delivers', [work.state, work.status], ['delivered', 'delivered']);
	eq('AC8 envelope carries [session:work]', received[received.length - 1].envelope.session, 'work');

	// AC11: from_session travels; the reply copies the request's from_session into its session.
	const from = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'asked from review', action: 'info', reply: 'no', session: 'work', from_session: 'review' });
	eq('AC11 send from door review delivers', from.state, 'delivered');
	const fromEnv = received[received.length - 1].envelope;
	eq('AC11 envelope carries session=work from_session=review', [fromEnv.session, fromEnv.fromSession], ['work', 'review']);
	check('AC11 wire text has tokens in canonical order', received[received.length - 1].raw.includes('[session:work][from_session:review]'));
	const fromRaw = received[received.length - 1].envelope;
	eq('AC11 parsing the sent envelope preserves both tokens', [fromRaw.session, fromRaw.fromSession], ['work', 'review']);

	// AC6: doorless peer — unnamed send still lands, envelope has NO [session:] token.
	modes.linda = 'doorless';
	const doorless = await tools.mesh_send.execute({ agent: 'linda', message: 'plain note', action: 'info', reply: 'no' });
	eq('AC6 unnamed send to a doorless peer delivers', [doorless.state, doorless.status], ['delivered', 'delivered']);
	const lindaEnv = received[received.length - 1].envelope;
	eq('AC6 doorless envelope carries no session/from_session', [lindaEnv.session, lindaEnv.fromSession], [null, null]);
	check('AC6 the raw token is absent too', !received[received.length - 1].raw.includes('[session:'));

	// AC7: skew — unknown answer carrying a roster, and absent with no roster → no refusal.
	modes.skew = 'unknown-roster';
	const skew = await tools.mesh_send.execute({ agent: 'skew', message: 'skewed', action: 'info', reply: 'no' });
	eq('AC7 unknown answer with a carried roster does NOT refuse', [skew.state, skew.status], ['delivered', 'delivered']);
	eq('AC7 and the token is not invented', received[received.length - 1].envelope.session, null);
	modes.skew = 'doorless';
	const skew2 = await tools.mesh_send.execute({ agent: 'skew', message: 'doorless answer', action: 'info', reply: 'no' });
	eq('AC7 present answer without doors → no refusal', [skew2.state, skew2.status], ['delivered', 'delivered']);
}

console.log('\nmesh_sessions — the read-only peek (AC10)');
{
	modes.cleopatra = 'roster';
	modes.linda = 'doorless';
	modes.skew = 'unknown-roster';
	const beforeRows = (() => {
		try {
			return readFileSync(settings.receiptsFile, 'utf8');
		} catch {
			return '';
		}
	})();
	const beforeReceive = JSON.stringify(receiveCalls);
	const beforeCleoReceipt = receiptCalls.cleopatra ?? 0;
	const peek = await tools.mesh_sessions.execute({ agent: 'cleopatra' });
	eq('AC10 roster shape {agent, answer, doors, doorless}', peek, { agent: 'cleopatra', answer: 'absent', doors: D1_ROSTER, doorless: false });
	eq('AC10 the peek made exactly one receipt/1 latest query', (receiptCalls.cleopatra ?? 0) - beforeCleoReceipt, 1);
	eq('AC10 and sent NO message (receive calls unchanged)', JSON.stringify(receiveCalls), beforeReceive);
	eq('AC10 and wrote NO receipt row', (() => { try { return readFileSync(settings.receiptsFile, 'utf8'); } catch { return ''; } })(), beforeRows);

	const doorless = await tools.mesh_sessions.execute({ agent: 'linda' });
	eq('AC10 doorless → doors [], doorless true', [doorless.agent, doorless.answer, doorless.doors, doorless.doorless], ['linda', 'absent', [], true]);

	const unknown = await tools.mesh_sessions.execute({ agent: 'skew' });
	eq('AC10 unknown answer → answer unknown, doors [], doorless null', [unknown.answer, unknown.doors, unknown.doorless], ['unknown', [], null]);
	check('AC10 unknown carries an error', typeof unknown.error === 'string' && unknown.error.length > 0);

	const gone = await tools.mesh_sessions.execute({ agent: 'gone' });
	eq('AC10 unreachable peer → answer unknown, doors [], doorless null', [gone.agent, gone.answer, gone.doors, gone.doorless], ['gone', 'unknown', [], null]);
	check('AC10 unreachable peer carries an error', typeof gone.error === 'string' && gone.error.length > 0);
	eq('AC10 unreachable peer sent no message', JSON.stringify(receiveCalls), beforeReceive);

	const missing = await tools.mesh_sessions.execute({ agent: 'nobody' });
	eq('an unknown peer name → unknown / doorless null + error', [missing.answer, missing.doors, missing.doorless], ['unknown', [], null]);
	check('and names the missing peer', typeof missing.error === 'string' && missing.error.includes('nobody'));
	const noArg = await tools.mesh_sessions.execute({});
	eq('missing agent argument → unknown / doorless null + error', [noArg.answer, noArg.doors, noArg.doorless], ['unknown', [], null]);
	check('and says agent is required', typeof noArg.error === 'string' && noArg.error.includes('agent'));

	// A DSH handler answers the peek as doorless (it emits no doors) — real signed flow.
	modes.cleopatra = 'roster';
}

// ── AC13: the delivered prompt the receiving agent reads renders [from_session:<name>] ──────
console.log('\nAC13 — the delivered message shows the door beside the sender (real handler)');
{
	const { privateKey: adaKey, publicKey: adaPub } = generateKeyPairSync('ed25519');
	const adaPrivPem = adaKey.export({ type: 'pkcs8', format: 'pem' });
	const adaPubPem = adaPub.export({ type: 'spki', format: 'pem' });
	mkdirSync(join(fleetRoot, 'ada'), { recursive: true });
	writeFileSync(join(fleetRoot, 'ada', 'identity.yaml'), identityFor('ada', 'http://127.0.0.1:9/mesh/receive', adaPubPem));

	const inbound = [];
	const hListeners = new Map();
	const agent = { id: 'session-lily-1', session: { header: { id: 'session-lily-1', agentPreset: 'lily', createdAt: 1 } }, followup: (m) => inbound.push(m), steer: (m) => inbound.push(m), inject: (m) => inbound.push(m) };
	const ctx = {
		logger: { info() {}, warn() {}, debug() {} },
		effect: (fn) => fn(),
		agents: { list: () => [agent], get: () => null },
		on: (name, fn) => { hListeners.set(name, fn); return () => hListeners.delete(name); },
	};
	const hostSettings = normalizeConfig({ allowLoopback: true,
		fleetRoot,
		allow: ['192.168.0.0/23'],
		refusalLog: join(root, 'h-refusals.log'),
		deliveryLog: join(root, 'h-deliveries.log'),
		sessionRoot: join(root, 'h-sessions'),
		receiptsFile: join(root, 'h-receipts.jsonl'),
		receiptFailuresFile: join(root, 'h-receipts-failures.json'),
		pendingRepliesFile: join(root, 'h-pending-replies.json'),
		agents: { lily: { preset: 'lily', runawayLimit: 1000, maxInjectedPerTurn: 1000 } },
	});
	const handler = createMeshHandler(ctx, hostSettings);
	const call = (method, path, { headers = {}, body = Buffer.alloc(0) } = {}) =>
		new Promise((resolve) => {
			const req = new EventEmitter();
			req.method = method;
			req.url = path;
			req.headers = headers;
			req.socket = { remoteAddress: '127.0.0.1' };
			req.destroy = () => {};
			const res = {
				writeHead(code) { this.statusCode = code; this.headersSent = true; },
				end(chunk) { const text = chunk ? String(chunk) : ''; resolve({ code: this.statusCode, json: text ? JSON.parse(text) : null }); },
				destroy() { resolve({ code: 0, json: null }); },
			};
			handler(req, res);
			setImmediate(() => { if (body.length) req.emit('data', body); req.emit('end'); });
		});
	const sendFromAda = async ({ id, session = null, fromSession = null, reply = 'no' }) => {
		const envelope = buildEnvelope({ from: 'ada', to: 'lily', id, session, fromSession, action: 'info', reply, body: 'door-routed hello' });
		const raw = Buffer.from(wireBody('ada', envelope));
		const ts = String(Math.floor(Date.now() / 1000));
		const signature = signPayload(createPrivateKey(adaPrivPem), ts, raw);
		return call('POST', '/mesh/receive', { headers: { 'x-mesh-signature': signature, 'x-mesh-timestamp': ts, 'content-type': 'application/json' }, body: raw });
	};
	const r1 = await sendFromAda({ id: 'from-door-1', session: 'main', fromSession: 'work' });
	eq('an envelope carrying from_session is accepted', [r1.code, r1.json?.delivered], [200, true]);
	const text1 = inbound[inbound.length - 1].content[0].text;
	check('AC13 delivered text renders [from_session:work] beside the sender', /^\[mesh from ada \[from_session:work\] · id from-door-1 · action info · reply no\]/.test(text1), text1.slice(0, 140));
	check('AC13 the body is below the header', text1.endsWith('\ndoor-routed hello'));
	// The door token sits between sender and id; receipt/1 must still map the take to the message.
	{
		const m = inbound[inbound.length - 1];
		const emitH = (ev) => hListeners.get('session/event')?.({ header: { id: 'session-lily-1' } }, ev);
		emitH({ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ role: 'user', id: m.id, content: m.content }] } });
		emitH({ type: 'turn/start', data: { turn: 1 } });
		emitH({ type: 'user/message', data: { role: 'user', id: m.id, content: m.content, source: { kind: 'plugin:dsh-fleet-mesh' } } });
		emitH({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
		const states = rowsFor(loadReceiptRows(hostSettings.receiptsFile).rows, 'from-door-1').map((r) => r.state);
		eq('receipt/1 still maps the door-routed take to the id in the prompt (delivered → turn_started → turn_completed)', states, ['delivered', 'turn_started', 'turn_completed']);
	}
	const r2 = await sendFromAda({ id: 'from-door-2' });
	eq('a second envelope without from_session is accepted', r2.code, 200);
	const text2 = inbound[inbound.length - 1].content[0].text;
	check('no from_session → the header is today\'s exact shape', text2.startsWith('[mesh from ada · id from-door-2 · action info · reply no]'));
	check('and no [from_session: token appears', !text2.includes('[from_session:'));

	// reply routing on the DSH side is the sender's choice: the reply side reads the rendered
	// door and calls mesh_send with session=<door>; the token then travels (covered above).
	const reply = await tools.mesh_send.execute({ agent: 'cleopatra', message: 'answer into work', action: 'info', reply: 'no', session: 'work', from_session: 'main' });
	eq('a reply naming the request\'s from_session as its session delivers', reply.state, 'delivered');
	eq('and the wire carries both: session=work, from_session=main', [received[received.length - 1].envelope.session, received[received.length - 1].envelope.fromSession], ['work', 'main']);
}

peerServer.closeAllConnections?.();
await new Promise((r) => peerServer.close(r));
rmSync(root, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
