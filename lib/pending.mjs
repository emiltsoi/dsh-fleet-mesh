// dsh-fleet-mesh — pending-reply marker, sender side (WO-20261215-2; parity with hermes-mesh 0.1.32).
//
// §Pending-Reply: after sending a peer a `reply=yes` message, send nothing further to that peer
// until their reply arrives. This module is the instrument: one entry per pending outbound
// message id, set when a `reply=yes` message is delivered (or its delivery is unconfirmed),
// cleared when an answer arrives by `ref`, on `reply=end` from that peer, or by an explicit
// recorded override reason (append-only). No TTL decay. Warns only — it NEVER refuses a send.
//
// Three-valued view for every `mesh_send` response (computed PRE-send, so a reply=yes never
// answers "pending" because of itself):
//   clear   — ledger read cleanly; no live entry for this peer
//   pending — {state, peer, count, oldest:{id,sent_at,age_s}, note}
//   unknown — {state, peer, note} — an unreadable/corrupt ledger, or a missing ledger while write
//             failures are on record. A failed check NEVER renders clear.
//
// DSH storage: `<dirname(receiptsFile)>/pending-replies.json` by default (config:
// `pendingRepliesFile`) — beside receipts.jsonl, the DSH equivalent of hermes's
// `<profile>/mesh-pending-replies.json`. Append-only `overrides[]`; `pending[]` is the live set.
// Durable write-failure marker: `<stem>.write-failures.json` beside the ledger. A dedicated
// `.lock` file (exclusive create, stale after 10 s) serialises writers across processes; writes
// are atomic (tmp + fsync + replace). The shapes mirror hermes's ledger so a reader of either
// file can read the other.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const PENDING_STATE_VERSION = 1;
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;

function blankState() {
	return { version: PENDING_STATE_VERSION, pending: [], overrides: [] };
}

function failureMarkerFor(file) {
	return /\.json$/i.test(file) ? file.replace(/\.json$/i, '.write-failures.json') : `${file}.write-failures.json`;
}

export class PendingReplyStore {
	constructor(file, { failureMarkerFile = null, now = () => Date.now(), logger = () => {} } = {}) {
		this.file = file;
		this.failureMarkerFile = failureMarkerFile ?? failureMarkerFor(file);
		this.now = now;
		this.logger = logger;
		this.memFailures = 0;
		this.memLastFailureAt = 0;
	}

	nowSec() {
		return this.now() / 1000;
	}

	// -- failure accounting (LOUD — a write failure must never be swallowed) ------------------
	durableFailures() {
		try {
			const data = JSON.parse(readFileSync(this.failureMarkerFile, 'utf8'));
			return { count: Number(data?.count) || 0, lastAt: Number(data?.last_at) || 0 };
		} catch {
			return { count: 0, lastAt: 0 };
		}
	}

	failures() {
		const d = this.durableFailures();
		return { count: Math.max(d.count, this.memFailures), lastAt: Math.max(d.lastAt, this.memLastFailureAt) };
	}

	noteWriteFailure(where) {
		this.memFailures += 1;
		this.memLastFailureAt = this.now();
		this.logger(
			`pending-reply marker write FAILED (${where}) — the §Pending-Reply obligation this call was recording is NOT on file`,
		);
		const cur = this.failures();
		try {
			mkdirSync(dirname(this.failureMarkerFile), { recursive: true });
			writeFileSyncAtomic(this.failureMarkerFile, JSON.stringify({ count: cur.count, last_at: cur.lastAt }));
		} catch {
			/* the in-memory floor stands for the life of the process */
		}
	}

	clearWriteFailures() {
		try {
			unlinkSync(this.failureMarkerFile);
		} catch (error) {
			if (error?.code !== 'ENOENT') return { ok: false, error: `could not clear durable failure marker: ${error?.message ?? error}` };
		}
		this.memFailures = 0;
		this.memLastFailureAt = 0;
		return { ok: true };
	}

	// -- state IO ------------------------------------------------------------------------------
	/** (state, error, missing): blank+missing on ENOENT, null+reason on unreadable/corrupt. */
	load() {
		let raw;
		try {
			raw = readFileSync(this.file, 'utf8');
		} catch (error) {
			if (error?.code === 'ENOENT') return { state: blankState(), error: null, missing: true };
			return { state: null, error: `ledger unreadable: ${error?.message ?? error}`, missing: false };
		}
		let state;
		try {
			state = JSON.parse(raw);
		} catch (error) {
			return { state: null, error: `ledger corrupt: ${error?.message ?? error}`, missing: false };
		}
		if (!state || typeof state !== 'object' || Array.isArray(state) || !Array.isArray(state.pending)) {
			return { state: null, error: 'ledger corrupt: unexpected shape', missing: false };
		}
		if (!Array.isArray(state.overrides)) state.overrides = [];
		return { state, error: null, missing: false };
	}

	writeState(state, where) {
		try {
			writeFileSyncAtomic(this.file, JSON.stringify(state));
			return true;
		} catch (error) {
			this.noteWriteFailure(`${where}: ${error?.message ?? error}`);
			return false;
		}
	}

	quarantineCorrupt() {
		try {
			renameSync(this.file, `${this.file}.corrupt`);
		} catch {
			/* nothing to move, or already gone */
		}
	}

	loadForWrite() {
		const { state, error } = this.load();
		if (state === null) {
			this.logger(`pending-reply ledger corrupt (${error}) — quarantining and starting fresh`);
			this.quarantineCorrupt();
			return blankState();
		}
		return state;
	}

	/** Exclusive lock file beside the ledger. Returns a release function. */
	async acquireLock() {
		const lockPath = `${this.file}.lock`;
		mkdirSync(dirname(lockPath), { recursive: true });
		const deadline = Date.now() + LOCK_WAIT_MS;
		for (;;) {
			try {
				const fd = openSync(lockPath, 'wx');
				closeSync(fd);
				return () => {
					try {
						unlinkSync(lockPath);
					} catch {
						/* already released */
					}
				};
			} catch (error) {
				if (error?.code !== 'EEXIST') throw error;
				try {
					if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
						unlinkSync(lockPath);
						continue;
					}
				} catch {
					continue;
				}
				if (Date.now() >= deadline) throw new Error('pending-reply ledger lock timeout');
				await sleep(15);
			}
		}
	}

	// -- check — the three-valued pre-send view ------------------------------------------------
	check(peer) {
		const peerS = String(peer ?? '').trim().toLowerCase();
		const { state, error, missing } = this.load();
		if (state === null) {
			return {
				state: 'unknown',
				peer: peerS,
				note: `pending-reply check failed: ${error} — this is NOT a clear`,
			};
		}
		const entries = state.pending.filter((e) => e && typeof e === 'object' && String(e.peer ?? '').toLowerCase() === peerS);
		if (entries.length === 0) {
			const fail = this.failures();
			if (missing && fail.count > 0) {
				return {
					state: 'unknown',
					peer: peerS,
					note: 'pending-reply ledger missing while write failures are on record — absence is not evidence of clear',
				};
			}
			return { state: 'clear', peer: peerS };
		}
		const now = this.nowSec();
		let oldest = entries[0];
		for (const e of entries) {
			if ((Number(e.sent_at) || 0) < (Number(oldest.sent_at) || 0)) oldest = e;
		}
		const sentAt = Number(oldest.sent_at) || 0;
		const ageS = Math.round(Math.max(0, now - sentAt) * 10) / 10;
		return {
			state: 'pending',
			peer: peerS,
			count: entries.length,
			oldest: { id: oldest.id ?? null, sent_at: sentAt, age_s: ageS },
			note:
				`you have an unanswered reply=yes to ${peerS} (id ${oldest.id}, ${Math.trunc(ageS)}s ago) — ` +
				'§Pending-Reply: send nothing further until it arrives; an inbound reply with that ref, reply=end, ' +
				'or an explicit override_pending clears it',
		};
	}

	// -- helpers for mutating ops --------------------------------------------------------------
	async withWrite(fn, where) {
		let release;
		try {
			release = await this.acquireLock();
			const state = this.loadForWrite();
			return fn(state);
		} catch (error) {
			this.noteWriteFailure(`${where}: ${error?.message ?? error}`);
			return null;
		} finally {
			if (release) release();
		}
	}

	// -- SET -----------------------------------------------------------------------------------
	/** Record a delivered (or unconfirmed) reply=yes as a pending obligation. */
	async noteSent(id, peer, { action = '', thread = null } = {}) {
		if (!id || !peer) return false;
		const peerS = String(peer).trim().toLowerCase();
		const result = await this.withWrite((state) => {
			const pending = state.pending;
			if (pending.some((e) => e && typeof e === 'object' && e.id === String(id))) return true;
			pending.push({
				id: String(id),
				peer: peerS,
				action: String(action || ''),
				thread: thread ? String(thread) : null,
				sent_at: this.nowSec(),
			});
			return this.writeState(state, 'note_sent');
		}, 'note_sent');
		return result === true;
	}

	// -- CLEAR ---------------------------------------------------------------------------------
	async clearWhere(predicate, where) {
		const result = await this.withWrite((state) => {
			const before = state.pending;
			const kept = before.filter((e) => !(e && typeof e === 'object' && predicate(e)));
			const cleared = before.length - kept.length;
			if (!cleared) return 0;
			state.pending = kept;
			return this.writeState(state, where) ? cleared : 0;
		}, where);
		return result ?? 0;
	}

	/** An inbound message whose ref == a pending id clears it, whatever its reply value. */
	async clearByRef(ref, { sender = null } = {}) {
		if (!ref) return 0;
		const senderS = sender ? String(sender).trim().toLowerCase() : null;
		return this.clearWhere((e) => {
			if (e.id !== ref) return false;
			if (senderS !== null && String(e.peer ?? '').toLowerCase() !== senderS) return false;
			return true;
		}, 'clear_by_ref');
	}

	/** `reply=end` from peer closes the obligation to that peer. */
	async clearForPeer(peer) {
		if (!peer) return 0;
		const peerS = String(peer).trim().toLowerCase();
		return this.clearWhere((e) => String(e.peer ?? '').toLowerCase() === peerS, 'clear_for_peer');
	}

	/** Recorded explicit override: append the record, clear that peer's entries. */
	async applyOverride(peer, reason) {
		if (!peer || typeof reason !== 'string' || reason.trim() === '') return { overridden: false, cleared: 0 };
		const peerS = String(peer).trim().toLowerCase();
		const result = await this.withWrite((state) => {
			const before = state.pending;
			const kept = before.filter((e) => !(e && typeof e === 'object' && String(e.peer ?? '').toLowerCase() === peerS));
			const clearedIds = before
				.filter((e) => e && typeof e === 'object' && String(e.peer ?? '').toLowerCase() === peerS)
				.map((e) => e.id);
			const cleared = clearedIds.length;
			state.pending = kept;
			state.overrides.push({ peer: peerS, at: this.nowSec(), reason: reason.trim(), cleared: clearedIds });
			const ok = this.writeState(state, 'apply_override');
			return { overridden: Boolean(ok), cleared };
		}, 'apply_override');
		return result ?? { overridden: false, cleared: 0 };
	}
}

/** Atomic file write: mkdir + tmp (pid/uuid) + fsync + rename. Throws on any I/O failure. */
export function writeFileSyncAtomic(file, data) {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
	const fd = openSync(tmp, 'w');
	try {
		writeSync(fd, data);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, file);
}
