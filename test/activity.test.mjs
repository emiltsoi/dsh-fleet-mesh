// test/activity.test.mjs — WO-20261224-19: seat-activity parity on dsh-fleet-mesh (SPEC rev2).
//
// Mirrors hermes-mesh 0.1.36 tests/test_activity.py arms (AC1–AC11) at the fold + latest-answer
// attach surface: active {message_id, from, state, at} | null, last_completed {message_id, from,
// at} | null; turn_started beats delivered; append order never `at`; kind=dsn skipped; absent
// answers carry the seat slice; unknown answers omit the fields (never null); message-id answers
// untouched.
// Run: node test/activity.test.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { activityOf, answerReceipt, ReceiptStore } from '../lib/receipts.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
	if (cond) { pass += 1; console.log(`  ok   ${name}`); }
	else { fail += 1; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

const T = 1_800_000_000_000;
const iso = (s) => new Date(T + s * 1000).toISOString();

function row(mid, state, o = {}) {
	const r = { message_id: mid, sender: o.sender ?? 'zero', target_agent: 'lily', state, at: o.at ?? iso(0) };
	if (o.kind) r.kind = o.kind;
	if (o.session) r.session = o.session;
	if (o.reply) r.reply = o.reply;
	return r;
}

function latest(rows, o = {}) {
	return answerReceipt({
		rows,
		corrupt: o.corrupt ?? false,
		unreadable: o.unreadable ?? false,
		failures: o.failures ?? { count: 0, lastAt: null },
		query: { kind: 'latest', targetAgent: 'lily', asker: o.asker ?? 'zero' },
		nowMs: T + 600_000,
	}).body;
}

const J = (x) => JSON.stringify(x);

console.log('AC1 — active populated: turn_started message');
{
	const rows = [row('m1', 'delivered', { at: iso(0), reply: 'yes' }), row('m1', 'turn_started', { at: iso(5), session: 's1' })];
	const body = latest(rows);
	check('answer is state', body.answer === 'state');
	check('active = m1 turn_started', J(body.active) === J({ message_id: 'm1', from: 'zero', state: 'turn_started', at: iso(5) }), J(body.active));
	check('last_completed is null', body.last_completed === null);
	check('standing still present', body.standing === 'standing/1');
	check('state fields intact (state/session/sessions/at/age_s/reply)', body.state === 'turn_started' && body.session === 's1' && body.at === iso(5) && J(body.sessions) === J(['s1']) && body.age_s === 600 && body.reply === 'yes');
}

console.log('AC11 — rev 2: turn_started beats delivered; newest turn_started wins');
{
	// A is executing (turn_started), B is a later-delivered queue item -> active = A
	const rows = [
		row('A', 'delivered', { sender: 'kore', at: iso(0) }),
		row('A', 'turn_started', { sender: 'kore', at: iso(1) }),
		row('B', 'delivered', { sender: 'linda', at: iso(2) }),
	];
	const body = latest(rows);
	check('turn_started A beats later-delivered B', body.active.message_id === 'A' && body.active.state === 'turn_started' && body.active.from === 'kore', J(body.active));
	check('the delivered queue item is NOT active', body.active.message_id !== 'B');
	// newest turn_started wins among several
	const rows2 = [row('A', 'turn_started', { sender: 'kore', at: iso(0) }), row('C', 'turn_started', { sender: 'linda', at: iso(1) })];
	check('newest turn_started (C) wins', latest(rows2).active.message_id === 'C', J(latest(rows2).active));
	// several turn_started + later delivered: still the newest turn_started
	const rows3 = [...rows2, row('D', 'delivered', { sender: 'vera', at: iso(2) })];
	check('newest turn_started still beats a later delivered', latest(rows3).active.message_id === 'C' && latest(rows3).active.state === 'turn_started');
}

console.log('AC2 — active.state=delivered: a delivered message with no turn_started');
{
	const body = latest([row('m1', 'delivered', { sender: 'kore', at: iso(3) })]);
	check('active = delivered message', J(body.active) === J({ message_id: 'm1', from: 'kore', state: 'delivered', at: iso(3) }), J(body.active));
	check('last_completed null', body.last_completed === null);
}

console.log('AC3 — cleared after turn_completed / turn_aborted; next non-terminal by append position');
{
	const base = [row('m1', 'delivered', { at: iso(0) }), row('m1', 'turn_started', { at: iso(1) }), row('m1', 'turn_completed', { at: iso(2) })];
	const afterDone = latest(base);
	check('turn_completed clears active -> null', afterDone.active === null, J(afterDone.active));
	check('...and sets last_completed = m1', J(afterDone.last_completed) === J({ message_id: 'm1', from: 'zero', at: iso(2) }), J(afterDone.last_completed));
	const withNext = [...base, row('m2', 'delivered', { sender: 'linda', at: iso(3) })];
	check('next non-terminal (m2) takes over as active delivered', withNext && latest(withNext).active.message_id === 'm2' && latest(withNext).active.state === 'delivered', J(latest(withNext).active));

	// aborted clears active but is NOT completed; older open non-terminal remains active
	const rows = [
		row('m1', 'delivered', { sender: 'kore', at: iso(0) }),
		row('m1', 'turn_started', { sender: 'kore', at: iso(1) }),
		row('m2', 'delivered', { sender: 'kore', at: iso(2) }),
		row('m2', 'turn_started', { sender: 'kore', at: iso(3) }),
		row('m2', 'turn_aborted', { sender: 'kore', at: iso(4) }),
	];
	const ab = latest(rows);
	check('turn_aborted clears m2; older open m1 stays active', ab.active.message_id === 'm1' && ab.active.state === 'turn_started', J(ab.active));
	check('turn_aborted is NOT last_completed', ab.last_completed === null, J(ab.last_completed));
}

console.log('AC4 — last_completed = newest turn_completed; turn_aborted does not set it');
{
	const rows = [
		row('m1', 'delivered', { sender: 'linda', at: iso(0) }),
		row('m1', 'turn_completed', { sender: 'linda', at: iso(1) }),
		row('m2', 'delivered', { sender: 'linda', at: iso(2) }),
		row('m2', 'turn_completed', { sender: 'linda', at: iso(3) }),
		row('m3', 'delivered', { sender: 'vera', at: iso(4) }),
		row('m3', 'turn_aborted', { sender: 'vera', at: iso(5) }),
	];
	const body = latest(rows);
	check('newest turn_completed = m2 (m3 aborted excluded)', J(body.last_completed) === J({ message_id: 'm2', from: 'linda', at: iso(3) }), J(body.last_completed));
	check('last_completed has exactly {message_id, from, at}', J(Object.keys(body.last_completed).sort()) === J(['at', 'from', 'message_id']));
	check('active is null (no non-terminal left)', body.active === null, J(body.active));
}

console.log('AC7 — ordering is append order, never `at`; same-second -> position decides');
{
	const rows = [row('m1', 'delivered', { sender: 'kore', at: '2030-01-01T00:00:00+00:00' }), row('m2', 'delivered', { sender: 'linda', at: '2020-01-01T00:00:00+00:00' })];
	check('later-appended m2 wins though its at is older', latest(rows).active.message_id === 'm2', J(latest(rows).active));
	// same-second turn_started: position decides
	const same = [row('A', 'turn_started', { sender: 'kore', at: iso(7) }), row('C', 'turn_started', { sender: 'linda', at: iso(7) })];
	check('same-second tie -> later position wins (C)', latest(same).active.message_id === 'C', J(latest(same).active));
	// same-second completions: later position wins
	const comp = [row('m1', 'turn_completed', { sender: 'kore', at: iso(7) }), row('m2', 'turn_completed', { sender: 'linda', at: iso(7) })];
	check('same-second last_completed tie -> later position wins (m2)', latest(comp).last_completed.message_id === 'm2', J(latest(comp).last_completed));
}

console.log('AC8 — crash sticks: turn_started with no completion stays active with its at');
{
	const body = latest([row('m1', 'delivered', { sender: 'kore', at: iso(0) }), row('m1', 'turn_started', { sender: 'kore', at: iso(10) })]);
	check('crashed turn keeps active set', body.active.message_id === 'm1' && body.active.state === 'turn_started' && body.active.at === iso(10), J(body.active));
	check('no last_completed for the crash', body.last_completed === null);
}

console.log('AC9 — kind=dsn rows never become active/last_completed');
{
	const dsnOnly = [row('d1', 'turn_started', { sender: 'kore', kind: 'dsn', at: iso(0) }), row('d2', 'turn_completed', { sender: 'kore', kind: 'dsn', at: iso(1) })];
	check('activityOf: dsn-only stream -> active null / last_completed null', J(activityOf(dsnOnly)) === J({ active: null, last_completed: null }), J(activityOf(dsnOnly)));
	// a real delivered message from the asker + dsn notifications later: dsn never displaces/participates
	const rows = [row('m1', 'delivered', { sender: 'zero', at: iso(2) }), ...dsnOnly];
	const body = latest(rows);
	check('dsn rows do not become active/last_completed; real m1 stays active', body.active && body.active.message_id === 'm1' && body.last_completed === null, J(body.active) + ' / ' + J(body.last_completed));
	check('a dsn turn_completed does not set last_completed', latest([row('m1', 'turn_started', { at: iso(0) }), row('d2', 'turn_completed', { kind: 'dsn', sender: 'kore', at: iso(1) })]).last_completed === null);
}

console.log('AC5 — per-seat: same active regardless of asker (an absent asker still sees it)');
{
	// linda's turn is active; zero never sent anything -> zero's latest answer is absent + seat slice
	const rows = [row('m1', 'delivered', { sender: 'linda', at: iso(0) }), row('m1', 'turn_started', { sender: 'linda', at: iso(1) })];
	const zeroView = latest(rows, { asker: 'zero' });
	check('absent asker still sees the seat active', zeroView.answer === 'absent' && zeroView.active.message_id === 'm1' && zeroView.active.from === 'linda' && zeroView.active.state === 'turn_started', J(zeroView));
	check('absent answer carries last_completed key (=null)', 'last_completed' in zeroView && zeroView.last_completed === null);
	check('absent answer still carries standing', zeroView.standing === 'standing/1');
	// linda (the sender) sees the same active on her state answer
	const lindaView = latest(rows, { asker: 'linda' });
	check('state asker sees the same active', lindaView.answer === 'state' && J(lindaView.active) === J(zeroView.active), J(lindaView.active));
	// add zero's own delivered message -> zero's latest is state; active still linda's turn (per-seat)
	const rows2 = [row('z1', 'delivered', { sender: 'zero', at: iso(2) }), ...rows];
	const zv2 = latest(rows2, { asker: 'zero' });
	check('per-seat active unchanged when the asker has their own delivered message', zv2.answer === 'state' && zv2.active.message_id === 'm1', J(zv2.active));
}

console.log('AC6 — three-valued: absent carries active; unknown omits the fields; message-id untouched');
{
	// absent: keys present (null = measured idle)
	const idle = latest([row('m1', 'turn_completed', { sender: 'zero', at: iso(0) })]);
	check('measured idle -> active:null present as a key', idle.active === null && 'active' in idle && 'last_completed' in idle);
	// unknown via corrupt store
	const unkCorrupt = latest([row('m1', 'delivered', { at: iso(0) })], { corrupt: true });
	check('corrupt -> answer unknown', unkCorrupt.answer === 'unknown');
	check('unknown OMITS active (not null)', !('active' in unkCorrupt), Object.keys(unkCorrupt).join(','));
	check('unknown OMITS last_completed (not null)', !('last_completed' in unkCorrupt));
	check('unknown keeps standing', unkCorrupt.standing === 'standing/1');
	// unknown via unreadable store
	const unk2 = latest([row('m1', 'delivered', { at: iso(0) })], { unreadable: true });
	check('unreadable -> unknown with fields absent', unk2.answer === 'unknown' && !('active' in unk2) && !('last_completed' in unk2));
	// unknown via write-failure confirmation failure (failures newer than delivered)
	const unk3 = latest([row('m1', 'delivered', { at: iso(0) })], { failures: { count: 1, lastAt: T + 500_000 } });
	check('unconfirmed after failures -> unknown with fields absent', unk3.answer === 'unknown' && !('active' in unk3) && !('last_completed' in unk3));
	// message-id query untouched
	const msg = answerReceipt({ rows: [row('m1', 'delivered', { at: iso(0) }), row('m1', 'turn_started', { at: iso(1) })], query: { kind: 'message', messageId: 'm1', targetAgent: 'lily', asker: 'zero' }, nowMs: T + 600_000 }).body;
	check('message_id answer has NO active/last_completed keys', msg.answer === 'state' && !('active' in msg) && !('last_completed' in msg), Object.keys(msg).join(','));
}

console.log('AC10 — existing receipt answer fields & §A8 predecessor block unaffected');
{
	const rows = [row('m1', 'delivered', { at: iso(0), reply: 'yes' }), row('m1', 'turn_started', { at: iso(1) }), row('m1', 'turn_completed', { at: iso(2) })];
	const body = latest(rows);
	for (const key of ['target_agent', 'receipt_write_failures', 'protocol', 'standing', 'message_id', 'answer', 'state', 'session', 'sessions', 'ambiguous', 'at', 'age_s', 'reply']) {
		check(`field ${key} still present`, key in body);
	}
	check('protocol/standing values unchanged', body.protocol === 'receipt/1' && body.standing === 'standing/1');
	check('receipt_write_failures still 0', body.receipt_write_failures === 0);
}

console.log('flow — ReceiptStore append stream -> read -> latest answer (append order preserved)');
{
	const dir = mkdtempSync(join(tmpdir(), 'dsh-activity-test-'));
	try {
		const store = new ReceiptStore({ file: join(dir, 'lily.abc.jsonl'), failuresFile: join(dir, 'receipts-failures.json'), now: () => T });
		store.append(row('m1', 'delivered', { sender: 'kore', at: iso(0) }));
		store.append(row('m1', 'turn_started', { sender: 'kore', at: iso(1) }));
		store.append(row('m2', 'delivered', { sender: 'linda', at: iso(2) }));
		store.append(row('m1', 'turn_completed', { sender: 'kore', at: iso(3) }));
		const loaded = store.read();
		check('store read: 4 rows in append order, no corruption', loaded.rows.length === 4 && !loaded.corrupt && !loaded.unreadable);
		const body = latest(loaded.rows, { asker: 'linda' });
		check('flow: linda state answer active = m2 delivered (m1 completed)', body.answer === 'state' && body.active.message_id === 'm2' && body.active.state === 'delivered' && body.active.from === 'linda', J(body.active));
		check('flow: last_completed = m1 from kore', J(body.last_completed) === J({ message_id: 'm1', from: 'kore', at: iso(3) }), J(body.last_completed));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
