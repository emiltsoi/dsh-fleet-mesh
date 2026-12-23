// dsh-fleet-mesh — standing/1: the envelope reference tokens and the (pair, path) finding budget.
//
// Spec: fleet/artifacts/mesh-standing-20261218/SPEC.md rev3 Part A (+ VECTORS.md), implemented on
// the DSH substrate 2026-12-24 (WO-20261221-6). This module owns the SENDER-side budget state and
// the shared constants; envelope.mjs owns token parsing/building; receipts.mjs + index.js carry the
// advert (`standing: "standing/1"`); tools.mjs and ~/.dsh/mesh/mesh-send.mjs call the gate below.
//
// Where the spec leaves a choice to the substrate, the decision is recorded in
// docs/PROTOCOL-QUESTIONS-dsh-standing.md. The load-bearing ones:
//   * pair is canonicalised as the two agent names sorted and joined with "|" (e.g. "cleopatra|lily"):
//     one unordered key, identical from either seat's view.
//   * the budget is an append-only JSONL ledger (default: beside receipts.jsonl —
//     ~/.dsh/mesh/finding-budget.jsonl). A finding row is
//     {type:"finding", pair, path, at, direction:"out"|"in", message_id};
//     a reset row is exactly {type:"reset", pair, path|null, at, wo_id}. The count for a key is
//     the number of finding rows for it after its last reset row (0 if none).
//   * only an ACCEPTED send counts. The outbound row is written after deliverTo() says ok; the
//     inbound row is written in the receive route after the envelope was accepted for delivery
//     (refused / failed deliveries never reach the write). A DSN never counts (DSNs carry no
//     finding=1 by contract; the header is also checked).
//   * a reset is appended when the sender passes finding_budget_reset and the send is attempted —
//     it is the sender's explicit, recorded act (not conditional on delivery success); the send
//     then proceeds through the normal delivery gate.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const STANDING_PROTOCOL = 'standing/1';
export const FINDING_LIMIT = 2;
export const FINDING_BUDGET_RESET_RE = /^WO-\d{8}-\d+$/;

/** The named hint the spec's refusal object carries (§A4.3). */
export const FINDING_REFUSAL_HINT =
	'file a WO row about this path at the ledger door (:8892), then resend with finding_budget_reset=<WO id>';

/** Unordered pair, canonical form: the two agent names sorted and joined with "|". */
export function canonicalPair(a, b) {
	return [String(a), String(b)].sort().join('|');
}

/** `pair-path` when a path keys the budget, `pair` when it degrades to the pair alone (§A4.2). */
export function findingKeyKind(path) {
	return path === null || path === undefined ? 'pair' : 'pair-path';
}

/**
 * The named refusal of §A4.3. `path` is the path part of `about`, or null for the pair key.
 */
export function findingRefusal({ targetAgent, path = null, count = FINDING_LIMIT, limit = FINDING_LIMIT }) {
	const p = path === null || path === undefined ? null : String(path);
	return {
		error: 'finding_budget_exhausted',
		target_agent: String(targetAgent),
		path: p,
		key: findingKeyKind(p),
		count,
		limit,
		nothing_sent: true,
		hint: FINDING_REFUSAL_HINT,
	};
}

/**
 * §A6 carrier test: the sender adds about/claim/finding ONLY when the pre-send `latest`
 * answer advertises `standing: "standing/1"`. An absent field, "unknown", a different value —
 * or an `answer: "unknown"` (the peer could not confirm its state) — all mean: omit them.
 */
export function hasStandingAnswer(answer) {
	return Boolean(
		answer &&
			typeof answer === 'object' &&
			answer.answer !== 'unknown' &&
			answer.standing === STANDING_PROTOCOL,
	);
}

/**
 * The sender-side budget ledger. Append-only JSONL; the fold is a left-to-right walk:
 *   finding row for this (pair, path) → count += 1
 *   reset row for this (pair, path)   → count = 0
 */
export class FindingBudgetStore {
	constructor(file) {
		this.file = file;
	}

	/** All readable rows, in file order. A missing file is an empty ledger; torn lines are skipped. */
	rows() {
		let text;
		try {
			text = readFileSync(this.file, 'utf8');
		} catch {
			return [];
		}
		const rows = [];
		for (const line of text.split('\n')) {
			if (line.trim() === '') continue;
			try {
				const row = JSON.parse(line);
				if (row && typeof row === 'object') rows.push(row);
			} catch {
				/* torn line: skip it, never let a partial write poison the fold */
			}
		}
		return rows;
	}

	/** Current count for one (pair, path) key. path null/undefined = the pair key. */
	count(pair, path = null) {
		const p = path === null || path === undefined ? null : String(path);
		let n = 0;
		for (const row of this.rows()) {
			if (row.pair !== pair) continue;
			const rp = row.path === null || row.path === undefined ? null : String(row.path);
			if (rp !== p) continue;
			if (row.type === 'finding') n += 1;
			else if (row.type === 'reset') n = 0;
		}
		return n;
	}

	/** All reset rows for one key, in file order (what the conformance record reports). */
	resets(pair, path = null) {
		const p = path === null || path === undefined ? null : String(path);
		return this.rows().filter(
			(row) =>
				row.type === 'reset' &&
				row.pair === pair &&
				(row.path === null || row.path === undefined ? null : String(row.path)) === p,
		);
	}

	append(record) {
		mkdirSync(dirname(this.file), { recursive: true });
		appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8');
	}

	/**
	 * Record an accepted finding-class message (§A4.1). `direction` is "out" for our own send
	 * (written only after deliverTo ok) or "in" for an inbound envelope accepted for delivery.
	 */
	recordFinding({ pair, path = null, message_id = null, direction = 'out', at = new Date().toISOString() }) {
		this.append({
			type: 'finding',
			pair,
			path: path === null || path === undefined ? null : String(path),
			at,
			direction,
			message_id,
		});
	}

	/**
	 * Record a reset (§A4.3): the sender filed a WO row about this path (or the pair key) and
	 * passes its id as finding_budget_reset. The store records the id; it does not check the ledger.
	 */
	reset({ pair, path = null, wo_id, at = new Date().toISOString() }) {
		const id = typeof wo_id === 'string' ? wo_id.trim() : '';
		if (!FINDING_BUDGET_RESET_RE.test(id)) {
			throw new Error(`finding_budget_reset must be a WO id (WO-YYYYMMDD-N), got ${JSON.stringify(wo_id)}`);
		}
		const record = {
			type: 'reset',
			pair,
			path: path === null || path === undefined ? null : String(path),
			at,
			wo_id: id,
		};
		this.append(record);
		return record;
	}
}

/**
 * The sender-side gate, shared by the mesh_send tool and the CLI sender.
 *
 *   gateFindingSend({ budget, targetAgent, pair, path, finding, resetWoId, now })
 *
 * Order of operations (§A4.3): a reset (when given) is recorded first and zeroes the key;
 * then, when the envelope will carry finding=1, the count is read and a count at the limit
 * refuses with the named error and nothing_sent:true. A non-finding message is never blocked.
 *
 * @returns {allowed:true, count?, reset?} | {allowed:false, error, refusal}
 */
export function gateFindingSend({ budget, targetAgent, pair, path = null, finding = false, resetWoId = null, now = Date.now() }) {
	const p = path === null || path === undefined ? null : String(path);
	let reset = null;
	if (resetWoId !== null && resetWoId !== undefined) {
		const id = String(resetWoId).trim();
		if (!FINDING_BUDGET_RESET_RE.test(id)) {
			return {
				allowed: false,
				error: 'invalid_finding_budget_reset',
				detail: `finding_budget_reset must be a WO id (WO-YYYYMMDD-N), got ${JSON.stringify(resetWoId)}`,
			};
		}
		reset = budget.reset({ pair, path: p, wo_id: id, at: new Date(now).toISOString() });
	}
	if (!finding) return { allowed: true, reset };
	const count = budget.count(pair, p);
	if (count >= FINDING_LIMIT) {
		return { allowed: false, error: 'finding_budget_exhausted', refusal: findingRefusal({ targetAgent, path: p, count, limit: FINDING_LIMIT }), reset };
	}
	return { allowed: true, count, reset };
}
