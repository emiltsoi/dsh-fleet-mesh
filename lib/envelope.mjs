// dsh-fleet-mesh — the bracketed mesh envelope.
//
// The grammar is taken from the RECEIVER'S OWN regex, not from SPEC.md (which still
// documents the retired HMAC scheme):
//   X:\CascadeProjects\hermes-mesh\hermes_mesh\adapter.py  ->  _envelope_regex()
//
//   [mesh][v:?][from][to][id][session?][from_session?][action?][reply?][ref?]<body>
//
// `action` and `reply` are OPTIONAL on receive (missing defaults to info/no — the
// receiver is deliberately tolerant) but REQUIRED on send; the skill calls that the
// "mesh-economy required-envelope rule". The body is everything after the header.
//
// Two deliberate deviations from the v1 JSON schema, both because the code and the
// skill are the authority over the schema:
//   * `reply: end` is a real value — terminal, closes the thread (SKILL.md, Thread
//     Lifecycle) — but the schema's enum lists only yes|no.
//   * `to: '*'` is a broadcast, and a broadcast must never wake anyone.
//
// ── standing/1 (mesh standing SPEC rev3 Part A, 2026-12-24) ────────────────────────
// Three optional tokens are added to the header, canonical order AFTER `ref`:
//
//   [about:<path>@<sha256>]   the object at a revision this message is about
//   [claim:C-<16 lowercase hex>]   a claim id in fleet/registers/claims.jsonl
//   [finding:1]              this message is finding-class and counts against the budget
//
// `thread` is flex (anywhere after id). The parser is STRICT: an unknown token, a
// malformed about/claim/finding, a duplicate, or an out-of-order token is rejected
// (parseEnvelope → null → 400 at the route), never silently carried in the body.
//
// `wireBody` emits the canonical wrap, so this module carries the one definition of what a
// signed mesh body looks like on the wire. pyjson.mjs owns the byte-level rules.
import { wrapJsonWireBody } from './pyjson.mjs';

/** Name/field grammar, from schemas/mesh-envelope-v1.json. */
export const NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export const ACTIONS = ['do', 'info'];
export const REPLIES = ['yes', 'no', 'end'];

/** `about` grammar (standing/1 §A2): repo-root-relative path @ 64 lowercase hex. */
export const ABOUT_SHA_RE = /^[0-9a-f]{64}$/;
/** `claim` grammar (standing/1 §A3): C- + 16 lowercase hex. */
export const CLAIM_RE = /^C-[0-9a-f]{16}$/;

/**
 * Split an `about` token value into { path, sha } or return null when it does not fit
 * §A2: `<path>@<sha256>`; path repo-root-relative (no leading `/`, no `~`, no scheme),
 * no whitespace, no `]`; sha 64 lowercase hex. The split is on the LAST `@` so an `@`
 * inside the path (legal — §A2 only forbids whitespace and `]`) does not break it.
 */
export function aboutParts(value) {
	if (typeof value !== 'string') return null;
	const at = value.lastIndexOf('@');
	if (at <= 0) return null;
	const path = value.slice(0, at);
	const sha = value.slice(at + 1);
	if (!ABOUT_SHA_RE.test(sha)) return null;
	// Standing/1 §A2 + mesh-peer-registry PR #4 (review finding 7): repo-root-relative.
	// No leading '/' or '~', no backslash/UNC, no '://', no scheme, no '..' or empty
	// path segments, no whitespace or control characters, no '[' or ']'.
	if (path.startsWith('/') || path.startsWith('~')) return null;
	if (path.includes('\\') || path.includes('://')) return null;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) return null;
	const segments = path.split('/');
	if (segments.some((seg) => seg === '' || seg === '..')) return null;
	if (/[\s\x00-\x1f\x7f\[\]]/.test(path)) return null;
	return { path, sha };
}

/** §A2 sanity for an `about` token value. */
export function isValidAbout(value) {
	return aboutParts(value) !== null;
}

/** §A3 sanity for a `claim` token value. */
export function isValidClaim(value) {
	return typeof value === 'string' && CLAIM_RE.test(value);
}

/** §A1: `finding` is the literal `1` — nothing else (`0`, `yes`, empty) is accepted. */
export function isValidFinding(value) {
	return value === '1';
}

/** Canonical order of the header tokens after `id` (thread is flex and not in this map). */
const TOKEN_ORDER = { session: 1, from_session: 2, action: 3, reply: 4, ref: 5, about: 6, claim: 7, finding: 8 };

/** One header token: `[key:value]`. Sticky so we can walk the header without slicing. */
const TOKEN_RE = /\[([A-Za-z_][A-Za-z0-9_]*):([^\]]*)\]/y;

/**
 * Parse one envelope from a message body.
 *
 * Strict about header tokens (standing/1 §A1/A6): every `[key:value]` run after `[id:…]`
 * must be a known token, in canonical order, with a valid value; anything else returns
 * null. The body starts at the first character that does not open a `[key:…]` token
 * (legacy tolerance: `[label](url)` is not a token — no colon in the key position).
 *
 * @param text - the `text` field of the wire JSON, or a raw envelope.
 * @returns the envelope, or null when it is not a (valid) mesh envelope.
 */
export function parseEnvelope(text) {
	if (typeof text !== 'string') return null;
	let pos = 0;
	while (pos < text.length && /\s/.test(text[pos])) pos += 1;
	if (!text.startsWith('[mesh]', pos)) return null;
	pos += '[mesh]'.length;

	// Collect the run of `[key:value]` tokens that immediately follows `[mesh]`.
	const tokens = [];
	TOKEN_RE.lastIndex = pos;
	let m;
	while ((m = TOKEN_RE.exec(text)) !== null) {
		// PR #4 finding 7: an EMPTY token value (`[action:]`, `[ref:]`, `[thread:]`, …) is
		// rejected, never a place where the header stops parsing and the rest decays into
		// the body. `[v:]` was already refused separately below.
		if (m[2] === '') return null;
		tokens.push({ key: m[1], value: m[2] });
		pos = TOKEN_RE.lastIndex;
	}

	// Required prefix: optional v, then from, to, id — in that order (the legacy regex).
	let i = 0;
	const take = (key) => (tokens[i]?.key === key ? tokens[i++] : null);
	let v = null;
	if (tokens[0]?.key === 'v') {
		v = tokens[0].value;
		if (v === '') return null;
		i = 1;
	}
	const from = take('from');
	const to = take('to');
	const id = take('id');
	if (!from || !to || !id) return null;

	const out = {
		v: v ?? '1',
		from: from.value,
		to: to.value,
		id: id.value,
		session: null,
		fromSession: null,
		action: null,
		reply: null,
		ref: null,
		about: null,
		claim: null,
		finding: null,
		thread: null,
	};

	// Optional tail: nondecreasing canonical order; thread is flex anywhere after id.
	let lastOrder = 0;
	for (; i < tokens.length; i += 1) {
		const { key, value } = tokens[i];
		if (key === 'thread') {
			if (out.thread !== null) return null;
			out.thread = value;
			continue;
		}
		const order = TOKEN_ORDER[key];
		if (order === undefined) return null; // unknown token → reject
		if (order <= lastOrder) return null; // duplicate or out of canonical order → reject
		lastOrder = order;
		if (key === 'from_session') out.fromSession = value;
		else out[key] = value;
	}

	// Value grammar for the standing/1 tokens (V1b–V1f, V2b, V3b): malformed → reject.
	if (out.about !== null && !isValidAbout(out.about)) return null;
	if (out.claim !== null && !isValidClaim(out.claim)) return null;
	if (out.finding !== null && !isValidFinding(out.finding)) return null;
	// PR #4 finding 7: thread/session/from_session are envelope tokens too — 1–128 of
	// A-Za-z0-9_.:- (validate_envelope_token). `[thread:]`, newlines and other junk are
	// rejected, not carried into the header/body.
	for (const key of ['thread', 'session', 'fromSession']) {
		if (out[key] !== null && !NAME_RE.test(out[key])) return null;
	}

	// Tolerant receive: default a missing action/reply rather than rejecting.
	out.action = out.action ?? 'info';
	out.reply = out.reply ?? 'no';

	// Body: after the header, legacy trims spaces/tabs and one leading newline.
	let rest = text.slice(pos);
	rest = rest.replace(/^[ \t]*/, '').replace(/^\r?\n/, '');
	out.body = rest;
	return out;
}

/**
 * Field-level validation, in the schema's terms.
 * @returns a list of offending field names; empty means valid.
 */
export function envelopeProblems(env) {
	const problems = [];
	if (!env || typeof env !== 'object') return ['envelope'];
	if (!NAME_RE.test(String(env.from ?? ''))) problems.push('from');
	// `*` is the one legal non-name recipient (broadcast).
	if (env.to !== '*' && !NAME_RE.test(String(env.to ?? ''))) problems.push('to');
	if (!NAME_RE.test(String(env.id ?? ''))) problems.push('id');
	if (!ACTIONS.includes(env.action)) problems.push('action');
	if (!REPLIES.includes(env.reply)) problems.push('reply');
	if (env.ref != null && !NAME_RE.test(String(env.ref))) problems.push('ref');
	// standing/1 tokens, defensively re-checked for hand-built envelope objects. parseEnvelope
	// already rejects malformed values with null.
	if (env.about != null && !isValidAbout(env.about)) problems.push('about');
	if (env.claim != null && !isValidClaim(env.claim)) problems.push('claim');
	if (env.finding != null && !isValidFinding(env.finding)) problems.push('finding');
	// PR #4 finding 7: these tokens have a grammar too (validate_envelope_token).
	if (env.session != null && !NAME_RE.test(String(env.session))) problems.push('session');
	if (env.fromSession != null && !NAME_RE.test(String(env.fromSession))) problems.push('from_session');
	if (env.thread != null && !NAME_RE.test(String(env.thread))) problems.push('thread');
	return problems;
}

/**
 * Build an envelope in the canonical token order.
 *
 * The sender side REQUIRES action and reply — omitting them is how a tolerant
 * receiver silently downgrades a request to an acknowledgement.
 *
 * standing/1: about → claim → finding sit after `ref` in that order; `thread` is flex and
 * placed after from_session (anywhere after id is legal).
 */
export function buildEnvelope({
	from,
	to,
	id,
	action = 'info',
	reply = 'no',
	ref = null,
	session = null,
	fromSession = null,
	about = null,
	claim = null,
	finding = null,
	thread = null,
	body = '',
} = {}) {
	// PR #4 finding 7: build() must not skip the core validation — a sender must never
	// emit a header the strict parser would refuse (or worse, emit one that breaks the
	// bracket grammar: `[from:a]b]` style injection). Validate everything we are about to
	// emit, and fail loudly instead of building a malformed envelope.
	const findingVal = finding === true ? '1' : finding;
	const problems = [];
	if (!NAME_RE.test(String(from ?? ''))) problems.push('from');
	if (to !== '*' && !NAME_RE.test(String(to ?? ''))) problems.push('to');
	if (!NAME_RE.test(String(id ?? ''))) problems.push('id');
	if (!ACTIONS.includes(action)) problems.push('action');
	if (!REPLIES.includes(reply)) problems.push('reply');
	if (ref != null && !NAME_RE.test(String(ref))) problems.push('ref');
	if (session != null && !NAME_RE.test(String(session))) problems.push('session');
	if (fromSession != null && !NAME_RE.test(String(fromSession))) problems.push('from_session');
	if (thread != null && !NAME_RE.test(String(thread))) problems.push('thread');
	if (about != null && !isValidAbout(about)) problems.push('about');
	if (claim != null && !isValidClaim(claim)) problems.push('claim');
	if (findingVal != null && !isValidFinding(findingVal)) problems.push('finding');
	if (problems.length > 0) throw new Error(`buildEnvelope: invalid ${problems.join(', ')}`);
	let head = `[mesh][v:1][from:${from}][to:${to}][id:${id}]`;
	if (session) head += `[session:${session}]`;
	if (fromSession) head += `[from_session:${fromSession}]`;
	if (thread) head += `[thread:${thread}]`;
	head += `[action:${action}][reply:${reply}]`;
	if (ref) head += `[ref:${ref}]`;
	if (about != null) head += `[about:${about}]`;
	if (claim != null) head += `[claim:${claim}]`;
	const findingToken = finding === true ? '1' : finding;
	if (findingToken != null) head += `[finding:${findingToken}]`;
	return body ? `${head} ${body}` : head;
}

/**
 * The wire JSON body for one envelope: exactly what gets signed and posted.
 *
 * This IS the canonical wrap — `json.dumps({"from":…, "text":…}, sort_keys=True)`, the fleet's
 * `wire_format="json"` default. It was previously built with `JSON.stringify`, which is
 * *structurally* the same object and *byte-wise* a different string: no spaces after `:` and `,`,
 * and no ASCII escaping. That worked only because a receiver verifies over the bytes it received
 * and never re-serializes — so the difference was invisible right up until a peer that DOES
 * re-serialize (the Phase-5 peers session_relay.py's docstring names) tried to verify us, or
 * anyone diffed our bytes against Python's. pyjson.mjs exists to close exactly that, and its
 * output is asserted against bytes Python itself produced.
 */
export function wireBody(from, envelopeText) {
	return wrapJsonWireBody(from, envelopeText);
}
