// dsh-fleet-mesh — inbound coalescing (A2A Volume): the backpressure the transport never had.
//
// Parity with hermes-mesh 0.1.29 + archive-locator 0.1.30 (`hermes_mesh/coalesce.py`). Two rules,
// both applied at the RECEIVER, because the receiver is the only party that can say what a turn
// is worth:
//
//   1. COALESCE — non-urgent traffic from one peer (`action:info`, `reply:no`/empty) waits on
//      disk and arrives as ONE turn carrying all of it, once the OLDEST pending item is older
//      than `window_seconds` (checked every `sweep_seconds` tick, default 30 s). The trigger is
//      the oldest item's age, not a stretch of quiet: a steadily-talking peer is still flushed
//      roughly every tick — the window bounds the wait, it does not require silence.
//   2. NEVER DELAY URGENT — an envelope that asks for action (`action:do`, or any `reply:` other
//      than "no") flushes that peer's pending digest first, then arrives immediately. Order is
//      preserved: the digest is always older than the urgent message that triggered it.
//
// Nothing is dropped. Pending items live in a per-peer JSONL file under the seat's mesh state dir
// (DSH default: `<dirname(receiptsFile)>/pending/<target-agent>/<encoded-peer>.<sha1-8>.jsonl`;
// config `coalesce.dir`), so a restart loses nothing. Every digest carries the path + byte range
// of the full text for a truncated item, so a preview can be read in full.
//
// This module is PURE storage/composition, mirroring hermes's Coalescer. The delivery half (which
// agent method, receipt rows, archive retry/lost bound) lives in lib/index.js and uses this API:
//   add → pending → due → archiveBatch → buildDigest → take
// `archiveBatch()` is a COPY, never a move: a failed write loses nothing and the digest can still
// go out with `full_text=unavailable`; the pending rows stay on disk for the retry.
//
// Archive layout: `.<root>/.delivered/<stem>.jsonl` — its own directory, never beside queues. A
// sibling name is not safe: `foo.delivered` is a valid sender, and its pending queue would land
// on `foo`'s archive. No peer name may contain a path separator, so a directory cannot collide.
//
// Archive locator (`full_text=<path> offset=<n> length=<n> sha=<sha256>`): a pin names a byte
// RANGE, not a file. The live archive keeps growing and rotates away; `resolveArchiveLocator`
// maps a pin to `resolved` | `expired` | `unpinned` | `broken` — never raising, never returning
// a partial batch.
import { createHash } from 'node:crypto';
import {
	appendFileSync,
	closeSync,
	existsSync,
	fsyncSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const DEFAULT_WINDOW_SECONDS = 600; // informational traffic waits for company (hermes default)
export const DEFAULT_MAX_ITEMS = 25; // a digest never grows past this; the rest stays on disk
export const DEFAULT_PREVIEW_CHARS = 700; // per item in the digest body
export const DEFAULT_SWEEP_SECONDS = 30; // the flush-loop tick

export const ARCHIVE_MAX_BYTES = 16 * 1024 * 1024; // rotate the live archive once it passes this
export const ARCHIVE_MAX_AGE_SECONDS = 30 * 86400; // or once its mtime is this old
export const ARCHIVE_MAX_GENERATIONS = 3; // rotated generations kept per stem (30-day floor binds)
export const ARCHIVE_RETRY_MAX = 8; // archive-copy retries before one final full_text=lost digest

/** True when an envelope asks for something — never coalesced, and flushes its peer's digest. */
export function isUrgent(action, reply) {
	const r = String(reply ?? '').trim().toLowerCase();
	if (r !== '' && r !== 'no') return true;
	return String(action ?? '').trim().toLowerCase() === 'do';
}

/**
 * Filesystem-safe, collision-free stem for a peer name.
 *
 * Percent-encoding the RAW name is injective; a short sha1 of the raw name is appended so two
 * names that fold together on a case-insensitive host still differ (`kore` vs `Kore`). Unreserved
 * characters stay readable: `kore` → `kore.<8 hex>`.
 */
export function peerStem(peer) {
	const digest = createHash('sha1').update(String(peer), 'utf8').digest('hex').slice(0, 8);
	return `${encodeURIComponent(String(peer))}.${digest}`;
}

function sha256Hex(data) {
	return createHash('sha256').update(data).digest('hex');
}

function hhmmss(epochSeconds) {
	const n = Number(epochSeconds);
	if (!Number.isFinite(n)) return '??:??:??';
	const d = new Date(n * 1000);
	if (Number.isNaN(d.getTime())) return '??:??:??';
	return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':');
}

function stampLocal(d = new Date()) {
	const p = (x, n = 2) => String(x).padStart(n, '0');
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function validIntString(v) {
	if (typeof v === 'number') return Number.isFinite(v) && Number.isInteger(v);
	if (typeof v === 'string') return /^\d+$/.test(v.trim());
	return false;
}

/**
 * Resolve an archive locator: `{path, offset, length, sha}` (offset/length may be decimal
 * strings, as a digest reader would parse them). Returns `{outcome, rows}` where outcome is
 * `resolved` | `expired` | `unpinned` | `broken`. Never raises for a bad locator; `resolved`
 * returns the complete parsed batch or nothing (never a partial list).
 */
export function resolveArchiveLocator(locator) {
	if (!locator || typeof locator !== 'object' || Array.isArray(locator)) return { outcome: 'broken', rows: null };
	const path = locator.path;
	if (typeof path !== 'string' || path === '') return { outcome: 'broken', rows: null };
	const pinned = ['offset', 'length', 'sha'].filter((k) => Object.prototype.hasOwnProperty.call(locator, k));
	if (pinned.length === 0) return { outcome: 'unpinned', rows: null };
	if (pinned.length !== 3) return { outcome: 'broken', rows: null };
	const rawOffset = locator.offset;
	const rawLength = locator.length;
	const sha = locator.sha;
	if (!validIntString(rawOffset) || !validIntString(rawLength)) return { outcome: 'broken', rows: null };
	const offset = Number(rawOffset);
	const length = Number(rawLength);
	if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) return { outcome: 'broken', rows: null };
	if (typeof sha !== 'string' || !/^[0-9a-fA-F]{64}$/.test(sha)) return { outcome: 'broken', rows: null };
	let fd;
	try {
		fd = openSync(path, 'r');
	} catch (error) {
		if (error?.code === 'ENOENT') return { outcome: 'expired', rows: null };
		return { outcome: 'broken', rows: null };
	}
	let data;
	try {
		const st = statSync(path);
		if (!st.isFile()) return { outcome: 'broken', rows: null }; // a directory / device is a defect, not rotation
		if (offset + length > st.size) return { outcome: 'expired', rows: null };
		data = Buffer.alloc(length);
		let n = 0;
		while (n < length) {
			const got = readSync(fd, data, n, length - n, offset + n);
			if (got <= 0) break;
			n += got;
		}
		if (n !== length) return { outcome: 'expired', rows: null };
	} catch {
		return { outcome: 'broken', rows: null };
	} finally {
		try {
			closeSync(fd);
		} catch {
			/* already closed */
		}
	}
	if (sha256Hex(data) !== sha.toLowerCase()) return { outcome: 'expired', rows: null };
	let text;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(data);
	} catch {
		return { outcome: 'broken', rows: null };
	}
	try {
		const rows = [];
		for (const line of text.split(/\r?\n/)) {
			if (line.trim() === '') continue;
			const row = JSON.parse(line);
			if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('archived row is not an object');
			rows.push(row);
		}
		return { outcome: 'resolved', rows };
	} catch {
		return { outcome: 'broken', rows: null };
	}
}

export class Coalescer {
	constructor(root, { windowSeconds = DEFAULT_WINDOW_SECONDS, maxItems = DEFAULT_MAX_ITEMS, previewChars = DEFAULT_PREVIEW_CHARS, logger = null } = {}) {
		this.root = root;
		this.windowSeconds = Number(windowSeconds);
		this.maxItems = Math.trunc(Number(maxItems));
		this.previewChars = Math.trunc(Number(previewChars));
		this.logger = logger;
		mkdirSync(this.root, { recursive: true });
	}

	warn(message) {
		try {
			if (this.logger && typeof this.logger.warn === 'function') this.logger.warn(message);
			else if (typeof this.logger === 'function') this.logger(message);
		} catch {
			/* logging must never break storage */
		}
	}

	// -- storage -----------------------------------------------------------------------------
	stem(peer) {
		return peerStem(peer);
	}

	path(peer) {
		return join(this.root, `${this.stem(peer)}.jsonl`);
	}

	archivePath(peer) {
		const archDir = join(this.root, '.delivered');
		mkdirSync(archDir, { recursive: true });
		return join(archDir, `${this.stem(peer)}.jsonl`);
	}

	pendingLines(peer) {
		const file = this.path(peer);
		if (!existsSync(file)) return [];
		return readFileSync(file, 'utf8')
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line !== '');
	}

	/** Repair a crash-torn final line so the next append cannot concatenate onto a fragment. */
	mendTail(file) {
		try {
			const size = statSync(file).size;
			if (size === 0) return;
			const data = readFileSync(file);
			if (data[size - 1] === 0x0a) return;
			const cut = data.lastIndexOf(0x0a) + 1;
			const tail = data.subarray(cut);
			const fd = openSync(file, 'r+');
			try {
				let intact = false;
				try {
					JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(tail));
					intact = true;
				} catch {
					intact = false;
				}
				if (intact) {
					writeSync(fd, Buffer.from('\n'), 0, 1, size);
					this.warn(`[mesh] coalesce: kept intact final row missing its newline in ${file}`);
				} else {
					ftruncateSync(fd, cut);
					this.warn(`[mesh] coalesce: dropped torn final line in ${file}`);
				}
			} finally {
				closeSync(fd);
			}
		} catch {
			/* best-effort: a fault here must never refuse the append itself */
		}
	}

	/** Parsed pending rows for one peer. Malformed / non-object rows are skipped with a warning. */
	pending(peer) {
		const items = [];
		for (const line of this.pendingLines(peer)) {
			let row;
			try {
				row = JSON.parse(line);
			} catch {
				this.warn(`[mesh] coalesce: skipping unparsable pending line for ${peer}`);
				continue;
			}
			if (!row || typeof row !== 'object' || Array.isArray(row)) {
				this.warn(`[mesh] coalesce: skipping non-object pending row for ${peer}`);
				continue;
			}
			items.push(row);
		}
		return items;
	}

	/** Peer names with a pending queue file (archives live in `.delivered/`, so never listed). */
	peers() {
		let names = [];
		try {
			names = readdirSync(this.root, { withFileTypes: true })
				.filter((d) => d.isFile() && d.name.endsWith('.jsonl'))
				.map((d) => d.name)
				.sort();
		} catch {
			return [];
		}
		const out = [];
		for (const name of names) {
			let stem = name.slice(0, -'.jsonl'.length);
			const dot = stem.lastIndexOf('.');
			const suffix = dot >= 0 ? stem.slice(dot + 1) : '';
			if (dot >= 0 && suffix.length === 8 && /^[0-9a-f]{8}$/.test(suffix)) stem = stem.slice(0, dot);
			try {
				out.push(decodeURIComponent(stem));
			} catch {
				out.push(stem);
			}
		}
		return out;
	}

	/**
	 * Append one informational message. Returns the pending count for that peer (or -1 when the
	 * append succeeded but the recount failed — the caller must still treat it as coalesced).
	 */
	add(peer, item) {
		const row = { ...item };
		if (!Object.prototype.hasOwnProperty.call(row, 'received_at')) row.received_at = Date.now() / 1000;
		const file = this.path(peer);
		mkdirSync(this.root, { recursive: true });
		this.mendTail(file);
		appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
		try {
			return this.pending(peer).length;
		} catch {
			this.warn(`[mesh] coalesce: stored but could not recount pending for ${peer}`);
			return -1;
		}
	}

	clear(peer) {
		try {
			unlinkSync(this.path(peer));
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error;
		}
	}

	// -- flush -------------------------------------------------------------------------------
	/**
	 * Peers whose oldest pending item has waited past the window. Never raises: a peer whose
	 * oldest row has an invalid `received_at` is skipped with a warning; an Infinity/overflow
	 * stamp degrades to 0 (instantly due) rather than starving the peer forever.
	 */
	due(now = Date.now() / 1000) {
		const out = [];
		for (const peer of this.peers()) {
			try {
				const items = this.pending(peer);
				if (!items.length) continue;
				let raw = items[0].received_at;
				if (raw === undefined) raw = now;
				let oldest;
				if (typeof raw === 'number') oldest = Number.isFinite(raw) ? raw : 0;
				else if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) oldest = Number(raw);
				else if (typeof raw === 'boolean') oldest = raw ? 1 : 0;
				else throw new Error('non-numeric received_at');
				if (now - oldest >= this.windowSeconds) out.push(peer);
			} catch (error) {
				this.warn(`[mesh] coalesce: skipping peer ${peer} during due() scan (${error?.message ?? error})`);
			}
		}
		return out;
	}

	/**
	 * Return {body, taken}. Items beyond the cap stay on disk. `archived` is whether this batch's
	 * truncated rows were actually copied into `.delivered/`; `abandoned` overrides it with the
	 * loss notice (`full_text=lost`); `locator` pins the byte range this batch's copy occupies.
	 * `limit` pins the slice (used by the abandonment digest for the already-delivered rows).
	 */
	buildDigest(peer, { archived = true, limit = null, abandoned = false, locator = null } = {}) {
		const items = this.pending(peer);
		if (!items.length) return { body: null, taken: [] };
		const cap = limit === null || limit === undefined ? this.maxItems : Math.trunc(limit);
		const taken = items.slice(0, Math.max(0, cap));
		const held = items.length - taken.length;
		let span = 0;
		try {
			span = Number(taken[taken.length - 1]?.received_at) - Number(taken[0]?.received_at);
			if (!Number.isFinite(span)) span = 0;
		} catch {
			span = 0;
		}
		let over = '';
		if (span >= 3600) over = ` over ${(span / 3600).toFixed(1)}h`;
		else if (span >= 60) over = ` over ${Math.round(span / 60)}m`;
		const lines = [`${taken.length} message${taken.length === 1 ? '' : 's'} from ${peer}${over}, not asking for a reply. Read them; nothing here needs an answer.`, ''];
		let anyTruncated = false;
		const pinned = locator && ['path', 'offset', 'length', 'sha'].every((k) => locator[k] !== undefined && locator[k] !== null);
		for (let i = 0; i < taken.length; i += 1) {
			const item = taken[i];
			let body = String(item.body ?? '');
			let marker;
			if (body.length > this.previewChars) {
				anyTruncated = true;
				marker = `truncated=yes remaining_chars=${body.length - this.previewChars}`;
				if (abandoned) marker += ' full_text=lost';
				else if (archived) {
					if (pinned) marker += ` full_text=${locator.path} offset=${locator.offset} length=${locator.length} sha=${locator.sha}`;
					else marker += ` full_text=${this.archivePath(peer)}`;
				} else marker += ' full_text=unavailable';
				body = `${body.slice(0, this.previewChars).replace(/\s+$/, '')} […]`;
			} else marker = 'truncated=no';
			lines.push(`--- [${i + 1}] ${hhmmss(item.received_at)}  id=${item.id ?? '?'}  action=${item.action ?? 'info'}  ${marker}`);
			lines.push(body);
			lines.push('');
		}
		if (held > 0) lines.push(`(${held} more held on disk — ${this.path(peer)})`);
		if (anyTruncated) {
			if (abandoned) {
				lines.push(
					`(full text of truncated items lost — the archive copy failed ${ARCHIVE_RETRY_MAX} retries and is abandoned; the pending rows are taken with this digest. Stop looking.)`,
				);
			} else if (archived) {
				lines.push(`(full text of truncated items kept at ${this.archivePath(peer)})`);
			} else {
				lines.push('(full text of truncated items unavailable — the archive copy failed; the pending rows stay on disk for the retry that can archive them)');
			}
		}
		return { body: lines.join('\n'), taken };
	}

	/**
	 * Copy the rows the next digest will truncate into `.delivered/<stem>.jsonl`. A COPY, never a
	 * move. Returns a locator `{path, offset, length, sha, rows}` pinning the byte range, or null
	 * when nothing was copied. Raises on write failure; the caller degrades the digest, never
	 * refuses it. `limit` pins the copy to the first `limit` rows (the retry slice).
	 */
	archiveBatch(peer, { limit = null } = {}) {
		const kept = [];
		const keptRows = [];
		let seen = 0;
		const cap = limit === null || limit === undefined ? this.maxItems : Math.trunc(limit);
		for (const line of this.pendingLines(peer)) {
			let row;
			try {
				row = JSON.parse(line);
			} catch {
				continue;
			}
			if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
			if (seen >= cap) break;
			seen += 1;
			if (String(row.body ?? '').length > this.previewChars) {
				kept.push(line);
				keptRows.push(row);
			}
		}
		if (!kept.length) return null;
		const archive = this.archivePath(peer);
		this.rotateArchive(archive);
		this.mendTail(archive);
		const fd = openSync(archive, 'a');
		let start;
		let length;
		try {
			start = statSync(archive).size;
			const h = createHash('sha256');
			for (const line of kept) {
				const chunk = Buffer.from(`${line}\n`, 'utf8');
				h.update(chunk);
				writeSync(fd, chunk, 0, chunk.length);
			}
			fsyncQuiet(fd);
			length = statSync(archive).size - start;
			return { path: archive, offset: start, length, sha: h.digest('hex'), rows: keptRows };
		} finally {
			closeSync(fd);
		}
	}

	/** Move a too-large or too-old live archive aside as a timestamped generation. */
	rotateArchive(archive) {
		let st;
		try {
			st = statSync(archive);
		} catch {
			return;
		}
		if (st.size <= ARCHIVE_MAX_BYTES && (Date.now() - st.mtimeMs) / 1000 <= ARCHIVE_MAX_AGE_SECONDS) return;
		const archDir = dirname(archive);
		const stem = basename(archive).slice(0, -'.jsonl'.length);
		const stamp = stampLocal();
		let rotated = join(archDir, `${stem}.${stamp}.jsonl`);
		let n = 0;
		while (existsSync(rotated)) {
			n += 1;
			rotated = join(archDir, `${stem}.${stamp}.${n}.jsonl`);
		}
		renameSync(archive, rotated);
		this.pruneGenerations(archDir, stem);
	}

	/** Keep at most ARCHIVE_MAX_GENERATIONS rotated files per stem; the 30-day floor outranks it. */
	pruneGenerations(archDir, stem) {
		const prefix = `${stem}.`;
		let gens;
		try {
			gens = readdirSync(archDir).filter((name) => name.startsWith(prefix) && name.endsWith('.jsonl') && name !== `${stem}.jsonl`);
		} catch {
			return;
		}
		if (gens.length <= ARCHIVE_MAX_GENERATIONS) return;
		try {
			gens.sort((a, b) => statSync(join(archDir, a)).mtimeMs - statSync(join(archDir, b)).mtimeMs);
		} catch {
			gens.sort();
		}
		const now = Date.now();
		let excess = gens.length - ARCHIVE_MAX_GENERATIONS;
		for (const name of gens) {
			if (excess <= 0) break;
			const file = join(archDir, name);
			let young;
			try {
				young = now - statSync(file).mtimeMs < ARCHIVE_MAX_AGE_SECONDS * 1000;
			} catch {
				continue;
			}
			if (young) {
				this.warn(
					`[mesh] coalesce: ${gens.length} rotated archives for ${stem} over the cap of ${ARCHIVE_MAX_GENERATIONS}; the excess is inside the 30-day floor — keeping them anyway`,
				);
				break;
			}
			try {
				unlinkSync(file);
			} catch {
				continue;
			}
			excess -= 1;
		}
	}

	/**
	 * Remove the first `count` parsed items, rewriting what remains. Unparsable / non-object raw
	 * lines are preserved verbatim and never counted. The archive is not written here.
	 */
	take(peer, count) {
		const rest = [];
		let seen = 0;
		for (const line of this.pendingLines(peer)) {
			let row;
			try {
				row = JSON.parse(line);
			} catch {
				rest.push(line);
				continue;
			}
			if (!row || typeof row !== 'object' || Array.isArray(row)) {
				rest.push(line);
				continue;
			}
			if (seen < count) seen += 1;
			else rest.push(line);
		}
		if (rest.length === 0) {
			this.clear(peer);
			return;
		}
		writeAtomicLines(this.path(peer), rest);
	}

	/** Put a taken-but-undelivered batch back at the FRONT of the pending queue (atomic). */
	restore(peer, items) {
		const lines = [...items.map((item) => JSON.stringify(item)), ...this.pendingLines(peer)];
		writeAtomicLines(this.path(peer), lines);
	}
}

function writeAtomicLines(file, lines) {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.tmp`;
	const fd = openSync(tmp, 'w');
	try {
		for (const line of lines) {
			const chunk = Buffer.from(`${line}\n`, 'utf8');
			writeSync(fd, chunk, 0, chunk.length);
		}
		fsyncQuiet(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, file);
}

function fsyncQuiet(fd) {
	try {
		fsyncSync(fd);
	} catch {
		/* some filesystems/devices refuse fsync; the write itself already succeeded */
	}
}
