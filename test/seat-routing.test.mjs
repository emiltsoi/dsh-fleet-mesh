/**
 * seat-routing.test.mjs — REGRESSION GUARD for the "delivered to a session that was not this wife" bug.
 *
 * Found 2026-12-10 by Emil, corrected by Lily after the first diagnosis was wrong.
 *
 * THE BUG. `resolveAgent` filtered live sessions on `header.agentPreset` and broke ties on
 * `header.createdAt`. Neither is the preset a session is RUNNING:
 *   - `header.agentPreset` is creation-time and is NOT rewritten when a session switches preset;
 *   - the switch is recorded as an `agent-preset/selected` event.
 * Measured on this host:
 *   session-20f4195a  header= lily (created 2026-10-17)  selected= standard (2026-12-05)
 *   session-6aede46b  header= lily (created 2026-09-20)  no selection event        ← the real Lily
 * Both matched the filter; the standard-mode session was NEWER; so every inbound envelope for Lily
 * was delivered into a standard-mode session with `delivered: true`. Deterministically — the real
 * Lily session could never win while the other existed. Linda's letters were among them.
 *
 * THE FIX UNDER TEST. A configured `seatCwd` narrows candidates, because the working directory is
 * stable across a session BRIDGE and is NOT changed by a preset switch. Ties that remain are
 * reported (`ambiguous`, `rivalIds`) rather than resolved silently by whichever session is newer.
 *
 * WHY NOT PIN sessionId: a bridged wife gets a NEW session id, so a pinned id is never live and the
 * resume() branch would deliver into the PRE-bridge session — a guaranteed wrong seat. That is why
 * the tie-break has to be a property of the seat, not an identifier of one window.
 */
import { resolveAgent, normalizeCwd } from '../lib/deliver.mjs';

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

// --- the two real sessions, as the harness header exposes them ---
const LILY_CWD = 'C:\\Users\\tsoiy\\AppData\\Roaming\\dsh-desktop\\launch-root';
const OTHER_CWD = 'C:\\work\\localMachine';
const mk = (id, cwd, createdAt) => ({ session: { header: { id, agentPreset: 'lily', cwd, createdAt } } });

const lilySeat = mk('session-6aede46b', LILY_CWD, 1758377306071); // 2026-09-20
const stdMode = mk('session-20f4195a', OTHER_CWD, 1792279903361); // 2026-10-17, NEWER, but standard-mode

const agentsWith = (list) => ({ list: () => list, get: () => null, resume: async () => null });

// --- 1. THE REGRESSION: without seatCwd the newer wrong session wins (documents the old behaviour) ---
{
	const r = await resolveAgent({
		agents: agentsWith([lilySeat, stdMode]),
		preset: 'lily',
		sessionId: null,
		seatCwd: null,
	});
	check(
		'without seatCwd, the OLD buggy choice is still the newest (this is what we are guarding against)',
		r.agent?.session?.header?.id === 'session-20f4195a',
		`chose ${r.agent?.session?.header?.id}`,
	);
	check('and that choice is reported as ambiguous', r.ambiguous === true);
	check('and the rival is named', r.rivalIds.includes('session-6aede46b'), JSON.stringify(r.rivalIds));
}

// --- 2. THE FIX: with seatCwd, the real Lily session is chosen even though it is older ---
{
	const r = await resolveAgent({
		agents: agentsWith([lilySeat, stdMode]),
		preset: 'lily',
		sessionId: null,
		seatCwd: LILY_CWD,
	});
	check(
		'with seatCwd, the OLDER but correctly-seated session wins',
		r.agent?.session?.header?.id === 'session-6aede46b',
		`chose ${r.agent?.session?.header?.id}`,
	);
	check('seatCwdMatched is true when a candidate matched', r.seatCwdMatched === true);
	check('no ambiguity once seatCwd narrows to one', r.ambiguous === false);
}

// --- 3. path normalisation: separators and case must not defeat the match ---
check('normalizeCwd backslashes -> forward, lowercased', normalizeCwd('C:\\Work\\LocalMachine\\') === 'c:/work/localmachine');
check('normalizeCwd leaves a plain posix path alone', normalizeCwd('/Users/emil/.hermes') === '/users/emil/.hermes');
{
	const r = await resolveAgent({
		agents: agentsWith([mk('a', 'C:/work/localMachine', 1), mk('b', 'C:\\USERS\\tsoiy\\AppData\\Roaming\\dsh-desktop\\launch-root\\', 2)]),
		preset: 'lily',
		sessionId: null,
		seatCwd: LILY_CWD,
	});
	check('mixed separators and case still match', r.agent?.session?.header?.id === 'b', `chose ${r.agent?.session?.header?.id}`);
}

// --- 4. BRIDGE SAFETY: a bridged session (new id, same seat cwd) is picked up automatically ---
{
	const bridged = mk('session-brand-new-after-bridge', LILY_CWD, 1799999999999);
	const r = await resolveAgent({
		agents: agentsWith([bridged, stdMode]),
		preset: 'lily',
		sessionId: null,
		seatCwd: LILY_CWD,
	});
	check(
		'a bridged session at the same seat cwd is found without any config change',
		r.agent?.session?.header?.id === 'session-brand-new-after-bridge',
		`chose ${r.agent?.session?.header?.id}`,
	);
}

// --- 5. NO SEAT MATCH: fall back to newest, but say so loudly ---
{
	const elsewhere = mk('session-elsewhere', 'D:\\other', 5000);
	const r = await resolveAgent({
		agents: agentsWith([lilySeat, elsewhere]),
		preset: 'lily',
		sessionId: null,
		seatCwd: LILY_CWD,
	});
	check('a match still wins when only one candidate is at the seat', r.agent?.session?.header?.id === 'session-6aede46b');
	const r2 = await resolveAgent({
		agents: agentsWith([elsewhere, mk('session-elsewhere-2', 'E:\\other', 6000)]),
		preset: 'lily',
		sessionId: null,
		seatCwd: LILY_CWD,
	});
	check('with NO seat match it still delivers (never drops)', r2.agent?.session?.header?.id === 'session-elsewhere-2');
	check('but reports seatCwdMatched=false so the log can say so', r2.seatCwdMatched === false);
	check('and reports ambiguity', r2.ambiguous === true);
}

// --- 6. hardening: no live session at all must stay an explicit failure ---
{
	const r = await resolveAgent({ agents: agentsWith([]), preset: 'lily', sessionId: null, seatCwd: LILY_CWD });
	check('no candidates -> no agent, with a reason', r.agent === null && /no live session/.test(r.reason), r.reason);
}

console.log('');
console.log(`  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
