// standing/1 — unit suite for the envelope reference tokens and the finding budget.
//
//   node test/standing.test.mjs
//
// Vectors: fleet/artifacts/mesh-standing-20261218/VECTORS.md (rev3 copy in the wave folder).
// V1–V5 are the parsing vectors (header tokens inside a valid [mesh]… envelope). The budget
// and carrier checks exercise lib/standing.mjs directly, driving lib/receipt-client.mjs's
// classifyReceiptAnswer for the §A6 carrier value.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	parseEnvelope,
	buildEnvelope,
	envelopeProblems,
	aboutParts,
	isValidAbout,
	isValidClaim,
	isValidFinding,
} from '../lib/envelope.mjs';
import {
	STANDING_PROTOCOL,
	FINDING_LIMIT,
	canonicalPair,
	findingKeyKind,
	findingRefusal,
	hasStandingAnswer,
	FindingBudgetStore,
	gateFindingSend,
} from '../lib/standing.mjs';
import { classifyReceiptAnswer } from '../lib/receipt-client.mjs';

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
const group = (title) => console.log(`\n${title}`);

// ── the vector constants (VECTORS.md, verbatim) ──────────────────────────────────────────────
const PATH = 'fleet/shared/scripts/x.py';
const SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ABOUT = `${PATH}@${SHA}`;
const CID = 'C-0123456789abcdef';
const OTHER_PATH = 'fleet/shared/scripts/y.py';
const OTHER_ABOUT = `${OTHER_PATH}@${SHA}`;

/** a valid envelope header with `extra` tokens appended after ref, then a body. */
const envWith = (extra = '') => `[mesh][v:1][from:linda][to:cleopatra][id:m-1][action:do][reply:no][ref:r-0]${extra} hello body`;

console.log('=== V1–V5: parsing vectors (VECTORS.md) ===');

group('V1 — [about:<path>@<sha256>]');
eq('V1 parses: about == ABOUT', parseEnvelope(envWith(`[about:${ABOUT}]`)).about, ABOUT);
eq('V1 path/sha split', aboutParts(ABOUT), { path: PATH, sha: SHA });
eq('V1b [about:<path>] no @ → reject', parseEnvelope(envWith('[about:fleet/shared/scripts/x.py]')), null);
eq('V1c short sha → reject', parseEnvelope(envWith('[about:fleet/shared/scripts/x.py@deadbeef]')), null);
eq('V1d sha only no path → reject', parseEnvelope(envWith(`[about:${SHA}]`)), null);
eq('V1e absolute path → reject', parseEnvelope(envWith(`[about:/etc/passwd@${SHA}]`)), null);
eq('V1f uppercase hex → reject', parseEnvelope(envWith(`[about:fleet/shared/scripts/x.py@${SHA.toUpperCase()}]`)), null);
ok('about grammar: lowercase hex only (isValidAbout)', !isValidAbout(`fleet/x.py@${SHA.toUpperCase()}`));

group('V2 — [claim:C-<16 lowercase hex>]');
eq('V2 parses: claim == CID', parseEnvelope(envWith(`[claim:${CID}]`)).claim, CID);
eq('V2b [claim:C-xyz] → reject', parseEnvelope(envWith('[claim:C-xyz]')), null);
ok('claim grammar (isValidClaim)', isValidClaim(CID) && !isValidClaim('C-0123456789ABCDEF') && !isValidClaim('c-0123456789abcdef'));

group('V3 — [finding:1]');
eq('V3 parses: finding == "1"', parseEnvelope(envWith('[finding:1]')).finding, '1');
for (const bad of ['0', 'yes', '']) {
	eq(`V3b [finding:${bad}] → reject`, parseEnvelope(envWith(`[finding:${bad}]`)), null);
}
ok('finding grammar: literal 1 only (isValidFinding)', isValidFinding('1') && !isValidFinding('0') && !isValidFinding(true));

group('V4 — unknown token → reject (strictness unchanged)');
eq('[unknown:x] → reject', parseEnvelope(envWith('[unknown:x]')), null);
eq('unknown token between known ones → reject', parseEnvelope('[mesh][v:1][from:a][to:b][id:c][action:info][reply:no][foo:bar][ref:r] x'), null);
eq('known token out of canonical order → reject', parseEnvelope(envWith(`[claim:${CID}][about:${ABOUT}]`)), null);
eq('duplicate token → reject', parseEnvelope(envWith(`[about:${ABOUT}][about:${ABOUT}]`)), null);
eq('token before ref → reject', parseEnvelope(envWith(`[about:${ABOUT}][ref:r-2]`)), null);

group('V5 — nothing added parses exactly as today; the three fields are null');
const plain = parseEnvelope('[mesh][v:1][from:linda][to:cleopatra][id:m-1][action:do][reply:no][ref:r-0] hello body');
ok('V5 envelope parses', plain !== null);
eq('V5 about/claim/finding/thread are null', [plain.about, plain.claim, plain.finding, plain.thread], [null, null, null, null]);
eq('V5 body untouched', plain.body, 'hello body');

group('combined + build/parse round trip');
const all = parseEnvelope(envWith(`[about:${ABOUT}][claim:${CID}][finding:1]`));
eq('all three round-trip', [all.about, all.claim, all.finding], [ABOUT, CID, '1']);
eq('buildEnvelope emits canonical order after ref', buildEnvelope({ from: 'linda', to: 'cleopatra', id: 'm-1', action: 'do', reply: 'no', ref: 'r-0', about: ABOUT, claim: CID, finding: '1', body: 'hi' }),
	`[mesh][v:1][from:linda][to:cleopatra][id:m-1][action:do][reply:no][ref:r-0][about:${ABOUT}][claim:${CID}][finding:1] hi`);
eq('build → parse round-trips all three', (() => { const p = parseEnvelope(buildEnvelope({ from: 'linda', to: 'cleopatra', id: 'm-1', action: 'do', reply: 'no', ref: 'r-0', about: ABOUT, claim: CID, finding: '1', body: 'hi' })); return [p.about, p.claim, p.finding]; })(), [ABOUT, CID, '1']);
eq('thread is flex anywhere after id (before action)', parseEnvelope('[mesh][v:1][from:a][to:b][id:c][thread:t-1][action:do][reply:no] x').thread, 't-1');
eq('thread after ref+about accepted', parseEnvelope(envWith(`[about:${ABOUT}][thread:t-1]`)).thread, 't-1');
eq('about with @ in path splits at last @', aboutParts(`fleet/a@b.py@${SHA}`), { path: 'fleet/a@b.py', sha: SHA });
ok('about scheme rejected', !isValidAbout(`https://example.com/x.py@${SHA}`));
ok('about whitespace path rejected', !isValidAbout(`fleet/a b.py@${SHA}`));
eq('envelopeProblems flags a hand-built bad about', envelopeProblems({ ...parseEnvelope(envWith(`[about:${ABOUT}]`)), about: 'nope' }), ['about']);

console.log('\n=== budget store + refusal ===');
const dir = mkdtempSync(join(tmpdir(), 'dfm-standing-'));
const file = join(dir, 'finding-budget.jsonl');
const budget = new FindingBudgetStore(file);

eq('empty ledger count 0', budget.count('cleopatra|lily', PATH), 0);
ok('missing file is an empty ledger', budget.rows().length === 0);
eq('pair canonical: unordered', canonicalPair('lily', 'cleopatra'), canonicalPair('cleopatra', 'lily'));
eq('pair canonical value', canonicalPair('lily', 'cleopatra'), 'cleopatra|lily');
eq('key kind: path → pair-path, none → pair', [findingKeyKind(PATH), findingKeyKind(null)], ['pair-path', 'pair']);

budget.recordFinding({ pair: canonicalPair('linda', 'cleopatra'), path: PATH, message_id: 'm-1', direction: 'out' });
budget.recordFinding({ pair: canonicalPair('cleopatra', 'linda'), path: PATH, message_id: 'm-2', direction: 'out' });
eq('two findings recorded (pair canonicalised either way) → count 2', budget.count('cleopatra|linda', PATH), 2);
eq('a different path is fresh', budget.count('cleopatra|linda', OTHER_PATH), 0);
eq('the pair-only key is fresh', budget.count('cleopatra|linda', null), 0);
eq('a different pair is fresh', budget.count('hotaru|linda', PATH), 0);

const refusal = findingRefusal({ targetAgent: 'cleopatra', path: PATH, count: 2, limit: FINDING_LIMIT });
eq('refusal shape (named error, pair-path)', Object.keys(refusal), ['error', 'target_agent', 'path', 'key', 'count', 'limit', 'nothing_sent', 'hint']);
eq('refusal values', [refusal.error, refusal.target_agent, refusal.path, refusal.key, refusal.count, refusal.limit, refusal.nothing_sent], ['finding_budget_exhausted', 'cleopatra', PATH, 'pair-path', 2, 2, true]);
ok('hint names finding_budget_reset=<WO id>', refusal.hint.includes('finding_budget_reset=<WO id>'));
eq('pair-key refusal: path null, key pair', (() => { const r = findingRefusal({ targetAgent: 'cleopatra', path: null, count: 2 }); return [r.path, r.key]; })(), [null, 'pair']);

const pairKey = canonicalPair('linda', 'cleopatra');
let gate = gateFindingSend({ budget, targetAgent: 'cleopatra', pair: pairKey, path: PATH, finding: true });
eq('gate: at count 2 a finding is refused', [gate.allowed, gate.error, gate.refusal.key, gate.refusal.count, gate.refusal.nothing_sent], [false, 'finding_budget_exhausted', 'pair-path', 2, true]);
gate = gateFindingSend({ budget, targetAgent: 'cleopatra', pair: pairKey, path: PATH, finding: false });
eq('gate: a non-finding is never blocked at count 2', gate.allowed, true);
gate = gateFindingSend({ budget, targetAgent: 'cleopatra', pair: pairKey, path: OTHER_PATH, finding: true });
eq('gate: a fresh path is allowed at count 1... (allowed)', gate.allowed, true);

// reset: record {pair, path, at, wo_id}, zero the key, the send proceeds
gate = gateFindingSend({ budget, targetAgent: 'cleopatra', pair: pairKey, path: PATH, finding: true, resetWoId: 'WO-20261219-1', now: 1790000000000 });
eq('gate: reset lets the finding proceed', [gate.allowed, gate.count, gate.reset.wo_id, gate.reset.path], [true, 0, 'WO-20261219-1', PATH]);
const resetRows = budget.resets(pairKey, PATH);
eq('reset row recorded: pair, path, wo_id, at', [resetRows.length, resetRows[0].pair, resetRows[0].path, resetRows[0].wo_id, resetRows[0].at], [1, pairKey, PATH, 'WO-20261219-1', new Date(1790000000000).toISOString()]);
eq('reset row has the §A4.3 shape {pair, path, at, wo_id} (+type)', Object.keys(resetRows[0]), ['type', 'pair', 'path', 'at', 'wo_id']);
eq('count after reset is 0', budget.count(pairKey, PATH), 0);
budget.recordFinding({ pair: pairKey, path: PATH, message_id: 'm-3', direction: 'out' });
eq('the next finding is accepted → count 1', budget.count(pairKey, PATH), 1);
eq('pair-key gate: no about → path null, key pair (at count 2)', (() => { budget.recordFinding({ pair: pairKey, path: null, message_id: 'n-1', direction: 'out' }); budget.recordFinding({ pair: pairKey, path: null, message_id: 'n-2', direction: 'out' }); const g = gateFindingSend({ budget, targetAgent: 'cleopatra', pair: pairKey, path: null, finding: true }); return [g.allowed, g.refusal.path, g.refusal.key]; })(), [false, null, 'pair']);
eq('gate: invalid reset id refused, nothing recorded', (() => { const g = gateFindingSend({ budget, targetAgent: 'cleopatra', pair: pairKey, path: OTHER_PATH, finding: true, resetWoId: 'not-a-wo' }); return [g.allowed, g.error]; })(), [false, 'invalid_finding_budget_reset']);
eq('invalid reset left no reset record', budget.resets(pairKey, OTHER_PATH).length, 0);
ok('store file is JSONL append-only', readFileSync(file, 'utf8').trim().split('\n').length >= 5);

console.log('\n=== §A6 carrier (classifyReceiptAnswer keeps the field) ===');
eq('carrier: latest answer with standing → standing/1', hasStandingAnswer(classifyReceiptAnswer({ protocol: 'receipt/1', target_agent: 'cleopatra', answer: 'absent', standing: 'standing/1' })), true);
eq('carrier: state answer with standing → standing/1', hasStandingAnswer(classifyReceiptAnswer({ protocol: 'receipt/1', target_agent: 'cleopatra', answer: 'state', message_id: 'm', state: 'turn_completed', standing: 'standing/1' })), true);
eq('carrier: answer WITHOUT standing → absent', hasStandingAnswer(classifyReceiptAnswer({ protocol: 'receipt/1', target_agent: 'cleopatra', answer: 'absent' })), false);
eq('carrier: standing unknown → absent', hasStandingAnswer({ protocol: 'receipt/1', answer: 'absent', standing: 'unknown' }), false);
eq('carrier: answer unknown even with standing → absent', hasStandingAnswer({ protocol: 'receipt/1', answer: 'unknown', standing: 'standing/1' }), false);
eq('carrier: non-object → absent', hasStandingAnswer(null), false);
eq('standing protocol constant', STANDING_PROTOCOL, 'standing/1');

rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
