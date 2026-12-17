/**
 * cap.test.mjs — REGRESSION GUARD for the false-success defect (found 2026-12-07, fixed 2026-12-09).
 *
 * THE BUG. `recordDelivery` added an envelope id to the `seen` set on EVERY path, including `refuse`.
 * `seen` means "the receiver HAS this message". So a capped message entered the delivered-set, and the
 * sender's retry — one second later — matched the dedupe branch and produced `duplicate`.
 *
 * In index.js:363 a duplicate is deliberately mapped to HTTP 200, with the comment "a duplicate is a
 * SUCCESS from the sender's point of view". That mapping is correct for a real duplicate. Combined with
 * the bug above it meant: REFUSED FOR CAPACITY, THEN REPORTED AS DELIVERED. The message was gone and
 * the sender believed it had arrived.
 *
 * MEASURED IN PRODUCTION, not hypothesised. Three of Zero's messages to Lily were lost this way on
 * 2026-12-07 (refusal ledger: 11:36:06, 12:00:41, 12:54:59 — each `cap` followed ~1s later by
 * `duplicate` on the same envelope id). Neither wife could see it from her own side.
 *
 * WHAT THIS FILE PINS:
 *   1. a capped envelope stays retryable AS ITSELF — the retry is still `cap`, never `duplicate`
 *   2. the retry succeeds once the budget frees (the honest recovery path)
 *   3. a GENUINELY landed message still dedupes to `duplicate` (the fix must not break dedupe)
 *   4. a refusal does not consume budget
 *
 * Rule for anyone editing policy.mjs: **`seen` means delivered. A refusal must never enter it.**
 */
import { defaultPolicy, initialState, decideDelivery, recordDelivery } from '../lib/policy.mjs';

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

const now = 1796643366000;
const policy = { ...defaultPolicy, wake: ['zero'], maxInjectedPerTurn: 3 };
const env = (id) => ({ id, from: 'zero', to: 'lily', action: 'do', reply: 'yes', ref: null });

// ---- fill the per-turn budget with three legitimate action messages ----
let state = initialState(now);
for (let i = 1; i <= 3; i += 1) {
	const e = env(`fill-${i}`);
	const d = decideDelivery({ policy, envelope: e, state, now });
	check(`fill ${i} is steer (mode=${d.mode})`, d.mode === 'steer');
	state = recordDelivery(state, { envelope: e, mode: d.mode, now });
}

// ---- 1. the capped message ----
const victim = env('victim-1');
const first = decideDelivery({ policy, envelope: victim, state, now });
check('capped message is refused', first.mode === 'refuse' && first.code === 'cap', JSON.stringify(first));
state = recordDelivery(state, { envelope: victim, mode: first.mode, now });

// ---- 2. THE REGRESSION: retry immediate, retry after 1s, retry after 5s ----
for (const delay of [0, 1000, 5000]) {
	const retry = decideDelivery({ policy, envelope: victim, state, now: now + delay });
	check(
		`retry +${delay}ms is still cap, NOT duplicate (got ${retry.code ?? retry.mode})`,
		!(retry.mode === 'refuse' && retry.code === 'duplicate'),
		'a capped message was recorded as delivered — the false-success bug is back',
	);
	check(`retry +${delay}ms is refused outright`, retry.mode === 'refuse');
}

// ---- 3. a refusal must not consume budget ----
// NOTE: this must start from a FULL budget, or the message is steered (correctly counted) rather than
// refused. An earlier version of this check used a fresh state, got injectedThisTurn=1 from a legitimate
// steer, and read as a code failure — a test that measured the wrong thing. Fill first, then refuse.
let s2 = initialState(now);
for (let i = 1; i <= 3; i += 1) {
	const e = env(`s2-fill-${i}`);
	const d = decideDelivery({ policy, envelope: e, state: s2, now });
	s2 = recordDelivery(s2, { envelope: e, mode: d.mode, now });
}
check('setup: budget is full at 3', s2.injectedThisTurn === 3, `got ${s2.injectedThisTurn}`);
const refusedEnv = env('refused-1');
const refused = decideDelivery({ policy, envelope: refusedEnv, state: s2, now });
check('setup: this one really is refused', refused.mode === 'refuse' && refused.code === 'cap', JSON.stringify(refused));
s2 = recordDelivery(s2, { envelope: refusedEnv, mode: refused.mode, now });
check(
	'refusal does not consume budget (stays 3, not 4)',
	s2.injectedThisTurn === 3,
	`got ${s2.injectedThisTurn}`,
);

// ---- 4. the honest recovery: once the turn advances, the retry lands ----
const nextTurn = { ...state, injectedThisTurn: 0 };
const recovered = decideDelivery({ policy, envelope: victim, state: nextTurn, now: now + 6000 });
check(
	`after the budget frees, the retry succeeds (got ${recovered.mode}${recovered.code ? '/' + recovered.code : ''})`,
	recovered.mode !== 'refuse',
);
const afterRecovery = recordDelivery(nextTurn, { envelope: victim, mode: recovered.mode, now });
const deliveredRetry = decideDelivery({ policy, envelope: victim, state: afterRecovery, now: now + 7000 });
check(
	'once actually delivered, a further re-send IS a duplicate',
	deliveredRetry.mode === 'refuse' && deliveredRetry.code === 'duplicate',
);

// ---- 5. dedupe still protects against a genuine double-send ----
let s3 = initialState(now);
const landed = env('landed-1');
const d3 = decideDelivery({ policy, envelope: landed, state: s3, now });
s3 = recordDelivery(s3, { envelope: landed, mode: d3.mode, now });
const dup = decideDelivery({ policy, envelope: landed, state: s3, now: now + 500 });
check('a landed message dedupes to duplicate', dup.mode === 'refuse' && dup.code === 'duplicate', JSON.stringify(dup));

// ---- 6. the audit record carries the guard code/reason: health.delivered must be actionable ----
let s4 = initialState(now);
for (let i = 1; i <= 3; i += 1) {
	const e = env(`audit-fill-${i}`);
	const d = decideDelivery({ policy, envelope: e, state: s4, now });
	s4 = recordDelivery(s4, { envelope: e, mode: d.mode, now, reason: d.reason });
}
const auditEnv = env('audit-victim');
const auditDecision = decideDelivery({ policy, envelope: auditEnv, state: s4, now });
s4 = recordDelivery(s4, { envelope: auditEnv, mode: auditDecision.mode, now, code: auditDecision.code, reason: auditDecision.reason });
check('lastAudit carries the refusal code and reason', s4.lastAudit.code === 'cap' && s4.lastAudit.reason === 'more than 3 mesh items this turn', JSON.stringify(s4.lastAudit));
const passState = initialState(now);
const passEnv = env('audit-pass');
const passDecision = decideDelivery({ policy, envelope: passEnv, state: passState, now });
const passAfter = recordDelivery(passState, { envelope: passEnv, mode: passDecision.mode, now, reason: passDecision.reason });
check('lastAudit on a pass has code null and the decision reason', passAfter.lastAudit.code === null && typeof passAfter.lastAudit.reason === 'string', JSON.stringify(passAfter.lastAudit));
check('a refusal with no explicit code keeps lastAudit.code null (default)', recordDelivery(initialState(now), { envelope: env('bare-refuse'), mode: 'refuse', now }).lastAudit.code === null);

console.log('');
console.log(`  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
