// receipt-client.mjs — receipt/1, SENDER side for the DSH seat.
//
// §A6.1 signing input is NOT the receive-path input: it binds method, path and asker to a timestamp:
//   "{timestamp}\nPOST\n/mesh/receipt\n{asker}\n" + <raw body bytes>        (literal LF)
// The path is the LITERAL "/mesh/receipt" even for a path-prefixed peer. A body-only signature is
// never accepted here (V7b). Sign and verify the exact wire bytes — never a re-serialization.
//
// §A6.3 status mapping, sender side: 404 / 429 / 5xx / timeout / transport => unknown;
// 400 / 401 / 403 => unknown + a logged alert; a 200 whose `protocol` we do not recognise => unknown.
// §A7  compose time is the PRE-SEND check: read the predecessor before sending; a blocked send is
//      REFUSED and sends nothing (§A8.1). §A8: block iff NOT genuine terminator AND predecessor.reply
//      == "yes" AND state in {delivered, turn_started} AND age_s < T.

import { sign, verify } from 'node:crypto';
import { loadPublicKey } from './crypto.mjs';
import {
	BLOCK_DEFAULT_MAX_AGE_S,
	BLOCK_MIN_MAX_AGE_S,
	RECEIPT_PROTOCOL,
	blockDecision,
	blockRefusal,
	predecessorView,
} from './receipts.mjs';

/** §A6.2 — the peer's webhook URL with its final path segment replaced by `receipt`. */
export function receiptUrlFrom(webhookUrl) {
	if (typeof webhookUrl !== 'string' || webhookUrl === '') return null;
	let u;
	try {
		u = new URL(webhookUrl);
	} catch {
		return null;
	}
	const trimmed = u.pathname.replace(/\/+$/, '');
	const parts = trimmed.split('/');
	if (parts.length === 0 || trimmed === '') return `${u.origin}/mesh/receipt`;
	parts[parts.length - 1] = 'receipt';
	u.pathname = parts.join('/');
	u.search = '';
	u.hash = '';
	return u.toString();
}

/** The exact bytes signed for a query: {ts}\nPOST\n/mesh/receipt\n{asker}\n + raw body. */
export function receiptSigningBytes(timestamp, asker, rawBody) {
	return Buffer.concat([Buffer.from(`${timestamp}\nPOST\n/mesh/receipt\n${asker}\n`, 'utf8'), Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8')]);
}

/** Signature over the receipt signing input — standard base64 Ed25519 (never body-only). */
export function signReceiptQuery(privateKey, timestamp, asker, rawBody) {
	return sign(null, receiptSigningBytes(timestamp, asker, rawBody), privateKey).toString('base64');
}

/** Verify ONLY the receipt signing input. No body-only fallback is reachable here (V7b → 401). */
export function verifyReceiptQuery(publicKeyInput, timestamp, asker, rawBody, signatureB64) {
	const key = loadPublicKey(publicKeyInput);
	if (key === null) return false;
	if (typeof timestamp !== 'string' || timestamp === '') return false;
	if (typeof asker !== 'string' || asker === '' || asker.includes('\n') || timestamp.includes('\n')) return false;
	let signature;
	try {
		signature = Buffer.from(String(signatureB64 ?? ''), 'base64');
	} catch {
		return false;
	}
	if (signature.length !== 64) return false;
	try {
		return verify(null, receiptSigningBytes(timestamp, asker, rawBody), key, signature);
	} catch {
		return false;
	}
}

/** The two legal bodies, compact JSON, exactly the bytes that are signed. */
export function receiptQueryBody(query) {
	if (query.kind === 'message') return JSON.stringify({ message_id: query.messageId, target_agent: query.targetAgent });
	return JSON.stringify({ latest: true, target_agent: query.targetAgent });
}

/** Parse + validate a 200 body into a trusted answer; anything unexpected is `unknown`. */
export function classifyReceiptAnswer(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return { answer: 'unknown', reason: 'unparsable 200 body' };
	if (body.protocol !== RECEIPT_PROTOCOL) return { answer: 'unknown', reason: `unrecognised protocol ${JSON.stringify(body.protocol)}` };
	if (body.answer !== 'state' && body.answer !== 'absent' && body.answer !== 'unknown') return { answer: 'unknown', reason: `unrecognised answer ${JSON.stringify(body.answer)}` };
	if (body.answer === 'state') {
		if (typeof body.message_id !== 'string' || typeof body.state !== 'string') return { answer: 'unknown', reason: 'state answer missing required fields' };
	}
	return body;
}

/**
 * Ask a peer for the predecessor (`latest`).
 * Returns the parsed 200 body (answer state|absent|unknown) with `reason`/`alert` on failures.
 * NEVER throws: every transport outcome maps to `unknown`.
 */
export async function queryPredecessor({
	peerUrl,
	targetAgent,
	asker,
	privateKey,
	timeoutMs = 6000,
	fetchImpl = globalThis.fetch,
	now = () => Date.now(),
}) {
	const url = receiptUrlFrom(peerUrl);
	if (!url) return { answer: 'unknown', reason: 'no derivable receipt URL' };
	const rawBody = receiptQueryBody({ kind: 'latest', targetAgent });
	const timestamp = String(Math.floor(now() / 1000));
	let signature;
	try {
		signature = signReceiptQuery(privateKey, timestamp, asker, rawBody);
	} catch (error) {
		return { answer: 'unknown', reason: `could not sign the query: ${error?.message ?? error}` };
	}
	let response;
	try {
		response = await fetchImpl(url, {
			method: 'POST',
			headers: {
				'X-Mesh-From': asker,
				'X-Mesh-Timestamp': timestamp,
				'X-Mesh-Signature': signature,
				'Content-Type': 'application/json',
			},
			body: rawBody,
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		return { answer: 'unknown', reason: `transport: ${error?.name ?? 'error'}: ${error?.message ?? error}` };
	}
	const status = response.status;
	if (status === 200) {
		let body;
		try {
			body = await response.json();
		} catch {
			return { answer: 'unknown', reason: 'unparsable 200 body' };
		}
		return classifyReceiptAnswer(body);
	}
	if (status === 404) return { answer: 'unknown', reason: '404 — the peer has no receipt endpoint' };
	if (status === 429) return { answer: 'unknown', reason: '429 — rate limited by the peer' };
	if (status >= 500) return { answer: 'unknown', reason: `${status} — the peer's server failed` };
	if (status === 400 || status === 401 || status === 403) return { answer: 'unknown', reason: `${status} — misconfiguration or auth (logged alert)`, alert: true };
	return { answer: 'unknown', reason: `${status} — unrecognised status` };
}

/**
 * §A7 compose-time pre-send check. `outgoing` = {action, reply, ref}; `targetAgent` = the peer.
 * Returns {allowed:true, predecessor, decision} or {allowed:false, refusal, decision}.
 */
export async function preSendCheck({
	outgoing,
	peerUrl,
	targetAgent,
	asker,
	privateKey,
	maxAgeS = BLOCK_DEFAULT_MAX_AGE_S,
	timeoutMs = 6000,
	fetchImpl = globalThis.fetch,
	now = () => Date.now(),
}) {
	const tmax = Number.isFinite(maxAgeS) && maxAgeS >= BLOCK_MIN_MAX_AGE_S ? maxAgeS : BLOCK_DEFAULT_MAX_AGE_S;
	const predecessor = await queryPredecessor({ peerUrl, targetAgent, asker, privateKey, timeoutMs, fetchImpl, now });
	const decision = blockDecision({ outgoing, predecessor, maxAgeS: tmax });
	if (decision.block) {
		return { allowed: false, refusal: blockRefusal({ targetAgent, predecessor, maxAgeS: tmax }), decision, predecessor };
	}
	return { allowed: true, predecessor: predecessorView(predecessor, targetAgent), decision, answer: predecessor };
}
