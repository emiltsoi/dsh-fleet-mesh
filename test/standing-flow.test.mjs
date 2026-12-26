// standing/1 — flow suite: the (pair, path) finding budget and the §A6 carrier over the
// REAL mesh_send tool talking to the REAL receive route on real sockets.
//
// Vectors: fleet/artifacts/wave.../VECTORS.md — B1–B8 (budget, sender-side, linda → cleopatra
// on PATH) and H1–H2b (health + carrier). Names and constants are the vectors' own:
//   PATH  = fleet/shared/scripts/x.py
//   SHA   = e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
//   ABOUT = PATH@SHA;  CID = C-0123456789abcdef
// Drive: STANDING_CONFORMANCE_PRINT=1 node test/standing-flow.test.mjs prints every observed value.
//
// Two seats are modelled, each with its own budget ledger (a seat's ledger records its own
// outbound finding=1 messages AND the inbound finding=1 it accepted — §A4.1 unordered half):
//   * linda   — the sender seat  (tools + budget linda-finding-budget.jsonl)
//   * cleopatra — the receiver seat (handler records inbound; her own tools read the same ledger)
// hotaru shares cleopatra's listener but is a different pair. vera is a transport-failure peer.
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMeshHandler, normalizeConfig } from '../lib/index.js';
import { createToolDescriptors } from '../lib/tools.mjs';
import { FindingBudgetStore, canonicalPair } from '../lib/standing.mjs';
import { parseEnvelope } from '../lib/envelope.mjs';

let pass = 0;
let fail = 0;
const eq = (name, actual, expected) => {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) {
		pass += 1;
		console.log(`  ok   ${name}`);
	} else {
		fail += 1;
		console.log(`  FAIL ${name}\n         expected ${e}\n         actual   ${a}`);
	}
};
const ok = (name, value) => {
	if (value) {
		pass += 1;
		console.log(`  ok   ${name}`);
	} else {
		fail += 1;
		console.log(`  FAIL ${name}`);
	}
};
const OBS = (tag, value) => {
	if (process.env.STANDING_CONFORMANCE_PRINT) console.log(`OBSERVED ${tag} ${JSON.stringify(value)}`);
};

// ── vector constants ────────────────────────────────────────────────────────────────────────
const PATH = 'fleet/shared/scripts/x.py';
const SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ABOUT = `${PATH}@${SHA}`;
const OTHER_PATH = 'fleet/shared/scripts/y.py';
const OTHER_ABOUT = `${OTHER_PATH}@${SHA}`;
const Z_PATH = 'fleet/shared/scripts/z.py';
const Z_ABOUT = `${Z_PATH}@${SHA}`;
const CID = 'C-0123456789abcdef';
const HINT = 'file a WO row about this path at the ledger door (:8892), then resend with finding_budget_reset=<WO id>';
const PAIR = canonicalPair('linda', 'cleopatra'); // "cleopatra|linda"
const PAIR_H = canonicalPair('linda', 'hotaru'); // "hotaru|linda"
const PAIR_V = canonicalPair('linda', 'vera');
const PAIR_C = canonicalPair('linda', 'carrierpeer');

// ── keys + identities ───────────────────────────────────────────────────────────────────────
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
const root = mkdtempSync(join(tmpdir(), 'dfm-standing-flow-'));
const fleetRoot = join(root, 'fleet');
mkdirSync(fleetRoot, { recursive: true });
const keyPath = join(root, 'linda.pem');
writeFileSync(keyPath, privPem);
const identityFor = (name, url) =>
	`id: ${name}\nname: ${name}\nrole: Fixture\ntransports:\n  hermes_webhook:\n    url: ${url}\n    auth:\n      public_key: '${pubPem.trim()}'\n`;

// Three listeners are started BEFORE identities exist (their ports are needed for the URLs):
//  cleopatra listener (serves cleopatra + hotaru), linda listener, and a carrier stub.
let cleopatraHandler = null;
let lindaHandler = null;
const cleoServer = createServer((req, res) => cleopatraHandler(req, res));
const lindaServer = createServer((req, res) => lindaHandler(req, res));
await new Promise((r) => cleoServer.listen(0, '127.0.0.1', r));
await new Promise((r) => lindaServer.listen(0, '127.0.0.1', r));
const cleoBase = `http://127.0.0.1:${cleoServer.address().port}`;
const lindaBase = `http://127.0.0.1:${lindaServer.address().port}`;

const receivedCleo = [];
const receivedHotaru = [];
const receivedLinda = [];
const mkAgent = (preset, sink) => ({
	id: `session-${preset}-1`,
	session: { header: { id: `session-${preset}-1`, agentPreset: preset, createdAt: 1 } },
	followup: (m) => sink.push(['followup', m]),
	steer: (m) => sink.push(['steer', m]),
	inject: (m) => sink.push(['inject', m]),
});
const cleoAgent = mkAgent('cleopatra', receivedCleo);
const hotaruAgent = mkAgent('hotaru', receivedHotaru);
const lindaAgent = mkAgent('linda', receivedLinda);
const DEBUG_LOGS = [];
const ctxFor = (agents) => ({
	logger: { info: (m) => DEBUG_LOGS.push(m), warn: (m) => DEBUG_LOGS.push('WARN ' + m), debug() {} },
	effect: (fn) => fn(),
	agents: { list: () => agents, get: () => null },
	on: () => () => {},
});

// carrier stub: /mesh/receipt answers per mode; /mesh/receive captures the wire body
let carrierMode = 'standing';
const carrierCaptured = [];
let carrierReceiptCalls = 0;
const carrierServer = createServer((req, res) => {
	const chunks = [];
	req.on('data', (c) => chunks.push(c));
	req.on('end', () => {
		const raw = Buffer.concat(chunks).toString('utf8');
		const send = (code, obj) => {
			res.writeHead(code, { 'content-type': 'application/json' });
			res.end(JSON.stringify(obj));
		};
		if (req.url === '/mesh/receipt') {
			carrierReceiptCalls += 1;
			if (carrierMode === 'standing')
				return send(200, { protocol: 'receipt/1', target_agent: 'carrierpeer', answer: 'absent', standing: 'standing/1' });
			if (carrierMode === 'unknown-with-standing')
				return send(200, { protocol: 'receipt/1', target_agent: 'carrierpeer', answer: 'unknown', standing: 'standing/1' });
			return send(200, { protocol: 'receipt/1', target_agent: 'carrierpeer', answer: 'absent' });
		}
		if (req.url === '/mesh/receive') {
			carrierCaptured.push(JSON.parse(raw));
			return send(200, { status: 'ok', delivered: true, mode: 'inject', to: 'carrierpeer' });
		}
		return send(404, { status: 'not found' });
	});
});
await new Promise((r) => carrierServer.listen(0, '127.0.0.1', r));
const carrierBase = `http://127.0.0.1:${carrierServer.address().port}`;

// a peer whose receipt endpoint advertises standing/1 but whose receive always fails (B8)
let failReceiveCalls = 0;
const failServer = createServer((req, res) => {
	const chunks = [];
	req.on('data', (c) => chunks.push(c));
	req.on('end', () => {
		const send = (code, obj) => {
			res.writeHead(code, { 'content-type': 'application/json' });
			res.end(JSON.stringify(obj));
		};
		if (req.url === '/mesh/receipt')
			return send(200, { protocol: 'receipt/1', target_agent: 'vera', answer: 'absent', standing: 'standing/1' });
		failReceiveCalls += 1;
		return send(500, { error: 'boom' });
	});
});
await new Promise((r) => failServer.listen(0, '127.0.0.1', r));
const failBase = `http://127.0.0.1:${failServer.address().port}`;

writeFileSync(join(fleetRoot, 'cleopatra', 'identity.yaml'), (mkdirSync(join(fleetRoot, 'cleopatra'), { recursive: true }), identityFor('cleopatra', `${cleoBase}/mesh/receive`)));
writeFileSync(join(fleetRoot, 'hotaru', 'identity.yaml'), (mkdirSync(join(fleetRoot, 'hotaru'), { recursive: true }), identityFor('hotaru', `${cleoBase}/mesh/receive`)));
writeFileSync(join(fleetRoot, 'linda', 'identity.yaml'), (mkdirSync(join(fleetRoot, 'linda'), { recursive: true }), identityFor('linda', `${lindaBase}/mesh/receive`)));
writeFileSync(join(fleetRoot, 'carrierpeer', 'identity.yaml'), (mkdirSync(join(fleetRoot, 'carrierpeer'), { recursive: true }), identityFor('carrierpeer', `${carrierBase}/mesh/receive`)));
writeFileSync(join(fleetRoot, 'vera', 'identity.yaml'), (mkdirSync(join(fleetRoot, 'vera'), { recursive: true }), identityFor('vera', `${failBase}/mesh/receive`)));

const LINDA_BUDGET = join(root, 'linda-finding-budget.jsonl');
const CLEO_BUDGET = join(root, 'cleopatra-finding-budget.jsonl');
const lindaBudget = new FindingBudgetStore(LINDA_BUDGET);
const cleoBudget = new FindingBudgetStore(CLEO_BUDGET);

const baseSettings = (extra) =>
	normalizeConfig({ allowLoopback: true,
		fleetRoot,
		refusalLog: join(root, 'refusals.log'),
		deliveryLog: join(root, 'deliveries.log'),
		sessionRoot: join(root, 'sessions'),
		...extra,
	});

const cleoSettings = baseSettings({
	receiptsFile: join(root, 'cleopatra-receipts.jsonl'),
	receiptFailuresFile: join(root, 'cleopatra-receipt-failures.json'),
	findingBudgetFile: CLEO_BUDGET,
	agents: { cleopatra: { preset: 'cleopatra', maxInjectedPerTurn: 1000 }, hotaru: { preset: 'hotaru', maxInjectedPerTurn: 1000 } },
});
cleopatraHandler = createMeshHandler(ctxFor([cleoAgent, hotaruAgent]), cleoSettings);

const lindaSettings = baseSettings({
	receiptsFile: join(root, 'linda-receipts.jsonl'),
	receiptFailuresFile: join(root, 'linda-receipt-failures.json'),
	findingBudgetFile: LINDA_BUDGET,
	agents: { linda: { preset: 'linda', maxInjectedPerTurn: 1000 } },
});
lindaHandler = createMeshHandler(ctxFor([lindaAgent]), lindaSettings);

const senderSettings = (self, selfUrl, budgetFile) =>
	baseSettings({
		receiptsFile: join(root, `${self}-tools-receipts.jsonl`),
		findingBudgetFile: budgetFile,
		agents: { [self]: { preset: self, keyPath, url: selfUrl } },
	});
const lindaTools = Object.fromEntries(
	createToolDescriptors(senderSettings('linda', `${lindaBase}/mesh/receive`, LINDA_BUDGET)).map((d) => [d.name, d]),
);
const cleoTools = Object.fromEntries(
	createToolDescriptors(senderSettings('cleopatra', `${cleoBase}/mesh/receive`, CLEO_BUDGET)).map((d) => [d.name, d]),
);

console.log('=== B1 — third finding on (cleopatra, PATH) refused, nothing delivered ===');
receivedCleo.length = 0;
const b1s1 = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B1 finding #1 on x.py', about: ABOUT, finding: true });
eq('B1 send #1 → accepted (delivered)', b1s1.state, 'delivered');
eq('B1 count after #1 → 1', lindaBudget.count(PAIR, PATH), 1);
const b1s2 = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B1 finding #2 on x.py', about: ABOUT, finding: true });
eq('B1 send #2 → accepted (delivered)', b1s2.state, 'delivered');
eq('B1 count after #2 → 2', lindaBudget.count(PAIR, PATH), 2);
const b1s3 = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B1 finding #3 on x.py', about: ABOUT, finding: true });
const b1named = {
	error: b1s3.error,
	target_agent: b1s3.target_agent,
	path: b1s3.path,
	key: b1s3.key,
	count: b1s3.count,
	limit: b1s3.limit,
	nothing_sent: b1s3.nothing_sent,
	hint: b1s3.hint,
};
OBS('B1 refusal', b1named);
eq('B1 send #3 → refused finding_budget_exhausted', [b1s3.state, b1s3.status], ['error', 'finding_budget_exhausted']);
eq('B1 refusal is the named error, exact fields', b1named, {
	error: 'finding_budget_exhausted',
	target_agent: 'cleopatra',
	path: PATH,
	key: 'pair-path',
	count: 2,
	limit: 2,
	nothing_sent: true,
	hint: HINT,
});
eq('B1 nothing delivered: cleopatra received exactly 2 prompts', receivedCleo.length, 2);
eq('B1 count unchanged by the refused send → still 2', lindaBudget.count(PAIR, PATH), 2);
eq('B1 cleopatra seat recorded 2 inbound findings in the same unordered pair key', cleoBudget.count(PAIR, PATH), 2);

console.log('\n=== B2 — a different path is fresh ===');
const b2 = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B2 finding on y.py', about: OTHER_ABOUT, finding: true });
eq('B2 finding on y.py → accepted', b2.state, 'delivered');
eq('B2 fresh path count → 1', lindaBudget.count(PAIR, OTHER_PATH), 1);
eq('B2 x.py count unchanged → 2', lindaBudget.count(PAIR, PATH), 2);

console.log('\n=== B3 — a different peer (hotaru) on PATH is a fresh pair ===');
const b3 = await lindaTools.mesh_send.execute({ agent: 'hotaru', message: 'B3 finding on x.py to hotaru', about: ABOUT, finding: true });
eq('B3 finding on PATH to hotaru → accepted', b3.state, 'delivered');
eq('B3 fresh pair count → 1', lindaBudget.count(PAIR_H, PATH), 1);
eq('B3 cleopatra-pair x.py count unchanged → 2', lindaBudget.count(PAIR, PATH), 2);
eq('B3 hotaru received it', receivedHotaru.length, 1);

console.log('\n=== B4 — unordered half: the peer\'s direction is refused at her seat ===');
receivedLinda.length = 0;
eq('B4 cleopatra seat budget for (cleopatra, linda) x.py = 2 (inbound from B1)', cleoBudget.count(PAIR, PATH), 2);
const b4 = await cleoTools.mesh_send.execute({ agent: 'linda', message: 'B4 finding from cleopatra to linda on x.py', about: ABOUT, finding: true });
OBS('B4 refusal', { status: b4.status, target_agent: b4.target_agent, path: b4.path, key: b4.key, count: b4.count, limit: b4.limit, nothing_sent: b4.nothing_sent });
eq('B4 cleopatra→linda finding refused at her seat', [b4.state, b4.error, b4.key, b4.count, b4.count === 2], ['error', 'finding_budget_exhausted', 'pair-path', 2, true]);
eq('B4 nothing delivered to linda', receivedLinda.length, 0);

if (process.env.DEBUG_STANDING) console.log('DEBUG LOGS after B4:', JSON.stringify(DEBUG_LOGS.slice(-12), null, 1));
console.log('\n=== B5 — a finding with NO about: twice, then the third → key "pair" ===');
const b5a = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B5 no-about finding #1', finding: true });
if (process.env.DEBUG_STANDING) console.log('B5a:', JSON.stringify(b5a));
eq('B5 #1 accepted', b5a.state, 'delivered');
eq('B5 pair-key count → 1', lindaBudget.count(PAIR, null), 1);
const b5b = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B5 no-about finding #2', finding: true });
eq('B5 #2 accepted', b5b.state, 'delivered');
eq('B5 pair-key count → 2', lindaBudget.count(PAIR, null), 2);
const b5c = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B5 no-about finding #3', finding: true });
OBS('B5 refusal', { error: b5c.error, target_agent: b5c.target_agent, path: b5c.path, key: b5c.key, count: b5c.count, limit: b5c.limit, nothing_sent: b5c.nothing_sent });
eq('B5 #3 refused: path null, key "pair", count 2', [b5c.error, b5c.path, b5c.key, b5c.count, b5c.limit, b5c.nothing_sent], ['finding_budget_exhausted', null, 'pair', 2, 2, true]);
eq('B5 pair-key count stays 2', lindaBudget.count(PAIR, null), 2);

console.log('\n=== B6 — finding_budget_reset="WO-20261219-1" on the path\'s about → accepted, reset recorded, next accepted ===');
const b6 = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B6 post-reset finding on x.py', about: ABOUT, finding: true, finding_budget_reset: 'WO-20261219-1' });
eq('B6 reset send → accepted', b6.state, 'delivered');
const resetRows = lindaBudget.resets(PAIR, PATH);
const resetRow = resetRows[resetRows.length - 1];
OBS('B6 reset record', resetRow);
eq('B6 reset recorded {pair, path, at, wo_id}', [resetRow?.pair, resetRow?.path, resetRow?.wo_id, typeof resetRow?.at], [PAIR, PATH, 'WO-20261219-1', 'string']);
eq('B6 count after the reset send → 1', lindaBudget.count(PAIR, PATH), 1);
const b6next = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B6 next finding on x.py', about: ABOUT, finding: true });
eq('B6 the next finding is accepted', b6next.state, 'delivered');
eq('B6 count after next finding → 2', lindaBudget.count(PAIR, PATH), 2);

console.log('\n=== B7 — a non-finding message after 2 findings is accepted and never counted ===');
const b7a = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B7 a plain message (no finding)', action: 'info', reply: 'no' });
eq('B7 reply=no / info message accepted', b7a.state, 'delivered');
eq('B7 count unchanged → 2', lindaBudget.count(PAIR, PATH), 2);
const b7b = await lindaTools.mesh_send.execute({ agent: 'cleopatra', message: 'B7 a reply=yes message that is not a finding', action: 'info', reply: 'yes' });
eq('B7 reply=yes message accepted (not a finding)', b7b.state, 'delivered');
eq('B7 count unchanged after reply=yes → 2', lindaBudget.count(PAIR, PATH), 2);
eq('B7 pair-key count still 2', lindaBudget.count(PAIR, null), 2);

console.log('\n=== B8 — a finding whose send fails at the transport is never counted ===');
const beforeV = lindaBudget.count(PAIR_V, Z_PATH);
const b8 = await lindaTools.mesh_send.execute({ agent: 'vera', message: 'B8 finding that cannot be delivered', about: Z_ABOUT, finding: true });
OBS('B8 failed send', { state: b8.state, status: b8.status, detail: b8.detail });
eq('B8 send failed at the transport (not delivered)', [b8.state, b8.state !== 'delivered'], ['error', true]);
eq('B8 transport really failed (3 attempts to /mesh/receive)', failReceiveCalls >= 3, true);
eq('B8 count for the failed send stays 0', lindaBudget.count(PAIR_V, Z_PATH), beforeV);

console.log('\n=== H1 — mesh_health carries standing: "standing/1" ===');
const health = await (await fetch(`${cleoBase}/mesh/health`)).json();
const healthL = await (await fetch(`${lindaBase}/mesh/health`)).json();
OBS('H1 health.standing', { cleopatra: health.standing, linda: healthL.standing });
eq('H1 /mesh/health carries standing → "standing/1"', health.standing, 'standing/1');
eq('H1 the other seat too', healthL.standing, 'standing/1');

console.log('\n=== H2 / H2b — the §A6 carrier (pre-send latest answer) ===');
// H2: latest answer carries standing → tokens travel
carrierMode = 'standing';
const h2 = await lindaTools.mesh_send.execute({ agent: 'carrierpeer', message: 'H2 carrier: tokens travel', about: ABOUT, claim: CID, finding: true });
eq('H2 send accepted', h2.state, 'delivered');
const h2env = parseEnvelope(carrierCaptured[carrierCaptured.length - 1].text);
OBS('H2 envelope header', carrierCaptured[carrierCaptured.length - 1].text.slice(0, 230));
eq('H2 standing answer → envelope carries about/claim/finding', [h2env.about, h2env.claim, h2env.finding], [ABOUT, CID, '1']);
eq('H2 carrier answer had standing (carrierReceiptCalls=1)', carrierReceiptCalls >= 1, true);
eq('H2 the finding was counted (accepted) → 1', lindaBudget.count(PAIR_C, PATH), 1);

// H2b (a): latest answer WITHOUT standing → the three tokens are omitted (message still sent)
carrierMode = 'nostanding';
const h2b = await lindaTools.mesh_send.execute({ agent: 'carrierpeer', message: 'H2b carrier: no standing → tokens omitted', about: ABOUT, claim: CID, finding: true });
eq('H2b send still accepted', h2b.state, 'delivered');
const h2benv = parseEnvelope(carrierCaptured[carrierCaptured.length - 1].text);
OBS('H2b envelope header (no standing)', carrierCaptured[carrierCaptured.length - 1].text.slice(0, 230));
eq('H2b no standing → about/claim/finding omitted from the envelope', [h2benv.about, h2benv.claim, h2benv.finding], [null, null, null]);
eq('H2b the omitted finding was NOT counted (count still 1)', lindaBudget.count(PAIR_C, PATH), 1);

// H2b (b): answer unknown (even with a standing field) → omit
carrierMode = 'unknown-with-standing';
const h2c = await lindaTools.mesh_send.execute({ agent: 'carrierpeer', message: 'H2b carrier: answer unknown → tokens omitted', about: ABOUT, claim: CID, finding: true });
eq('H2b-unknown send still accepted', h2c.state, 'delivered');
const h2cenv = parseEnvelope(carrierCaptured[carrierCaptured.length - 1].text);
eq('H2b answer unknown → about/claim/finding omitted', [h2cenv.about, h2cenv.claim, h2cenv.finding], [null, null, null]);
eq('H2b-unknown NOT counted (count still 1)', lindaBudget.count(PAIR_C, PATH), 1);

console.log('\n=== final ledger summary ===');
OBS('ledger linda', lindaBudget.rows());
OBS('ledger cleopatra', cleoBudget.rows());

for (const s of [cleoServer, lindaServer, carrierServer, failServer]) s.close();
setTimeout(() => {
	console.log(`\n${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}, 50);
