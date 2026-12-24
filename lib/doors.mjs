// dsh-fleet-mesh — sessions/1 doors, sender side (WO-20261222-1 Part A; parity with hermes-mesh 0.1.35).
//
// DSH is a SINGLE-SEAT substrate: one listener serves an `agents:` map, and each agent's inbound
// envelope lands in the one live session resolved by effective preset + seatCwd (deliver.mjs).
// There is no hermes `session_map` of named chat rooms, so this seat emits NO `doors` key on its
// receipt/1 `latest` answer (SPEC §A6: a substrate without Part A advert shows no doors, and a
// sender must not refuse on absence). What DSH DOES implement is the sender and display half:
//
//   * `doorRefusal(agent, session, answer)` — the FIRST pre-send refusal. A peer whose `latest`
//     answer carries a non-empty `doors` roster must be addressed by name: no `session` →
//     `door_required`; an unknown name → `unknown_door`; `session="main"` is always legal.
//     An absent roster, a doorless answer, an `unknown` answer, or a malformed roster never
//     refuses (skew must not block).
//   * `doorlessView(agent, answer)` — the read-only `mesh_sessions(agent)` shape:
//     `{agent, answer, doors, doorless}` with doorless true / false / null.
//   * `validateDoorToken(value)` — the envelope name grammar (`[A-Za-z0-9_.:-]{1,128}`), shared
//     with envelope.mjs — door names are case-exact and `main` (lowercase) is reserved.
//
// The roster is echoed verbatim in a refusal; the hint is a question with ready answers:
//   session="work" · session="review" · session="main" (the default room)
// The reply side is the sender's own choice: Part A §A3 says a reply copies the request's
// `from_session` into its own `session`. On DSH that means the agent reads `[from_session:<name>]`
// in the delivered prompt (deliver.mjs renderPrompt) and calls `mesh_send({..., session: <name>})`;
// the token travels in the envelope and any hermes peer routes it through its own session_map.
import { NAME_RE } from './envelope.mjs';

export const MAIN_DOOR = 'main';
export const DOOR_NAME_RE = NAME_RE;

/** True for a legal envelope-token / door name (case-exact, 1..128 of [A-Za-z0-9_.:-]). */
export function validateDoorToken(value) {
	return typeof value === 'string' && DOOR_NAME_RE.test(value);
}

/** Door names present in a peer's `doors` roster (only entries with a string name count). */
export function doorNames(answer) {
	const doors = answer && typeof answer === 'object' ? answer.doors : null;
	if (!Array.isArray(doors)) return [];
	return doors.filter((d) => d && typeof d === 'object' && typeof d.name === 'string').map((d) => d.name);
}

/**
 * sessions/1 §A2 (D1) — the door check, the FIRST pre-send refusal.
 *
 * Only a PRESENT answer (`state` or `absent`) with a non-empty roster refuses. `main` is always
 * legal and is never looked up in the roster. `session == null` is the unnamed send.
 *
 * @returns null when the send may proceed, else the refusal object:
 *   { error, session?, target_agent, nothing_sent:true, doors, hint }
 */
export function doorRefusal(agent, session, answer) {
	if (!answer || typeof answer !== 'object') return null;
	if (answer.answer !== 'state' && answer.answer !== 'absent') return null;
	const doors = Array.isArray(answer.doors) ? answer.doors : [];
	if (doors.length === 0) return null;
	const names = doorNames(answer);
	if (names.length === 0) return null; // a roster with no usable name is not a roster
	if (session === MAIN_DOOR || names.includes(session)) return null;
	const calls = names
		.filter((n) => n !== MAIN_DOOR)
		.map((n) => `session="${n}"`)
		.join(' · ');
	const hint = calls ? `${calls} · session="main" (the default room)` : 'session="main" (the default room)';
	const refusal = {
		error: session == null ? 'door_required' : 'unknown_door',
		...(session == null ? {} : { session }),
		target_agent: String(agent),
		nothing_sent: true,
		doors,
		hint,
	};
	return refusal;
}

/**
 * sessions/1 §A4 — the `mesh_sessions(agent)` read-only peek result from a receipt answer.
 *
 *   present answer (`state` | `absent`) → doors = its roster (or []), doorless = !roster.length
 *   anything else (`unknown`, unreachable) → doors [], doorless null, error when one is known
 *
 * An `unknown` answer carrying doors reports doors [] and doorless null: the peek never claims a
 * roster from an unread answer.
 */
export function doorlessView(agent, answer) {
	const state = answer && typeof answer === 'object' && typeof answer.answer === 'string' ? answer.answer : 'unknown';
	const present = state === 'state' || state === 'absent';
	const roster = present && Array.isArray(answer?.doors) ? answer.doors : [];
	const result = { agent: String(agent), answer: state };
	if (present) {
		result.doors = roster;
		result.doorless = roster.length === 0;
	} else {
		result.doors = [];
		result.doorless = null;
		const err = answer && typeof answer === 'object' ? answer.error ?? answer.reason : null;
		// The contract says the unknown/unreachable shape carries an error; a peer that answers
		// `unknown` without a reason still gets a truthful generic one.
		result.error = err ? String(err) : 'answer unknown or peer unreachable';
	}
	return result;
}
