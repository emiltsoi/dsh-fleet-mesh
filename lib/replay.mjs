// dsh-fleet-mesh — replay window, ported from mesh_core/replay.py (mesh-peer-registry PR #4,
// merge 04c9e73, review finding 9).
//
// The Python original was rebuilt in PR #4 because it used wall-clock time, was not
// thread-safe, expired in O(N) per call, had a max_size+1 off-by-one, and lacked an
// atomic check-and-add. The JavaScript twin keeps every property that translates:
//
//   * MONOTONIC clock (performance.now()), so a wall-clock jump — or W32Time being
//     stopped on this rack — cannot expire or extend the window. Tests inject `now`.
//   * bounded in BOTH TTL and size: expired entries are popped oldest-first in O(1)
//     amortised, and `maxSize` is enforced after the insert (no max_size+1 window).
//   * `checkAndAdd(id)` is the atomic replay test: true = already seen (a replay),
//     false = newly recorded. Node's single event loop gives this atomicity for free;
//     there is no await between the test and the insert.
//   * `maxSize <= 0` records nothing (an explicit "off"), not one unbounded slot.
//
// Used by the registry replay guard (X-Mesh-Nonce, strict mode) and available to any
// caller that needs a bounded replay memory.
export class ReplayWindow {
	/**
	 * @param {object} [options]
	 * @param {number} [options.ttlMs=120000]  entry lifetime (ms of monotonic time)
	 * @param {number} [options.maxSize=20000] hard cap on remembered entries
	 * @param {() => number} [options.now]      monotonic clock (ms); injectable for tests
	 */
	constructor({ ttlMs = 120_000, maxSize = 20_000, now = () => performance.now() } = {}) {
		this.ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : 120_000;
		this.maxSize = Number.isFinite(maxSize) ? Math.max(0, Math.floor(maxSize)) : 20_000;
		this._now = typeof now === 'function' ? now : () => performance.now();
		this._seen = new Map(); // insertion order = time order (monotonic clock)
	}

	_expireLocked(now) {
		// Oldest-first: entries are inserted in non-decreasing time order.
		while (this._seen.size > 0) {
			const [oldest, ts] = this._seen.entries().next().value;
			if (now - ts > this.ttlMs) this._seen.delete(oldest);
			else break;
		}
		while (this._seen.size > this.maxSize) {
			this._seen.delete(this._seen.keys().next().value);
		}
	}

	_recordLocked(id, now) {
		if (this.maxSize <= 0) {
			this._seen.clear();
			return;
		}
		// Re-insert so a refreshed id moves to the newest end (Map preserves insertion order).
		this._seen.delete(id);
		this._seen.set(id, now);
		while (this._seen.size > this.maxSize) {
			this._seen.delete(this._seen.keys().next().value);
		}
	}

	/** Whether `id` is currently recorded (expired entries are evicted first). */
	has(id) {
		if (!id) return false;
		const now = this._now();
		this._expireLocked(now);
		return this._seen.has(id);
	}

	/** Record `id` at the current monotonic time. */
	add(id) {
		if (!id) return;
		const now = this._now();
		this._expireLocked(now);
		this._recordLocked(id, now);
	}

	/**
	 * Atomic replay test + record.
	 * @returns {boolean} true when `id` was already seen within the window (a replay),
	 *   false when it was new and has now been recorded.
	 */
	checkAndAdd(id) {
		if (!id) return false;
		const now = this._now();
		this._expireLocked(now);
		if (this._seen.has(id)) return true;
		this._recordLocked(id, now);
		return false;
	}

	/** Un-record an id (e.g. a delivery that could not be handed onward). */
	discard(id) {
		this._seen.delete(id);
	}

	clear() {
		this._seen.clear();
	}

	get size() {
		return this._seen.size;
	}
}

export default ReplayWindow;
