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
import { normalizeConfig } from '../lib/index.js';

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
	// ⚠ CHANGED 2026-12-16. This used to assert "never drops": with no seat match it delivered to
	// the newest session elsewhere. That behaviour put Zero's 12-16 reply into the dsh-lead session.
	// A configured seatCwd is now a HARD filter: no seat match -> no agent, explicit reason.
	check('with NO seat match it refuses instead of choosing a decoy', r2.agent === null, `chose ${r2.agent?.session?.header?.id}`);
	check('and says why', /no live session with effective preset/.test(r2.reason ?? ''), r2.reason);
	check('and reports seatCwdMatched=false', r2.seatCwdMatched === false);
	check('and names the rivals it refused to pick', Array.isArray(r2.rivalIds) && r2.rivalIds.length === 2, JSON.stringify(r2.rivalIds));
}

// --- 5b. THE 2026-12-16 REGRESSION: a default-created session that was switched to standard ---
// `agent-preset-registry: default: lily` means every fresh session is header-lily; the Lead sessions
// switched to standard at seq 3. Filtering on the header counted them as Lily candidates.
const leadDecoy = (id, cwd, createdAt) => ({
	session: {
		header: { id, agentPreset: 'lily', cwd, createdAt },
		snapshotEvents: () => [
			{ type: 'session' },
			{ type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
		],
	},
});
{
	const lead = leadDecoy('session-08fffa57', 'C:\\work\\dsh', 1797191982977);
	const lead2 = leadDecoy('session-74a7453b', 'C:\\work\\dsh', 1797086468669);
	const r = await resolveAgent({
		agents: agentsWith([lilySeat, lead, lead2]),
		preset: 'lily',
		sessionId: null,
		seatCwd: LILY_CWD,
	});
	check('a header-lily session that selected standard is NOT a Lily candidate', r.agent?.session?.header?.id === 'session-6aede46b', `chose ${r.agent?.session?.header?.id}`);
	check('and it is not even a rival', r.rivalIds.length === 0, JSON.stringify(r.rivalIds));
	// even without seatCwd, the effective filter alone keeps the Lead out
	const r2 = await resolveAgent({ agents: agentsWith([lilySeat, lead, lead2]), preset: 'lily', sessionId: null, seatCwd: null });
	check('effective-preset filter alone excludes the Lead decoys', r2.agent?.session?.header?.id === 'session-6aede46b', `chose ${r2.agent?.session?.header?.id}`);
	// my session not live -> refuse, do NOT pick the Lead
	const r3 = await resolveAgent({ agents: agentsWith([lead, lead2]), preset: 'lily', sessionId: null, seatCwd: LILY_CWD });
	check('when only Lead sessions are live, nothing is delivered and the reason says so', r3.agent === null && /no live session/.test(r3.reason ?? ''), r3.reason);
}
// --- 5c. a session created standard but later selected lily is the real Lily (if default flips) ---
{
	const switchedToLily = {
		session: {
			header: { id: 'session-created-standard', agentPreset: 'standard', cwd: LILY_CWD, createdAt: 1798000000000 },
			snapshotEvents: () => [{ type: 'agent-preset/selected', data: { agentPreset: 'lily' } }],
		},
	};
	const r = await resolveAgent({ agents: agentsWith([lilySeat, switchedToLily]), preset: 'lily', sessionId: null, seatCwd: LILY_CWD });
	check('a session created standard that selected lily is found (effective, not creation)', r.agent?.session?.header?.id === 'session-created-standard', `chose ${r.agent?.session?.header?.id}`);
}

// --- 6. hardening: no live session at all must stay an explicit failure ---
{
	const r = await resolveAgent({ agents: agentsWith([]), preset: 'lily', sessionId: null, seatCwd: LILY_CWD });
	check('no candidates -> no agent, with a reason', r.agent === null && /no live session/.test(r.reason), r.reason);
}

// --- 7. THE WIRING: seatCwd must survive normalizeConfig. It did NOT before 2026-12-16. ---
// The resolver tests above passed seatCwd directly, so they were green while production
// dropped the field between config and resolveAgent. This is the test that would have failed.
{
	const s = normalizeConfig({ agents: { lily: { preset: 'lily', seatCwd: LILY_CWD } } });
	check('normalizeConfig carries seatCwd into settings.agents', s.agents.lily.seatCwd === LILY_CWD, String(s.agents.lily.seatCwd));
	const s2 = normalizeConfig({ agents: { lily: { preset: 'lily' } } });
	check('and defaults it to null when absent', s2.agents.lily.seatCwd === null);
}
	// --- 8. WO-20261218-2 (2026-12-24): a DSH host restart restored a stale session at the seat cwd ---
	// Before the fix: candidates at launch-root = [live conversation (created Sep 20), restored session
	// f7eb7b67 (created Oct 14, silent since 12-13)]; createdAt picked the stale ONE and health said
	// ambiguous:true. The live seat is the one in actual use -> latest durable event time ranks;
	// createdAt only breaks an exact activity tie. No records -> old createdAt behaviour (tests 1-7).
	const act = (id, createdAt, times) => ({
		session: {
			header: { id, agentPreset: 'lily', cwd: LILY_CWD, createdAt },
			snapshotEvents: () => times.map((t) => ({ type: 'user/message', time: t })),
		},
	});
	{
		const liveSeat2 = act('session-live-now', 1758377306071, [1798062000000 - 60000, 1798062000000]); // old createdAt, active NOW
		const staleRestored = act('session-stale-oct', 1791926785517, [1797086298747]); // newer createdAt, silent since 12-13
		const r = await resolveAgent({ agents: agentsWith([liveSeat2, staleRestored]), preset: 'lily', sessionId: null, seatCwd: LILY_CWD });
		check('a stale restored session beside the live one does not win: the most recently active is chosen', r.agent?.session?.header?.id === 'session-live-now', `chose ${r.agent?.session?.header?.id}`);
		check('and the choice is NOT reported ambiguous (activity separates them)', r.ambiguous === false, JSON.stringify(r));
		check('and the reason says it was decided by latest event time', /latest event time/.test(r.reason), r.reason);
	}
	{
		const a = act('session-tie-a', 100, [5000]);
		const b = act('session-tie-b', 200, [5000]);
		const r = await resolveAgent({ agents: agentsWith([a, b]), preset: 'lily', sessionId: null, seatCwd: LILY_CWD });
		check('an exact activity tie stays ambiguous and falls back to newest createdAt', r.ambiguous === true && r.agent?.session?.header?.id === 'session-tie-b' && r.rivalIds.includes('session-tie-a'), JSON.stringify(r));
	}
	{
		const a = act('session-recorded', 100, [999]);
		const b = mk('session-no-records', LILY_CWD, 9999);
		const r = await resolveAgent({ agents: agentsWith([a, b]), preset: 'lily', sessionId: null, seatCwd: LILY_CWD });
		check('a candidate with readable records beats a candidate with none', r.agent?.session?.header?.id === 'session-recorded' && r.ambiguous === false, JSON.stringify(r));
	}


console.log('');
console.log(`  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
