/**
 * receipts.test.mjs — receipt/1 on the DSH substrate: the pure core.
 *
 * Contract: SPEC.md rev6 Part A; binding docs/RECEIPT-1-DESIGN.md @ 74b4476 (Linda's rulings
 * RULINGS-dsh-design-20261218.md @ 47ad64ac, 2026-12-18).
 *
 * Covers: the record/fold (A2, A3), predecessor (A4), the three-valued answer + the field table
 * (A5, A6.4), the write-failure counter and the confirmation split (A5.1/A5.2), validation (A6.1),
 * the block predicate (A8), predecessor view (A7), URL derivation + signing input (A6.1/A6.2).
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import {
	RECEIPT_PROTOCOL, BLOCK_DEFAULT_MAX_AGE_S, isoAt, parseAt, parseReceiptLines, loadReceiptRows, resolveMaxAgeS,
	ReceiptStore, sessionsOf, validateReceiptQuery, answerReceipt, senderOfMessage, entitlementFor,
	isGenuineTerminator, blockDecision, predecessorView, blockRefusal,
} from '../lib/receipts.mjs';
import {
	receiptUrlFrom, signReceiptQuery, verifyReceiptQuery, receiptQueryBody, classifyReceiptAnswer,
	queryPredecessor, preSendCheck,
} from '../lib/receipt-client.mjs';
import { envelopeIdFromText, textOfContent, decodeSessionLog, scanPendingInboxIds } from '../lib/inbox-scan.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
	if (cond) { pass += 1; console.log(`  ok   ${name}`); }
	else { fail += 1; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

const T0 = Date.parse('2026-12-18T04:00:00.000+08:00');
const T = (seconds) => T0 + seconds * 1000;
const at = (ms) => isoAt(new Date(ms));
const mrow = (over = {}) => ({ message_id: 'm1', target_agent: 'lily', session: null, state: 'delivered', at: at(T0), sender: 'zero', ref: 'r0', reply: 'yes', kind: 'message', ...over });
const msgQ = (id = 'm1', asker = 'zero') => ({ kind: 'message', messageId: id, targetAgent: 'lily', asker });
const latestQ = (asker = 'zero') => ({ kind: 'latest', targetAgent: 'lily', asker });
const answer = (rows, query, extra = {}) => answerReceipt({ rows, failures: { count: 0, lastAt: null }, query, nowMs: T(100), ...extra }).body;
const tmp = mkdtempSync(join(tmpdir(), 'dsh-receipts-'));

// ── 1. `at` has an offset and milliseconds; it round-trips ─────────────────────────────────────
{
	const s = isoAt(new Date(T0));
	check('isoAt: offset + milliseconds form', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/.test(s), s);
	check('isoAt: round-trips through parseAt to the same instant', parseAt(s) === T0, `${s} → ${parseAt(s)}`);
	check('isoAt: a different offset still parses', parseAt('2026-12-15T04:00:00.123+08:00') === Date.parse('2026-12-15T04:00:00.123+08:00'));
}

// ── 2. append order beats `at` (§A2) ───────────────────────────────────────────────────────────
{
	// turn_started is APPENDED after delivered; give it an EARLIER `at` on purpose.
	const rows = [
		mrow({ state: 'delivered', at: at(T(5)), session: null }),
		mrow({ state: 'turn_started', at: at(T(1)), session: 'sess-1', reply: 'yes' }),
	];
	const b = answer(rows, msgQ());
	check('fold reads the LAST row in append order, not the latest `at`', b.answer === 'state' && b.state === 'turn_started', JSON.stringify(b));
	check('state answer carries the field table', ['message_id', 'state', 'session', 'sessions', 'ambiguous', 'at', 'age_s', 'reply'].every((k) => k in b));
	check('required-on-every-200 fields present', ['answer', 'target_agent', 'receipt_write_failures', 'protocol'].every((k) => k in b));
	check('protocol is receipt/1', b.protocol === RECEIPT_PROTOCOL && b.protocol === 'receipt/1');
	check('at is the last row\'s at (the transition time)', b.at === rows[1].at);
	check('age_s is from the DELIVERED row, not the transition (100 − 5 = 95)', b.age_s === 95, String(b.age_s));
	check('reply is echoed', b.reply === 'yes');
	check('session = the last row\'s session', b.session === 'sess-1');
}

// ── 3. delivered: session null, sessions [], ambiguous false ─────────────────────────────────────
{
	const b = answer([mrow({ state: 'delivered', session: null, reply: 'no' })], msgQ());
	check('delivered → session null, sessions [], ambiguous false', b.state === 'delivered' && b.session === null && Array.isArray(b.sessions) && b.sessions.length === 0 && b.ambiguous === false, JSON.stringify(b));
	check('delivered echoes reply=no', b.reply === 'no');
}

// ── 4. sessions: distinct non-null, first-appearance order; ambiguous at >= 2 (V11) ────────────
{
	const rows = [
		mrow({ state: 'delivered', session: null }),
		mrow({ state: 'turn_started', session: 'sess-A', at: at(T(2)) }),
		mrow({ state: 'turn_aborted', session: 'sess-A', at: at(T(3)) }),
		mrow({ state: 'turn_started', session: 'sess-B', at: at(T(4)) }),
		mrow({ state: 'turn_completed', session: 'sess-B', at: at(T(5)) }),
	];
	const b = answer(rows, msgQ());
	check('sessions lists each distinct non-null session once, first-appearance order', JSON.stringify(b.sessions) === JSON.stringify(['sess-A', 'sess-B']), JSON.stringify(b.sessions));
	check('two sessions → ambiguous true', b.ambiguous === true);
	check('singular session is the LAST row\'s (sess-B)', b.session === 'sess-B');
	check('state is the last row\'s state (turn_completed)', b.state === 'turn_completed');
	check('at is the last row\'s at', b.at === rows[4].at);
}

// ── 5. absent: echoed id for message query; null for latest; state fields omitted ─────────────
{
	const b = answer([], msgQ('nope-123'));
	check('message query with no row → absent, echoes message_id', b.answer === 'absent' && b.message_id === 'nope-123', JSON.stringify(b));
	check('absent omits state/session/sessions/ambiguous/at/age_s/reply', ['state', 'session', 'sessions', 'ambiguous', 'at', 'age_s', 'reply'].every((k) => !(k in b)));
	check('absent still carries the required-on-every-200 fields', ['answer', 'target_agent', 'receipt_write_failures', 'protocol'].every((k) => k in b));

	const b2 = answer([], latestQ());
	check('latest with no delivered row → absent, message_id null', b2.answer === 'absent' && b2.message_id === null, JSON.stringify(b2));
}

// ── 5b. absent is NOT returned while write failures are unconfirmed (A5.1 / A9 — cold-review CRITICAL) ──
{
	const fail = { count: 1, lastAt: T(30) };
	const b = answerReceipt({ rows: [], failures: fail, query: msgQ('never-seen'), nowMs: T(100) }).body;
	check('a no-row message query with receipt_write_failures > 0 → unknown, never absent', b.answer === 'unknown' && b.message_id === 'never-seen' && b.receipt_write_failures === 1, JSON.stringify(b));
	check('that unknown omits the state fields', ['state', 'session', 'sessions', 'ambiguous', 'at', 'age_s', 'reply'].every((k) => !(k in b)));
	const b2 = answerReceipt({ rows: [], failures: fail, query: latestQ(), nowMs: T(100) }).body;
	check('latest with failures and no selectable row → unknown, message_id null', b2.answer === 'unknown' && b2.message_id === null && b2.receipt_write_failures === 1, JSON.stringify(b2));
	const b3 = answerReceipt({ rows: [], failures: { count: 1, lastAt: null }, query: msgQ('x'), nowMs: T(100) }).body;
	check('failures with no usable last_failure_at → unknown (cannot confirm)', b3.answer === 'unknown', JSON.stringify(b3));
	const clean = answerReceipt({ rows: [], failures: { count: 0, lastAt: null }, query: msgQ('never-seen'), nowMs: T(100) }).body;
	check('feature ON + ZERO failures + no row → absent (the only case absent is allowed)', clean.answer === 'absent', JSON.stringify(clean));
}

// ── 5c. message_id is per sender: two senders may reuse an id (A6.5 "arbitrary id") ───────────────
{
	const rows = [
		mrow({ message_id: '1', sender: 'zero', state: 'delivered', at: at(T(0)), reply: 'yes' }),
		mrow({ message_id: '1', sender: 'ada', state: 'delivered', at: at(T(10)), reply: 'no' }),
		mrow({ message_id: '1', sender: 'zero', state: 'turn_completed', session: 's-zero', at: at(T(20)), reply: 'yes' }),
	];
	const z = answerReceipt({ rows, failures: { count: 0, lastAt: null }, query: msgQ('1', 'zero'), nowMs: T(100) }).body;
	const a = answerReceipt({ rows, failures: { count: 0, lastAt: null }, query: msgQ('1', 'ada'), nowMs: T(100) }).body;
	check('a reused message_id folds only the ASKER\'s own rows (zero)', z.answer === 'state' && z.state === 'turn_completed' && JSON.stringify(z.sessions) === JSON.stringify(['s-zero']) && z.reply === 'yes', JSON.stringify(z));
	check('a reused message_id folds only the ASKER\'s own rows (ada)', a.answer === 'state' && a.state === 'delivered' && a.session === null && a.reply === 'no', JSON.stringify(a));
	check('entitlementFor: the sender is ok', entitlementFor(rows, '1', 'zero') === 'ok' && entitlementFor(rows, '1', 'ada') === 'ok');
	check('entitlementFor: a third peer is forbidden; an unknown id is none', entitlementFor(rows, '1', 'carol') === 'forbidden' && entitlementFor(rows, 'nope', 'carol') === 'none');
	check('senderOfMessage returns a sender for the id', senderOfMessage(rows, '1') === 'zero');
}

// ── 6. latest: the most recent DELIVERED row in append order; DSNs excluded (A4, V10, V22) ────
{
	// m1 was delivered first and changed LAST; m2 was delivered later. latest must be m2.
	const rows = [
		mrow({ message_id: 'm1', state: 'delivered', at: at(T(0)) }),
		mrow({ message_id: 'm2', state: 'delivered', at: at(T(10)) }),
		mrow({ message_id: 'm1', state: 'turn_completed', at: at(T(20)), session: 'sA', reply: 'yes' }),
		mrow({ message_id: 'm2', state: 'turn_started', at: at(T(21)), session: 'sB' }),
	];
	const b = answer(rows, latestQ());
	check('latest selects by the latest DELIVERED row in append order, not the last state change', b.message_id === 'm2', JSON.stringify(b));
	check('latest returns that message\'s latest state', b.state === 'turn_started' && b.session === 'sB');
	check('latest age_s is from m2\'s delivered row', b.age_s === 90, String(b.age_s));

	// a later DSN delivered row must not displace m2
	const rows2 = [...rows, { message_id: 'dsn-1', target_agent: 'lily', session: null, state: 'delivered', at: at(T(30)), sender: 'zero', ref: 'm2', reply: 'no', kind: 'dsn' }];
	const b2 = answer(rows2, latestQ());
	check('a DSN delivered row is excluded from latest', b2.message_id === 'm2', JSON.stringify(b2));

	// a DSN from another sender (query with asker zero) — excluded regardless
	const b3 = answer(rows2, latestQ('ada'));
	check('latest is filtered by sender == asker', b3.answer === 'absent' && b3.message_id === null, JSON.stringify(b3));
}

// ── 7. entitlement: senderOfMessage → route's 403 decision; unknown message → null ─────────────
{
	const rows = [mrow({ message_id: 'm1', sender: 'zero' })];
	check('senderOfMessage returns the sender', senderOfMessage(rows, 'm1') === 'zero');
	check('senderOfMessage is null for an unknown message (→ absent, not 403)', senderOfMessage(rows, 'mX') === null);
}

// ── 8. corrupt / torn / unreadable → unknown (V19) ─────────────────────────────────────────────
{
	const p = parseReceiptLines(`${JSON.stringify(mrow())}\n{"message_id":"m1","state":"turn_` + '\n');
	check('a torn line sets corrupt', p.corrupt === true);
	const b = answer(p.rows, msgQ(), { corrupt: true });
	check('corrupt store → answer unknown, echoes message_id', b.answer === 'unknown' && b.message_id === 'm1', JSON.stringify(b));
	check('unknown omits the state fields', ['state', 'session', 'sessions', 'ambiguous', 'at', 'age_s', 'reply'].every((k) => !(k in b)));
	const b2 = answer([], latestQ(), { corrupt: true });
	check('unknown on a latest query → message_id null', b2.answer === 'unknown' && b2.message_id === null);
	const b3 = answer([], msgQ(), { unreadable: true });
	check('unreadable store → unknown', b3.answer === 'unknown');

	// a directory as the store path = unreadable (not ENOENT)
	const badDir = join(tmp, 'as-a-dir');
	mkdirSync(badDir);
	const loaded = loadReceiptRows(badDir);
	check('an unreadable store is flagged unreadable (not absent)', loaded.unreadable === true);
	check('a missing store is an empty store (ENOENT → absent is truthful)', loadReceiptRows(join(tmp, 'nope.jsonl')).unreadable === false && loadReceiptRows(join(tmp, 'nope.jsonl')).rows.length === 0);
}

// ── 9. write-failure counter: max(durable, in-memory), last_failure_at later; confirmation split ─
{
	const dir = join(tmp, 'counter');
	const file = join(dir, 'receipts.jsonl');
	const ff = join(dir, 'receipts-failures.json');
	const store = new ReceiptStore({ file, failuresFile: ff, now: () => T(50) });
	check('store starts at zero failures', store.failures().count === 0 && store.failures().lastAt === null);
	check('append succeeds', store.append(mrow({ state: 'delivered', at: at(T(0)) })) === true);
	store.noteFailure(T(30)); // a failure at T+30
	check('noteFailure increments and records lastAt', store.failures().count === 1 && store.failures().lastAt === T(30), JSON.stringify(store.failures()));
	check('durable marker written beside the store', existsSync(ff) && JSON.parse(readFileSync(ff, 'utf8')).count === 1);

	// after a failure at T+30: a row whose `at` is T+40 (later) is confirmed; the T+0 one is not.
	const rows = [
		mrow({ message_id: 'old', state: 'delivered', at: at(T(0)) }),
		mrow({ message_id: 'new', state: 'delivered', at: at(T(40)) }),
	];
	const fail = store.failures();
	const bOld = answerReceipt({ rows, failures: fail, query: msgQ('old'), nowMs: T(100) }).body;
	check('a message whose latest row is BEFORE last_failure_at → unknown (not confirmed)', bOld.answer === 'unknown', JSON.stringify(bOld));
	const bNew = answerReceipt({ rows, failures: fail, query: msgQ('new'), nowMs: T(100) }).body;
	check('a message whose latest row is AFTER last_failure_at → confirmed state', bNew.answer === 'state' && bNew.state === 'delivered', JSON.stringify(bNew));

	// THE SPLIT (A5.1): latest query confirms on the selected message's DELIVERED row, not its latest row.
	const rowsSplit = [
		mrow({ message_id: 'mm', state: 'delivered', at: at(T(10)) }),
		mrow({ message_id: 'mm', state: 'turn_completed', session: 's1', at: at(T(60)) }),
	];
	const f2 = { count: 1, lastAt: T(30) };
	const qMsg = answerReceipt({ rows: rowsSplit, failures: f2, query: msgQ('mm'), nowMs: T(100) }).body;
	const qLatest = answerReceipt({ rows: rowsSplit, failures: f2, query: latestQ(), nowMs: T(100) }).body;
	check('message query: latest row at T+60 > failure T+30 → confirmed (state)', qMsg.answer === 'state' && qMsg.state === 'turn_completed', JSON.stringify(qMsg));
	check('latest query: delivered row at T+10 < failure T+30 → unknown (not confirmed) despite a later transition', qLatest.answer === 'unknown', JSON.stringify(qLatest));
	check('latest-query unknown → message_id null', qLatest.message_id === null);

	// a row written AFTER the last failure is confirmed and reads normally
	const rows3 = [mrow({ message_id: 'z', state: 'delivered', at: at(T(70)) })];
	const bz = answerReceipt({ rows: rows3, failures: { count: 5, lastAt: T(30) }, query: msgQ('z'), nowMs: T(100) }).body;
	check('a row after last_failure_at is confirmed and reads normally (even with failures > 0)', bz.answer === 'state' && bz.receipt_write_failures === 5, JSON.stringify(bz));

	// durable max: if the durable marker says more than memory, max wins.
	const dir2 = join(tmp, 'counter2'); mkdirSync(dir2, { recursive: true });
	writeFileSync(join(dir2, 'receipts-failures.json'), JSON.stringify({ count: 7, last_at: at(T(20)) }));
	const st2 = new ReceiptStore({ file: join(dir2, 'receipts.jsonl'), failuresFile: join(dir2, 'receipts-failures.json'), now: () => T(25) });
	check('durable count is read at start', st2.failures().count === 7 && st2.failures().lastAt === T(20));
	st2.noteFailure(T(25)); // memory count 1, lastAt T+25; durable count 7
	const f3 = st2.failures();
	check('counter = max(durable, in-memory); last_failure_at = the later of the two', f3.count === 7 && f3.lastAt === T(25), JSON.stringify(f3));
}

// ── 10. clearing: durable first, error on failure, then zero in-memory (Q5) ───────────────────
{
	const dir = join(tmp, 'clear'); const file = join(dir, 'receipts.jsonl'); const ff = join(dir, 'receipts-failures.json');
	const store = new ReceiptStore({ file, failuresFile: ff, now: () => T(10) });
	store.noteFailure(T(10));
	check('before clear: count 1', store.failures().count === 1);
	const ok = store.clearFailures();
	check('clearFailures succeeds', ok.ok === true);
	check('after clear: durable zero + memory zero', store.failures().count === 0 && JSON.parse(readFileSync(ff, 'utf8')).count === 0);

	// an un-clearable durable marker (its path is a directory) → error, memory floor untouched
	const bad = new ReceiptStore({ file, failuresFile: join(tmp, 'as-a-dir'), now: () => T(12) });
	bad._memory = { count: 2, lastAt: T(12) };
	const r = bad.clearFailures();
	check('a durable clear that errors returns an error (not success)', r.ok === false && typeof r.error === 'string', JSON.stringify(r));
	check('and the in-memory floor stands', bad.failures().count === 2, JSON.stringify(bad.failures()));
}

// ── 11. append failure notes the counter and never throws ──────────────────────────────────────
{
	const blocker = join(tmp, 'blocker-file'); writeFileSync(blocker, 'x');
	const store = new ReceiptStore({ file: join(blocker, 'receipts.jsonl'), failuresFile: join(tmp, 'append-fail-failures.json'), now: () => T(15) });
	const ok = store.append(mrow());
	check('a failed append returns false and does not throw', ok === false);
	check('a failed append increments the counter', store.failures().count === 1 && store.failures().lastAt === T(15), JSON.stringify(store.failures()));
}

// ── 12. validateReceiptQuery — the only two body shapes (A6.1) ───────────────────────────────
{
	const agents = ['lily'];
	const v = (b) => validateReceiptQuery(b, agents);
	check('valid message shape', v({ message_id: 'm1', target_agent: 'lily' }).ok === true);
	check('valid latest shape', v({ latest: true, target_agent: 'lily' }).ok === true);
	check('latest false → 400', v({ latest: false, target_agent: 'lily' }).ok === false);
	check('latest "true" (string) → 400', v({ latest: 'true', target_agent: 'lily' }).ok === false);
	check('both message_id and latest → 400', v({ message_id: 'm1', latest: true, target_agent: 'lily' }).ok === false);
	check('neither → 400', v({ target_agent: 'lily' }).ok === false);
	check('unknown key → 400', v({ message_id: 'm1', target_agent: 'lily', force: true }).ok === false);
	check('unknown target_agent → 400 (not 404)', v({ message_id: 'm1', target_agent: 'nobody' }).ok === false);
	check('empty message_id → 400', v({ message_id: '', target_agent: 'lily' }).ok === false);
	check('array body → 400', v([1, 2]).ok === false);
	check('null body → 400', v(null).ok === false);
	check('message_id must be a string', v({ message_id: 42, target_agent: 'lily' }).ok === false);
}

// ── 13. the signing input: literal path, method, asker, timestamp + raw body (A6.1) ───────────
{
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
	const ts = '1765800000';
	const asker = 'alice';
	const rawBody = '{"latest":true,"target_agent":"bob"}';
	const sig = signReceiptQuery(privateKey, ts, asker, rawBody);
	check('receipt signature verifies over the exact signing input', verifyReceiptQuery(pubPem, ts, asker, rawBody, sig) === true);
	check('a swapped asker fails (X-Mesh-From is bound)', verifyReceiptQuery(pubPem, ts, 'carol', rawBody, sig) === false);
	check('a tampered body fails', verifyReceiptQuery(pubPem, ts, asker, rawBody + ' ', sig) === false);
	check('a stale/swapped timestamp fails', verifyReceiptQuery(pubPem, '1765800001', asker, rawBody, sig) === false);
	check('empty timestamp is refused (no body-only form)', verifyReceiptQuery(pubPem, '', asker, rawBody, sig) === false);
	// a body-only signature (the receive-path fallback) must NOT verify on the receipt input
	const bodyOnly = sign(null, Buffer.from(rawBody), privateKey).toString('base64');
	check('a body-only signature → false (V7b: no fallback reachable)', verifyReceiptQuery(pubPem, ts, asker, rawBody, bodyOnly) === false);
	// a receive-form timestamp signature ({ts}\n{body}) is not the receipt input
	const recvForm = sign(null, Buffer.from(`${ts}\n${rawBody}`), privateKey).toString('base64');
	check('the receive-path timestamp form is not accepted on /mesh/receipt', verifyReceiptQuery(pubPem, ts, asker, rawBody, recvForm) === false);
	check('the signature is standard base64 (64-byte Ed25519)', Buffer.from(sig, 'base64').length === 64);
}

// ── 14. URL derivation (A6.2) ────────────────────────────────────────────────────────────────
{
	check('…/mesh/receive → …/mesh/receipt', receiptUrlFrom('http://192.168.1.79:8744/mesh/receive') === 'http://192.168.1.79:8744/mesh/receipt');
	check('path-prefixed peer derives correctly', receiptUrlFrom('https://host/alice/mesh/receive') === 'https://host/alice/mesh/receipt');
	check('no path → <origin>/mesh/receipt', receiptUrlFrom('https://host') === 'https://host/mesh/receipt');
	check('trailing slash tolerated', receiptUrlFrom('http://h:1/mesh/receive/') === 'http://h:1/mesh/receipt');
	check('garbage → null', receiptUrlFrom('not a url') === null);
}

// ── 15. classifyReceiptAnswer — unrecognised protocol/answer → unknown (V18) ────────────────
{
	check('state body survives classification', classifyReceiptAnswer({ protocol: 'receipt/1', answer: 'state', message_id: 'm', state: 'delivered' }).answer === 'state');
	check('absent survives', classifyReceiptAnswer({ protocol: 'receipt/1', answer: 'absent' }).answer === 'absent');
	check('unknown protocol → unknown', classifyReceiptAnswer({ protocol: 'receipt/2', answer: 'state', message_id: 'm', state: 'delivered' }).answer === 'unknown');
	check('no protocol → unknown', classifyReceiptAnswer({ answer: 'state' }).answer === 'unknown');
	check('unrecognised answer → unknown', classifyReceiptAnswer({ protocol: 'receipt/1', answer: 'maybe' }).answer === 'unknown');
	check('non-object → unknown', classifyReceiptAnswer(null).answer === 'unknown');
	check('state without message_id/state → unknown', classifyReceiptAnswer({ protocol: 'receipt/1', answer: 'state' }).answer === 'unknown');
}

// ── 16. the block predicate table (A8) ──────────────────────────────────────────────────────
{
	const yesPred = { answer: 'state', state: 'turn_started', reply: 'yes', age_s: 41 };
	const out = (o) => ({ action: 'do', reply: 'yes', ref: null, ...o });
	const block = (o, p = yesPred, maxAgeS) => blockDecision({ outgoing: o, predecessor: p, maxAgeS }).block;
	check('reply=yes predecessor, delivered, age< T → BLOCK', block(out({}), { ...yesPred, state: 'delivered' }) === true);
	check('reply=yes predecessor, turn_started, age<T → BLOCK', block(out({})) === true);
	check('turn_completed predecessor → allowed', block(out({}), { ...yesPred, state: 'turn_completed' }) === false);
	check('turn_aborted predecessor → allowed', block(out({}), { ...yesPred, state: 'turn_aborted' }) === false);
	check('age_s >= T → allowed (the block decays)', block(out({}), { ...yesPred, age_s: BLOCK_DEFAULT_MAX_AGE_S }) === false);
	check('age_s just below T → still blocked', block(out({}), { ...yesPred, age_s: BLOCK_DEFAULT_MAX_AGE_S - 1 }) === true);
	check('reply=no predecessor → allowed (coalescing by design, V13)', block(out({ reply: 'no' }), { ...yesPred, reply: 'no' }) === false);
	check('reply=end predecessor → allowed', block(out({ reply: 'end', action: 'info', ref: 'r' }), { ...yesPred, reply: 'end' }) === false);
	check('absent predecessor → allowed', block(out({}), { answer: 'absent' }) === false);
	check('unknown predecessor → allowed (unknown ALWAYS passes)', block(out({}), { answer: 'unknown' }) === false);
	check('no predecessor at all (null) → allowed', blockDecision({ outgoing: out({}), predecessor: null }).block === false);
	// genuine terminator: reply=end AND action=info AND ref set (DSH has no thread)
	check('genuine terminator (info + ref) is never refused', block(out({ reply: 'end', action: 'info', ref: 'm0' })) === false);
	check('unanchored outgoing reply=end (ref null) → BLOCKED (rev6)', block(out({ reply: 'end', action: 'info', ref: null })) === true);
	check('reply=end with action=do → NOT a terminator → blocked', block(out({ reply: 'end', action: 'do', ref: 'm0' })) === true);
	check('reply=end with empty ref → not anchored → blocked', block(out({ reply: 'end', action: 'info', ref: '' })) === true);
	check('isGenuineTerminator: info+end+ref', isGenuineTerminator({ reply: 'end', action: 'info', ref: 'x' }) === true);
	check('isGenuineTerminator: no ref → false', isGenuineTerminator({ reply: 'end', action: 'info', ref: null }) === false);
	check('T below the minimum (60) falls back to the default, not a smaller block', block(out({}), { ...yesPred, age_s: 61 }, 5) === true);
	check('custom T=120: age 100 blocked, age 120 allowed', block(out({}), { ...yesPred, age_s: 100 }, 120) === true && block(out({}), { ...yesPred, age_s: 120 }, 120) === false);
}

// ── 16b. T below the hard minimum is rejected at load → the default 900 ───────────────────────
{
	check('resolveMaxAgeS: 30 (below the 60 s minimum) → the default 900, never a smaller block', resolveMaxAgeS(30) === 900);
	check('resolveMaxAgeS: undefined / NaN → 900', resolveMaxAgeS(undefined) === 900 && resolveMaxAgeS(NaN) === 900);
	check('resolveMaxAgeS: 60 and 120 and 900 pass through', resolveMaxAgeS(60) === 60 && resolveMaxAgeS(120) === 120 && resolveMaxAgeS(900) === 900);
}

// ── 17. predecessor view (A7) + refusal (A8.1) ───────────────────────────────────────────────
{
	const st = { answer: 'state', message_id: 'm0', target_agent: 'bob', session: 'sess-1', state: 'turn_completed', age_s: 42, ambiguous: false, reply: 'yes' };
	const v = predecessorView(st);
	check('state → predecessor view has the §A7 shape', JSON.stringify(Object.keys(v).sort()) === JSON.stringify(['age_s', 'ambiguous', 'message_id', 'session', 'state', 'target_agent'].sort()), JSON.stringify(v));
	check('predecessor view values', v.message_id === 'm0' && v.state === 'turn_completed' && v.age_s === 42 && v.session === 'sess-1' && v.ambiguous === false);
	check('predecessor view does not carry reply', !('reply' in v));
	const va = predecessorView({ answer: 'absent', target_agent: 'bob' });
	check('absent → message_id/session/age_s null, ambiguous false', va.message_id === null && va.session === null && va.age_s === null && va.ambiguous === false);
	const vu = predecessorView({ answer: 'unknown' });
	check('unknown → the same nulls, ambiguous false', vu.message_id === null && vu.session === null && vu.age_s === null && vu.ambiguous === false);

	const refused = blockRefusal({ targetAgent: 'bob', predecessor: { message_id: 'm0', state: 'turn_started', session: 'sess-1', age_s: 41 }, maxAgeS: 900 });
	check('refusal: named error, nothing_sent true, retry_after_s positive', refused.error === 'predecessor_unprocessed' && refused.nothing_sent === true && refused.retry_after_s === 859, JSON.stringify(refused));
	check('refusal: names the predecessor and its state', refused.message_id === 'm0' && refused.state === 'turn_started' && refused.session === 'sess-1' && refused.target_agent === 'bob');
	check('refusal carries a non-normative hint', typeof refused.hint === 'string' && refused.hint.length > 0);
}

// ── 18. inbox scan: the durable pending set (Q4) ──────────────────────────────────────────────
{
	check('envelopeIdFromText parses the mesh banner', envelopeIdFromText('[mesh from zero · id 0877a390-x · action info · reply no]\nhello') === '0877a390-x');
	check('envelopeIdFromText is null for non-mesh text', envelopeIdFromText('hello world') === null);
	check('textOfContent flattens blocks', textOfContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]) === 'ab');

	// a fixture session log in the REAL DSH sequence: E1 is spliced → claimed (a removal) → step/start
	// (claim opened) → user/message → turn/end; E2 is spliced and left queued (never claimed).
	const sessRoot = join(tmp, 'sessions');
	const dir = join(sessRoot, '--C-work--', 'session-abc');
	mkdirSync(dir, { recursive: true });
	const recs = [
		{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ role: 'user', id: 'um-1', content: [{ type: 'text', text: '[mesh from ada · id E1 · action info · reply no]\nfirst' }] }] } },
		{ type: 'turn/start', data: { turn: 1 } },
		{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
		{ type: 'step/start', data: { turn: 1, step: 1 } },
		{ type: 'user/message', data: { role: 'user', id: 'um-1', content: [{ type: 'text', text: '[mesh from ada · id E1 · action info · reply no]\nfirst' }] } },
		{ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
		{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ role: 'user', id: 'um-2', content: [{ type: 'text', text: '[mesh from ada · id E2 · action info · reply no]\nsecond' }] }] } },
	];
	const log = recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
	writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(log, 'utf8')));
	check('decodeSessionLog round-trips a zstd frame', decodeSessionLog(readFileSync(join(dir, 'session.v4.jsonl.zstd'))).includes('E1'));
	const pending = scanPendingInboxIds(sessRoot);
	check('pending set: a claimed + opened + taken message is NOT pending', !pending.has('E1'), JSON.stringify([...pending]));
	check('pending set: a spliced-but-never-claimed (still queued) message IS pending', pending.has('E2'), JSON.stringify([...pending]));
	check('a missing sessions root gives an empty set, never a throw', scanPendingInboxIds(join(tmp, 'no-such-root')).size === 0);
}

// ── 19. the sender client: classification + preSendCheck (A6.3 / A7 / A8) ──────────────────────
{
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const seen = [];
	const mkFetch = (status, body) => async (url, init) => {
		seen.push({ url, init });
		return { status, json: async () => body };
	};
	const base = { peerUrl: 'http://peer.example:1234/mesh/receive', targetAgent: 'bob', asker: 'alice', privateKey };
	const q = (status, body) => queryPredecessor({ ...base, fetchImpl: mkFetch(status, body) });
	const stateBody = { answer: 'state', protocol: 'receipt/1', message_id: 'm-0', target_agent: 'bob', state: 'turn_started', session: 's1', sessions: ['s1'], ambiguous: false, age_s: 41, reply: 'yes', receipt_write_failures: 0, at: isoAt(T0) };
	check('queryPredecessor: 200 state body passes through', (await q(200, stateBody)).answer === 'state');
	check('queryPredecessor: 200 with an unrecognised protocol → unknown (V18)', (await q(200, { ...stateBody, protocol: 'receipt/2' })).answer === 'unknown');
	check('queryPredecessor: 404 → unknown', (await q(404, null)).answer === 'unknown');
	check('queryPredecessor: 429 → unknown', (await q(429, null)).answer === 'unknown');
	check('queryPredecessor: 500 → unknown', (await q(500, null)).answer === 'unknown');
	for (const st of [400, 401, 403]) {
		const r = await q(st, null);
		check(`queryPredecessor: ${st} → unknown + alert flag`, r.answer === 'unknown' && r.alert === true, JSON.stringify(r));
	}
	const boom = await queryPredecessor({ ...base, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
	check('queryPredecessor: a transport failure → unknown', boom.answer === 'unknown');
	check('queryPredecessor: it derived the receipt URL from the webhook URL (§A6.2)', seen[0].url === 'http://peer.example:1234/mesh/receipt', seen[0].url);
	check('queryPredecessor: POST with the compact latest body', seen[0].init.method === 'POST' && seen[0].init.body === '{"latest":true,"target_agent":"bob"}', seen[0].init.body);
	const h = seen[0].init.headers;
	check('queryPredecessor: headers carry From/Timestamp/Signature', h['X-Mesh-From'] === 'alice' && /^\d+$/.test(h['X-Mesh-Timestamp']) && typeof h['X-Mesh-Signature'] === 'string');
	check('queryPredecessor: the signature verifies over the receipt signing input with our public key', verifyReceiptQuery(publicKey.export({ type: 'spki', format: 'pem' }), h['X-Mesh-Timestamp'], 'alice', seen[0].init.body, h['X-Mesh-Signature']) === true);

	const checkBlock = await preSendCheck({ ...base, outgoing: { action: 'do', reply: 'yes', ref: null }, fetchImpl: mkFetch(200, stateBody) });
	check('preSendCheck: reply=yes + turn_started + age 41 → blocked, refusal named', checkBlock.allowed === false && checkBlock.refusal.error === 'predecessor_unprocessed' && checkBlock.refusal.retry_after_s === 859 && checkBlock.refusal.nothing_sent === true && checkBlock.refusal.message_id === 'm-0', JSON.stringify(checkBlock.refusal));
	check('preSendCheck: refusal carries target_agent and the state/session/age', checkBlock.refusal.target_agent === 'bob' && checkBlock.refusal.state === 'turn_started' && checkBlock.refusal.session === 's1' && checkBlock.refusal.age_s === 41);
	check('preSendCheck: a bypass-looking extra arg changes nothing (no bypass exists)', (await preSendCheck({ ...base, outgoing: { action: 'do', reply: 'yes', ref: null }, force: true, bypass: true, fetchImpl: mkFetch(200, stateBody) })).allowed === false);
	const checkTerm = await preSendCheck({ ...base, outgoing: { action: 'info', reply: 'end', ref: 'm-0' }, fetchImpl: mkFetch(200, stateBody) });
	check('preSendCheck: a genuine terminator (info/end/ref) passes → predecessor view without reply', checkTerm.allowed === true && checkTerm.predecessor.message_id === 'm-0' && checkTerm.predecessor.state === 'turn_started' && !('reply' in checkTerm.predecessor), JSON.stringify(checkTerm.predecessor));
	const checkUnk = await preSendCheck({ ...base, outgoing: { action: 'do', reply: 'yes', ref: null }, fetchImpl: mkFetch(404, null) });
	check('preSendCheck: unknown passes; predecessor view nulls + ambiguous false, target_agent still named', checkUnk.allowed === true && checkUnk.predecessor.message_id === null && checkUnk.predecessor.session === null && checkUnk.predecessor.age_s === null && checkUnk.predecessor.ambiguous === false && checkUnk.predecessor.target_agent === 'bob', JSON.stringify(checkUnk.predecessor));
	const checkAge = await preSendCheck({ ...base, outgoing: { action: 'do', reply: 'yes', ref: null }, fetchImpl: mkFetch(200, { ...stateBody, age_s: 900 }) });
	check('preSendCheck: age_s == T → allowed (block decayed)', checkAge.allowed === true && checkAge.predecessor.age_s === 900);
}

rmSync(tmp, { recursive: true, force: true });
console.log('');
console.log(`  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
