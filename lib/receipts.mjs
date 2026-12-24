// receipts.mjs — receipt/1 on the DSH substrate: the store, the fold, the answer, the block.
//
// Bound by docs/RECEIPT-1-DESIGN.md @ 74b4476 / 4bc1373 (WO-20261216-4, cleared by Linda 2026-12-18).
// Part A of SPEC.md rev6 is the contract; this file is the substrate-neutral core of the binding:
//
//   A2  the record — append-only rows; APPEND ORDER is the order, `at` is never the sort key
//   A3  the four states, no "read"; turn_aborted is not terminal
//   A4  predecessor: `latest` = the most recent DELIVERED row in append order, DSNs excluded;
//       age_s = whole seconds since the DELIVERED row's at (total age)
//   A5  the three-valued answer; write-failure counter; confirmation split by query type
//   A6  the 200 body field table
//   A8  the block predicate (genuine terminator for DSH = reply=end + action=info + ref set)
//
// Everything here is pure and synchronous (fs built-ins only). The HTTP route, the session-event
// state machine and the sender live in index.js / receipt-client.mjs.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { STANDING_PROTOCOL } from './standing.mjs';

export const RECEIPT_PROTOCOL = 'receipt/1';
export const BLOCK_DEFAULT_MAX_AGE_S = 900;
export const BLOCK_MIN_MAX_AGE_S = 60;

/** Resolve T: a value below the hard minimum (60 s) is rejected → the default 900. */
export function resolveMaxAgeS(value) {
	return Number.isFinite(value) && value >= BLOCK_MIN_MAX_AGE_S ? value : BLOCK_DEFAULT_MAX_AGE_S;
}

export const STATES = ['delivered', 'turn_started', 'turn_completed', 'turn_aborted'];
export const TERMINAL_OK = 'turn_completed';
export const TERMINAL_BAD = 'turn_aborted';

/** ISO-8601 with an explicit offset AND milliseconds, e.g. 2026-12-18T04:00:00.123+08:00. */
export function isoAt(input = new Date()) {
	const d = input instanceof Date ? input : new Date(input);
	if (Number.isNaN(d.getTime())) return null;
	const p = (n, w = 2) => String(Math.trunc(Math.abs(n))).padStart(w, '0');
	const off = -d.getTimezoneOffset();
	const sign = off >= 0 ? '+' : '-';
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}${sign}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}

/** ms since epoch from an ISO string, or NaN. */
export function parseAt(value) {
	if (typeof value !== 'string' || value === '') return NaN;
	return Date.parse(value);
}

/**
 * Parse the JSONL store text. Append order is file order. A torn/corrupt line sets `corrupt`
 * (V19 → the caller answers `unknown`) but does not hide the rows that DID parse.
 */
export function parseReceiptLines(text) {
	const rows = [];
	let corrupt = false;
	let lines = 0;
	for (const line of String(text ?? '').split(/\r?\n/)) {
		if (line.trim() === '') continue;
		lines += 1;
		let row;
		try {
			row = JSON.parse(line);
		} catch {
			corrupt = true;
			continue;
		}
		if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.message_id !== 'string' || typeof row.state !== 'string') {
			corrupt = true;
			continue;
		}
		rows.push(row);
	}
	return { rows, corrupt, lines };
}

/** Read the store file. ENOENT = an empty store (absent is truthful); other errors = unreadable. */
export function loadReceiptRows(file) {
	let text;
	try {
		text = readFileSync(file, 'utf8');
	} catch (error) {
		if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { rows: [], corrupt: false, unreadable: false };
		return { rows: [], corrupt: false, unreadable: true, error: String(error?.message ?? error) };
	}
	return { ...parseReceiptLines(text), unreadable: false };
}

/**
 * The write-failure counter (A5.2): max(durable, in-memory); last_failure_at = the later of the two.
 * The durable marker is {count, last_at} BESIDE the store; clearing clears the durable marker FIRST,
 * and a durable clear that errors returns an error (the in-memory floor is untouched).
 */
export class ReceiptStore {
	constructor({ file, failuresFile, now = () => Date.now() }) {
		this.file = file;
		this.failuresFile = failuresFile;
		this.now = now;
		this._durableRead = false;
		this._durable = { count: 0, lastAt: null };
		this._memory = { count: 0, lastAt: null };
	}

	/** Read the durable marker once (lazily). A missing or unparsable marker is zero. */
	durable() {
		if (this._durableRead) return this._durable;
		this._durableRead = true;
		try {
			const j = JSON.parse(readFileSync(this.failuresFile, 'utf8'));
			const at = j.last_at ? parseAt(j.last_at) : NaN;
			this._durable = { count: Number.isFinite(Number(j.count)) ? Number(j.count) : 0, lastAt: Number.isFinite(at) ? at : null };
		} catch {
			/* absent or unreadable marker: the counter starts at zero */
		}
		return this._durable;
	}

	/** {count, lastAt} with the spec's max/later rules. */
	failures() {
		const d = this.durable();
		const m = this._memory;
		const count = Math.max(d.count, m.count);
		const moments = [d.lastAt, m.lastAt].filter((x) => typeof x === 'number' && Number.isFinite(x));
		return { count, lastAt: moments.length ? Math.max(...moments) : null };
	}

	/** Record a failed receipt write: in-memory always, durable best-effort (the A5.2 residual). */
	noteFailure(at = this.now()) {
		this._memory.count += 1;
		this._memory.lastAt = at;
		const d = this.durable();
		const next = {
			count: Math.max(d.count, this._memory.count),
			lastAt: Math.max(Number.isFinite(d.lastAt) ? d.lastAt : 0, this._memory.lastAt ?? 0) || null,
		};
		try {
			mkdirSync(dirname(this.failuresFile), { recursive: true });
			writeFileSync(this.failuresFile, `${JSON.stringify({ count: next.count, last_at: next.lastAt ? isoAt(new Date(next.lastAt)) : null })}\n`, 'utf8');
			this._durable = next;
		} catch {
			/* the named residual: the seat cannot durably record its own failure; memory stands */
		}
	}

	/** Append one row. Never throws. On a failed append the counter is incremented. */
	append(row) {
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			appendFileSync(this.file, `${JSON.stringify(row)}\n`, 'utf8');
			return true;
		} catch {
			this.noteFailure();
			return false;
		}
	}

	/** Explicit clear (Q5): durable marker first — error on failure — then zero in-memory. */
	clearFailures() {
		try {
			mkdirSync(dirname(this.failuresFile), { recursive: true });
			writeFileSync(this.failuresFile, `${JSON.stringify({ count: 0, last_at: null })}\n`, 'utf8');
		} catch (error) {
			return { ok: false, error: String(error?.message ?? error) };
		}
		this._durable = { count: 0, lastAt: null };
		this._memory = { count: 0, lastAt: null };
		return { ok: true };
	}

	/** Read + fold in one go (what the query route uses). */
	read() {
		return loadReceiptRows(this.file);
	}
}

/** The rows for one message, in append order. */
export function rowsFor(rows, messageId) {
	return rows.filter((r) => r.message_id === messageId);
}

/** Distinct non-null sessions, first-appearance order (A6.4). */
export function sessionsOf(messageRows) {
	const out = [];
	for (const r of messageRows) {
		if (typeof r.session === 'string' && r.session !== '' && !out.includes(r.session)) out.push(r.session);
	}
	return out;
}

/**
 * Validate a receipt query body (A6.1): ONLY {message_id, target_agent} or {latest:true, target_agent}.
 * Returns {ok:true, query:{kind:'message',messageId,targetAgent}} | {ok:false, reason}.
 */
export function validateReceiptQuery(parsed, agentNames) {
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'body must be a JSON object' };
	const keys = Object.keys(parsed);
	const allowed = new Set(['message_id', 'latest', 'target_agent']);
	for (const k of keys) if (!allowed.has(k)) return { ok: false, reason: `unknown key: ${k}` };
	if (typeof parsed.target_agent !== 'string' || !agentNames.includes(parsed.target_agent)) return { ok: false, reason: 'target_agent missing or unknown' };
	const hasMessage = Object.prototype.hasOwnProperty.call(parsed, 'message_id');
	const hasLatest = Object.prototype.hasOwnProperty.call(parsed, 'latest');
	if (hasMessage && hasLatest) return { ok: false, reason: 'message_id and latest are mutually exclusive' };
	if (!hasMessage && !hasLatest) return { ok: false, reason: 'one of message_id or latest is required' };
	if (hasMessage) {
		if (typeof parsed.message_id !== 'string' || parsed.message_id === '') return { ok: false, reason: 'message_id must be a non-empty string' };
		return { ok: true, query: { kind: 'message', messageId: parsed.message_id, targetAgent: parsed.target_agent } };
	}
	if (parsed.latest !== true) return { ok: false, reason: 'latest must be the boolean true' };
	return { ok: true, query: { kind: 'latest', targetAgent: parsed.target_agent } };
}

/**
 * Seat activity (WO-20261224-19, SPEC rev2 §A1/A2): what this seat is ON.
 *
 * Reads the append-ordered rows of this seat's receipt stream (one seat, one file):
 *   active         — **turn_started beats delivered**: if any message's LAST row state is
 *                    turn_started, the newest of those by append order; only when none exists,
 *                    the newest message whose last state is delivered.
 *                    {message_id, from, state, at} or null (measured idle).
 *   last_completed — the newest message whose last state is turn_completed.
 *                    {message_id, from, at} or null. turn_aborted is NOT completed.
 * Rows whose last row has kind "dsn" are notifications, not inbound messages — never either
 * field. Ordering is append order (the row's position in the file, never `at`). A crashed turn
 * keeps active set; `at` is the staleness read. Per-SEAT: independent of the asker.
 */
export function activityOf(rows) {
	const last = new Map(); // message_id -> { index, row } for its LAST row in append order
	for (let i = 0; i < rows.length; i += 1) {
		const row = rows[i];
		if (!row || typeof row !== 'object' || typeof row.message_id !== 'string' || row.message_id === '') continue;
		last.set(row.message_id, { index: i, row });
	}
	let activeTs = null;
	let activeTsPos = -1;
	let activeDel = null;
	let activeDelPos = -1;
	let completed = null;
	let completedPos = -1;
	for (const [mid, entry] of last) {
		const row = entry.row;
		if (row.kind === 'dsn') continue;
		if (row.state === 'turn_started') {
			if (entry.index > activeTsPos) {
				activeTsPos = entry.index;
				activeTs = { message_id: mid, from: row.sender ?? null, state: 'turn_started', at: row.at ?? null };
			}
		} else if (row.state === 'delivered') {
			if (entry.index > activeDelPos) {
				activeDelPos = entry.index;
				activeDel = { message_id: mid, from: row.sender ?? null, state: 'delivered', at: row.at ?? null };
			}
		} else if (row.state === 'turn_completed') {
			if (entry.index > completedPos) {
				completedPos = entry.index;
				completed = { message_id: mid, from: row.sender ?? null, at: row.at ?? null };
			}
		}
	}
	return { active: activeTs ?? activeDel, last_completed: completed };
}

/**
 * The answer to a validated query — the §A6.4 field table. `self` is our agent name
 * (target_agent), `asker` the authenticated sender (latest is filtered by sender == asker).
 *
 * Returns {status: 200, body} | {status: 403} (message exists but asker is not its sender).
 */
export function answerReceipt({ rows, corrupt = false, unreadable = false, failures = { count: 0, lastAt: null }, query, nowMs = Date.now() }) {
	const self = query.targetAgent;
	const failCount = failures.count ?? 0;
	// standing/1 §A5 (advert surface 2): the receipt/1 answer to a `latest` query carries
	// `standing: "standing/1"` — the sender's §A6 carrier. Message-id queries keep their old
	// shape (the field is an optional addition to the 200 body, scoped to latest here).
	const base = {
		target_agent: self,
		receipt_write_failures: failCount,
		protocol: RECEIPT_PROTOCOL,
		...(query.kind === 'latest' ? { standing: STANDING_PROTOCOL } : {}),
	};
	const echo = query.kind === 'message' ? query.messageId : null;
	// seat-activity (WO-20261224-19, SPEC rev2 §A4): the seat-level slice rides the `latest`
	// answer exactly where standing does — on state and absent answers alike. Measured only:
	// an `unknown` answer omits both fields (never null), and message_id answers are untouched.
	const activity = query.kind === 'latest' ? activityOf(rows) : null;
	const unknown = () => ({ status: 200, body: { ...base, message_id: echo, answer: 'unknown' } });
	const absent = (id) => ({ status: 200, body: { ...base, ...(activity ?? {}), message_id: id, answer: 'absent' } });

	if (unreadable || corrupt) return unknown();

	let messageId = null;
	let messageRows = [];
	let deliveredRow = null;

	if (query.kind === 'message') {
		// Scope the fold to the ASKER's rows: message_id is only meaningful per sender (A6.5 allows
		// an arbitrary id, so two senders may legitimately reuse one).
		messageRows = rowsFor(rows, query.messageId).filter((r) => r.sender === query.asker);
		if (messageRows.length === 0) {
			// A5.1 / A9: with write failures on record, absence is NOT confirmed → unknown.
			// "feature ON + zero failures + no row → absent"; never an absent built on a failed store.
			return failCount > 0 ? unknown() : absent(query.messageId);
		}
		messageId = query.messageId;
		deliveredRow = messageRows.find((r) => r.state === 'delivered') ?? null;
	} else {
		// latest: the most recent DELIVERED row in append order, by this asker, DSNs excluded.
		let selected = null;
		for (const r of rows) {
			if (r.state !== 'delivered' || r.kind === 'dsn') continue;
			if (r.sender !== query.asker || r.target_agent !== self) continue;
			selected = r;
		}
		if (!selected) return failCount > 0 ? unknown() : absent(null);
		messageId = selected.message_id;
		messageRows = rowsFor(rows, messageId).filter((r) => r.sender === query.asker);
		deliveredRow = selected;
	}

	if (messageRows.length === 0 || !deliveredRow) return unknown();
	const latest = messageRows[messageRows.length - 1];
	const deliveredAt = parseAt(deliveredRow.at);
	const latestAt = parseAt(latest.at);
	if (!Number.isFinite(deliveredAt) || !Number.isFinite(latestAt)) return unknown();

	// A5.1 — positively confirm, split by query type.
	if (failCount > 0) {
		const failAt = failures.lastAt;
		if (!Number.isFinite(failAt)) return unknown();
		const confirming = query.kind === 'message' ? latestAt : deliveredAt;
		if (!(confirming > failAt)) return unknown();
	}

	const sessions = sessionsOf(messageRows);
	return {
		status: 200,
		body: {
			...base,
			...(activity ?? {}),
			message_id: messageId,
			answer: 'state',
			state: latest.state,
			session: typeof latest.session === 'string' ? latest.session : null,
			sessions,
			ambiguous: sessions.length >= 2,
			at: latest.at,
			age_s: Math.max(0, Math.floor((nowMs - deliveredAt) / 1000)),
			reply: latest.reply ?? deliveredRow.reply ?? null,
		},
	};
}

/** Who sent the message a receipt names? null when there is no such receipt. */
export function senderOfMessage(rows, messageId) {
	const r = rows.find((x) => x.message_id === messageId);
	return r ? r.sender ?? null : null;
}

/**
 * Entitlement (A6.3 403) for a message query: 'none' → no receipt at all (absent is truthful),
 * 'ok' → the asker is the sender on at least one row for the id, 'forbidden' → rows exist for the id
 * but every one of them belongs to another sender.
 */
export function entitlementFor(rows, messageId, asker) {
	const forId = rowsFor(rows, messageId);
	if (forId.length === 0) return 'none';
	return forId.some((r) => r.sender === asker) ? 'ok' : 'forbidden';
}

/**
 * §A8 for the DSH substrate. `genuine terminator` = outgoing.reply == "end" AND action == "info"
 * AND (ref OR thread set) — DSH has no thread field, so `ref` set is the whole of it (Q1 ruling).
 */
export function isGenuineTerminator(outgoing) {
	const reply = outgoing?.reply;
	const action = outgoing?.action;
	const ref = outgoing?.ref;
	return reply === 'end' && action === 'info' && typeof ref === 'string' && ref !== '';
}

/**
 * The block predicate. `predecessor` is the parsed 200 body from the latest query
 * ({answer:'state'|'absent'|'unknown', state?, reply?, age_s?, ...}).
 * Returns {block:boolean, reason:string}.
 */
export function blockDecision({ outgoing, predecessor, maxAgeS = BLOCK_DEFAULT_MAX_AGE_S }) {
	const tmax = resolveMaxAgeS(maxAgeS);
	if (!predecessor || predecessor.answer !== 'state') return { block: false, reason: 'predecessor not in state (unknown/absent passes)' };
	if (isGenuineTerminator(outgoing)) return { block: false, reason: 'genuine terminator' };
	if (predecessor.reply !== 'yes') return { block: false, reason: 'predecessor reply is not yes' };
	if (predecessor.state !== 'delivered' && predecessor.state !== 'turn_started') return { block: false, reason: `predecessor state ${predecessor.state}` };
	const age = Number(predecessor.age_s);
	if (!Number.isFinite(age) || age >= tmax) return { block: false, reason: 'block decayed (age >= T)' };
	return { block: true, reason: 'reply=yes predecessor is unprocessed and younger than T' };
}

/** The §A7 predecessor view carried on an allowed send. absent/unknown → nulls, ambiguous false. */
export function predecessorView(answerBody, fallbackTargetAgent = null) {
	if (!answerBody || answerBody.answer !== 'state') {
		return { message_id: null, target_agent: answerBody?.target_agent ?? fallbackTargetAgent ?? null, session: null, state: null, age_s: null, ambiguous: false };
	}
	return {
		message_id: answerBody.message_id,
		target_agent: answerBody.target_agent,
		session: answerBody.session ?? null,
		state: answerBody.state,
		age_s: answerBody.age_s,
		ambiguous: Boolean(answerBody.ambiguous),
	};
}

/** §A8.1 — the named refusal (never transport-looking). */
export function blockRefusal({ targetAgent, predecessor, maxAgeS = BLOCK_DEFAULT_MAX_AGE_S }) {
	const age = Number(predecessor?.age_s) || 0;
	const tmax = resolveMaxAgeS(maxAgeS);
	return {
		error: 'predecessor_unprocessed',
		target_agent: targetAgent,
		message_id: predecessor?.message_id ?? null,
		state: predecessor?.state ?? null,
		session: predecessor?.session ?? null,
		age_s: age,
		retry_after_s: Math.max(1, Math.ceil(tmax - age)),
		nothing_sent: true,
		hint: 'her reply has not arrived — wait for it, or use another channel',
	};
}
