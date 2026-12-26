// dsh-fleet-mesh — WO-20261225-23: seat auto-resume supervisor + sessionIdOverride belt.
//
// After a host restart DSH has plugins (mesh listener, Telegram bridge) but no live session
// until someone clicks. These tests pin the supervisor's contract: poll agents.list(); if no
// live seat matches effective preset (+ seatCwd), agents.resume({sessionId}); stop when live;
// throttled, bounded, idempotent, never throws; and the belt prefers an already-live seat over
// resurrecting a pre-bridge pinned id.
import { createSeatAutoResume, findLiveSeat } from '../lib/auto-resume.mjs';
import { resolveAgent } from '../lib/deliver.mjs';
import { normalizeConfig } from '../lib/index.js';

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
const group = (t) => console.log(`\n${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SEAT = 'C:\\Users\\tsoiy\\AppData\\Roaming\\dsh-desktop\\launch-root';
const OTHER = 'C:\\Users\\tsoiy\\other-cwd';
const agentAt = (id, preset = 'lily', cwd = SEAT) => ({ id, session: { header: { id, agentPreset: preset, cwd, createdAt: 1 } } });

// ── findLiveSeat ───────────────────────────────────────────────────────────────────────────
group('findLiveSeat — effective preset + seatCwd discriminator');
eq('matches preset + cwd', findLiveSeat({ agents: { list: () => [agentAt('session-seat')] }, preset: 'lily', seatCwd: SEAT })?.id, 'session-seat');
eq('wrong cwd is not the seat', findLiveSeat({ agents: { list: () => [agentAt('s', 'lily', OTHER)] }, preset: 'lily', seatCwd: SEAT }), null);
eq('wrong preset is not the seat', findLiveSeat({ agents: { list: () => [agentAt('s', 'standard')] }, preset: 'lily', seatCwd: SEAT }), null);
eq(
	'a header-lily session switched to standard (agent-preset/selected) is NOT the seat',
	findLiveSeat({
		agents: {
			list: () => [
				{
					id: 's-decoy',
					session: { header: { id: 's-decoy', agentPreset: 'lily', cwd: SEAT }, snapshotEvents: () => [{ type: 'agent-preset/selected', data: { agentPreset: 'standard' } }] },
				},
			],
		},
		preset: 'lily',
		seatCwd: SEAT,
	}),
	null
);
eq('no agents service → null (no throw)', findLiveSeat({ agents: null, preset: 'lily', seatCwd: SEAT }), null);

// ── tick(): the pure one-pass behaviour ────────────────────────────────────────────────────
group('tick() — one poll');
{
	let resumeCalls = 0;
	const h = createSeatAutoResume({
		agents: { list: () => [agentAt('session-seat')], resume: async () => { resumeCalls += 1; } },
		preset: 'lily',
		seatCwd: SEAT,
		sessionId: 'session-seat',
	});
	eq('already live → tick returns live', await h.tick(), 'live');
	eq('→ outcome live, no resume call, done', [h.state.outcome, resumeCalls, h.state.done], ['live', 0, true]);
}
{
	const list = [];
	const calls = [];
	const agents = {
		list: () => list,
		resume: async ({ sessionId }) => {
			calls.push(sessionId);
			list.push(agentAt(sessionId)); // resume makes the seat live
			return { agent: agentAt(sessionId) };
		},
	};
	const h = createSeatAutoResume({ agents, preset: 'lily', seatCwd: SEAT, sessionId: 'session-seat', log: () => {} });
	eq('cold → resume makes it live in the same tick', await h.tick(), 'live');
	eq('→ outcome resumed, one resume call with the canonical id', [h.state.outcome, calls, h.state.attempts], ['resumed', ['session-seat'], 1]);
}
{
	// resume returns a handle but agents.list() lags: tick reports paused, does not claim done.
	const calls = [];
	const h = createSeatAutoResume({
		agents: { list: () => [], resume: async ({ sessionId }) => (calls.push(sessionId), { agent: { id: sessionId } }) },
		preset: 'lily',
		seatCwd: SEAT,
		sessionId: 'session-seat',
		log: () => {},
	});
	eq('list lag → tick returns resumed, not done yet', [await h.tick(), h.state.done, h.state.attempts], ['resumed', false, 1]);
}
{
	const calls = [];
	const h = createSeatAutoResume({
		agents: { list: () => [], resume: async () => { calls.push(1); throw new Error('boom: not ready'); } },
		preset: 'lily',
		seatCwd: SEAT,
		sessionId: 'session-seat',
		log: () => {},
	});
	eq('resume throws → reported as resume-failed, never thrown', await h.tick(), 'resume-failed');
	ok('→ lastError recorded', /not ready/.test(h.state.lastError ?? ''));
}
{
	const h = createSeatAutoResume({ agents: { list: () => [] }, preset: 'lily', seatCwd: SEAT, sessionId: 'session-seat', log: () => {} });
	eq('no agents.resume → no-agents, done', [await h.tick(), h.state.outcome, h.state.done], ['no-agents', 'no-agents', true]);
}
{
	const list = [agentAt('session-other', 'lily', OTHER)];
	const calls = [];
	const agents = {
		list: () => list,
		resume: async ({ sessionId }) => (calls.push(sessionId), list.push(agentAt(sessionId)), { agent: agentAt(sessionId) }),
	};
	const h = createSeatAutoResume({ agents, preset: 'lily', seatCwd: SEAT, sessionId: 'session-seat', log: () => {} });
	eq('a live lily at the WRONG cwd does not count → resumes the seat', await h.tick(), 'live');
	eq('→ the pinned seat id was resumed, not the decoy', [calls, h.state.outcome], [['session-seat'], 'resumed']);
}
{
	const calls = [];
	const agents = { list: () => [], resume: async () => { calls.push(1); throw new Error('no'); } };
	const h = createSeatAutoResume({ agents, preset: 'lily', seatCwd: SEAT, sessionId: 'session-seat', attemptEveryMs: 100000, log: () => {} });
	eq('first tick tries', await h.tick(), 'resume-failed');
	eq('second tick is throttled (attemptEveryMs) → pending, no second resume', [await h.tick(), calls.length], ['pending', 1]);
}

// ── loop: start/stop, retry, timeout ─────────────────────────────────────────────────────
group('loop — retries, stops when live, gives up at the window, stop()');
{
	let n = 0;
	const list = [];
	const logs = [];
	const agents = {
		list: () => [...list],
		resume: async ({ sessionId }) => {
			n += 1;
			if (n < 3) throw new Error(`not ready ${n}`);
			list.push(agentAt(sessionId));
			return { agent: agentAt(sessionId) };
		},
	};
	const h = createSeatAutoResume({ agents, preset: 'lily', seatCwd: SEAT, sessionId: 'session-seat', pollMs: 5, attemptEveryMs: 0, windowMs: 5000, log: (l) => logs.push(l) });
	const t0 = Date.now();
	h.start();
	await h.whenDone();
	eq('fails twice, succeeds on the third attempt → outcome resumed', [h.outcome, n], ['resumed', 3]);
	ok('retries were logged', logs.some((l) => l.startsWith('seat auto-resume: resume failed')) && logs.some((l) => l.includes('seat live after resume')));
	ok('finished quickly (no window wait)', Date.now() - t0 < 2000);
}
{
	let n = 0;
	const logs = [];
	const agents = { list: () => [], resume: async () => { n += 1; throw new Error('still cold'); } };
	const h = createSeatAutoResume({ agents, preset: 'lily', seatCwd: SEAT, sessionId: 'session-seat', pollMs: 5, attemptEveryMs: 0, windowMs: 45, log: (l) => logs.push(l) });
	h.start();
	await h.whenDone();
	eq('always failing → gives up at the window (timeout)', [h.outcome, h.state.done], ['timeout', true]);
	ok('gave-up is logged with the attempt count', logs.some((l) => /gave up after \d+ms/.test(l) && /attempts=\d+/.test(l)));
	ok('several attempts were made before giving up', n >= 2);
}
{
	let n = 0;
	const agents = { list: () => [], resume: async () => { n += 1; throw new Error('cold'); } };
	const h = createSeatAutoResume({ agents, preset: 'lily', seatCwd: SEAT, sessionId: 'session-seat', pollMs: 5, attemptEveryMs: 0, windowMs: 0, log: () => {} });
	h.start();
	await sleep(40);
	h.stop();
	const at = n;
	await sleep(40);
	eq('stop() cancels the loop — attempts stop growing, outcome not set', [n, at, h.state.done], [at, at, false]);
}
{
	const logs = [];
	const h = createSeatAutoResume({ agents: { list: () => [] }, preset: 'lily', seatCwd: SEAT, sessionId: 'session-seat', pollMs: 5, windowMs: 1000, log: (l) => logs.push(l) });
	h.start();
	await h.whenDone();
	eq('missing resume support stops immediately with no-agents', [h.outcome, h.state.attempts], ['no-agents', 0]);
}
{
	// start() twice is idempotent (no duplicate loops): one resume per attempt, not two loops.
	let n = 0;
	const list = [];
	const agents = {
		list: () => [...list],
		resume: async ({ sessionId }) => {
			n += 1;
			if (n === 1) throw new Error('not ready');
			list.push(agentAt(sessionId));
			return { agent: agentAt(sessionId) };
		},
	};
	const h = createSeatAutoResume({ agents, preset: 'lily', seatCwd: SEAT, sessionId: 'session-seat', pollMs: 5, attemptEveryMs: 0, windowMs: 2000, log: () => {} });
	h.start();
	h.start();
	h.start();
	await h.whenDone();
	eq('start() is idempotent — exactly two attempts total', [h.outcome, n], ['resumed', 2]);
}

// ── the belt: resolveAgent with a pinned sessionId ────────────────────────────────────────
group('resolveAgent — pinned sessionId belt (WO-20261225-23)');
{
	let resumed = 0;
	const agents = {
		list: () => [agentAt('session-seat')],
		get: () => null, // the pinned pre-restart id is cold
		resume: async () => (resumed += 1),
	};
	const r = await resolveAgent({ agents, preset: 'lily', sessionId: 'session-old', seatCwd: SEAT });
	eq('pinned id cold + a live seat at the same cwd → use the live seat, no resume', [r.agent?.session?.header?.id, r.reason, resumed], ['session-seat', 'live seat session', 0]);
}
{
	const resumed = [];
	const agents = {
		list: () => [agentAt('session-other', 'lily', OTHER)],
		get: () => null,
		resume: async ({ sessionId }) => (resumed.push(sessionId), { agent: { id: sessionId } }),
	};
	const r = await resolveAgent({ agents, preset: 'lily', sessionId: 'session-old', seatCwd: SEAT });
	eq('pinned id cold + only a wrong-cwd live session → resume the pinned seat', [r.reason, resumed], ['resumed session', ['session-old']]);
}
{
	const resumed = [];
	const agents = { get: () => null, resume: async ({ sessionId }) => (resumed.push(sessionId), { agent: { id: sessionId } }) };
	const r = await resolveAgent({ agents, preset: 'lily', sessionId: 's9' });
	eq('pinned id cold, no list() → resumes it (unchanged behavior)', [r.reason, resumed], ['resumed session', ['s9']]);
}
{
	const agents = { list: () => [agentAt('session-seat')], get: (id) => (id === 'session-seat' ? agentAt('session-seat') : null), resume: async () => { throw new Error('should not resume'); } };
	const r = await resolveAgent({ agents, preset: 'lily', sessionId: 'session-seat', seatCwd: SEAT });
	eq('pinned id live → live session, no resume', [r.reason, r.agent?.session?.header?.id], ['live session', 'session-seat']);
}

// ── normalizeConfig wiring ────────────────────────────────────────────────────────────────
group('normalizeConfig — sessionIdOverride + autoResume settings');
{
	const s = normalizeConfig({ sessionIdOverride: 'session-6aede46b', autoResume: true, agents: { lily: { preset: 'lily', seatCwd: SEAT } } });
	eq('override applied to the sole agent as sessionId', [s.sessionIdOverride, s.agents.lily.sessionId], ['session-6aede46b', 'session-6aede46b']);
	eq('autoResume enabled with defaults', [s.autoResume.enabled, s.autoResume.pollMs, s.autoResume.attemptEveryMs, s.autoResume.windowMs], [true, 2000, 5000, 180000]);
}
{
	const s = normalizeConfig({ sessionIdOverride: 'sid', agents: { lily: { preset: 'lily', sessionId: 'own' } } });
	eq('an explicit per-agent sessionId wins over the override', s.agents.lily.sessionId, 'own');
}
{
	const s = normalizeConfig({ agents: { lily: { preset: 'lily' } } });
	eq('no override → autoResume off, sessionId null', [s.sessionIdOverride, s.autoResume.enabled, s.agents.lily.sessionId], [null, false, null]);
}
{
	const s = normalizeConfig({ sessionIdOverride: 'sid', autoResume: false, agents: { lily: { preset: 'lily' } } });
	eq('autoResume:false opts out but the belt still has the override', [s.agents.lily.sessionId, s.autoResume.enabled], ['sid', false]);
}
{
	const s = normalizeConfig({ sessionIdOverride: 'sid', agents: { lily: { preset: 'lily' }, other: { preset: 'standard' } } });
	eq('multi-agent without self → override not guessed onto an agent', [s.agents.lily.sessionId, s.agents.other.sessionId], [null, null]);
}
{
	const s = normalizeConfig({ sessionIdOverride: 'sid', self: 'lily', agents: { lily: { preset: 'lily' }, other: { preset: 'standard' } } });
	eq('multi-agent with self → override lands on self only', [s.agents.lily.sessionId, s.agents.other.sessionId], ['sid', null]);
}
{
	const s = normalizeConfig({ sessionIdOverride: 'sid', autoResumePollMs: 500, autoResumeAttemptEveryMs: 1000, autoResumeWindowMs: 60000, agents: { lily: { preset: 'lily' } } });
	eq('custom tuning is honored', [s.autoResume.pollMs, s.autoResume.attemptEveryMs, s.autoResume.windowMs], [500, 1000, 60000]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
