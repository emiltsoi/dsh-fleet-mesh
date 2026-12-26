// dsh-fleet-mesh — seat auto-resume after a host restart (WO-20261225-23, D2).
//
// After a reboot DSH loads its plugins and the mesh listener starts, but NO session is live
// until someone opens it. Mesh and Telegram traffic can only reach a live seat: a cold host
// answers 503 `unreachable — no live session with effective preset "lily"`, and a DM sent during
// that window is dropped. This supervisor runs inside the plugin at apply(): it polls
// agents.list() and, while no live session matches the seat's effective preset (and seat cwd),
// calls `agents.resume({ sessionId })` for the canonical seat. It stops once the seat is live.
//
// It is deliberately narrow:
//   * the seat is identified by the EFFECTIVE preset (agent-preset/selected) — never the
//     creation header — plus seatCwd when configured (the same discriminator resolveAgent uses);
//   * the resume target is an explicit sessionId, never guessed;
//   * resume attempts are throttled (attemptEveryMs) and the whole thing gives up after
//     windowMs (0 = never give up), so a host without the session can't spin forever;
//   * it never throws out of a timer; every failure is logged and retried.
import { effectivePresetOf, normalizeCwd } from './deliver.mjs';

/**
 * The live seat agent matching preset (+ seatCwd when given), or null.
 * Exported for tests and for the health snapshot wording.
 */
export function findLiveSeat({ agents, preset, seatCwd = null }) {
	if (!agents || typeof agents.list !== 'function') return null;
	let list;
	try {
		list = agents.list();
	} catch {
		return null;
	}
	if (!Array.isArray(list)) return null;
	const matches = list.filter((agent) => effectivePresetOf(agent) === preset);
	if (matches.length === 0) return null;
	const wanted = normalizeCwd(seatCwd);
	if (!wanted) return matches[0];
	return matches.find((agent) => normalizeCwd(agent?.session?.header?.cwd) === wanted) ?? null;
}

/**
 * Create the seat auto-resume supervisor.
 *
 * @param {object} opts
 * @param {object} opts.agents            ctx.agents (list/resume)
 * @param {string} opts.preset            effective preset of the seat ("lily")
 * @param {string|null} [opts.seatCwd]    seat working directory discriminator
 * @param {string} opts.sessionId         canonical session id to resume
 * @param {number} [opts.pollMs=2000]     how often to check agents.list()
 * @param {number} [opts.attemptEveryMs=5000] minimum gap between agents.resume() attempts
 * @param {number} [opts.windowMs=180000] how long to keep trying (0 = no limit)
 * @param {(line:string)=>void} [opts.log]
 * @param {()=>number} [opts.now]
 */
export function createSeatAutoResume({
	agents,
	preset,
	seatCwd = null,
	sessionId = null,
	pollMs = 2000,
	attemptEveryMs = 5000,
	windowMs = 180000,
	log = () => {},
	now = () => Date.now(),
	setTimeoutImpl = setTimeout,
	clearTimeoutImpl = clearTimeout,
} = {}) {
	const state = {
		startedAt: null,
		attempts: 0,
		lastAttemptAt: null,
		lastError: null,
		done: false,
		outcome: null, // 'live' | 'resumed' | 'timeout' | 'no-agents'
	};
	let timer = null;
	let ticking = false;
	let stopped = false;
	let resolveDone = null;
	const done = new Promise((resolve) => {
		resolveDone = resolve;
	});

	function finish(outcome, message) {
		if (state.done) return;
		state.done = true;
		state.outcome = outcome;
		log(`${message} (attempts=${state.attempts})`);
		resolveDone?.(outcome);
	}

	/** One poll. Exposed so tests can drive it directly without timers. */
	async function tick() {
		if (state.done || stopped) return 'stopped';
		if (state.startedAt === null) state.startedAt = now();

		const live = findLiveSeat({ agents, preset, seatCwd });
		if (live) {
			finish('live', `seat auto-resume: live ${live?.session?.header?.id ?? '(id unknown)'} — nothing to do`);
			return 'live';
		}
		if (!agents || typeof agents.resume !== 'function' || !sessionId) {
			finish('no-agents', 'seat auto-resume: agents.resume unavailable or no sessionId — cannot resume');
			return 'no-agents';
		}
		if (state.lastAttemptAt === null || now() - state.lastAttemptAt >= attemptEveryMs) {
			state.lastAttemptAt = now();
			state.attempts += 1;
			try {
				const handle = await agents.resume({ sessionId });
				const resumedId = handle?.agent?.session?.header?.id ?? handle?.agent?.id ?? handle?.session?.header?.id ?? sessionId;
				state.lastError = null;
				log(`seat auto-resume: resume(${sessionId}) -> ${resumedId} (attempt ${state.attempts})`);
				if (findLiveSeat({ agents, preset, seatCwd })) {
					finish('resumed', 'seat auto-resume: seat live after resume');
					return 'live';
				}
				return 'resumed';
			} catch (error) {
				state.lastError = String(error?.message ?? error);
				log(`seat auto-resume: resume failed (attempt ${state.attempts}): ${state.lastError}`);
				return 'resume-failed';
			}
		}
		return 'pending';
	}

	async function step() {
		if (stopped || state.done) return;
		await tick();
		if (stopped || state.done) return;
		const elapsed = now() - (state.startedAt ?? now());
		if (windowMs > 0 && elapsed >= windowMs) {
			finish('timeout', `seat auto-resume: gave up after ${elapsed}ms — seat still not live`);
			return;
		}
		schedule(pollMs);
	}

	function kick() {
		if (stopped || state.done || ticking) return;
		ticking = true;
		Promise.resolve(step())
			.catch((error) => log(`seat auto-resume: unexpected error: ${error?.message ?? error}`))
			.finally(() => {
				ticking = false;
			});
	}

	function schedule(delay) {
		// NB: called from inside step() while `ticking` is true — so it must not test ticking.
		if (stopped || state.done || timer) return;
		timer = setTimeoutImpl(() => {
			timer = null;
			kick();
		}, delay);
	}

	function start() {
		if (stopped || state.done || timer || ticking) return;
		kick();
	}

	function stop() {
		stopped = true;
		if (timer) {
			try {
				clearTimeoutImpl(timer);
			} catch {
				/* already gone */
			}
			timer = null;
		}
		resolveDone?.(state.outcome);
	}

	return {
		start,
		stop,
		tick,
		get state() {
			return { ...state };
		},
		get done() {
			return state.done;
		},
		get outcome() {
			return state.outcome;
		},
		whenDone: () => done,
	};
}
