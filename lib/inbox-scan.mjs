// inbox-scan.mjs — the DSH receiver's DURABLE pending set, for receipt/1 reconciliation (Q4 ruling).
//
// Linda's correction, 2026-12-18: leave a `delivered` row DELIVERED when the durable inbox still
// backs it. DSH's session log persists an `agent/inbox/spliced` item; a delivered message the log
// still holds is NOT lost and must not be aborted (aborting a still-queued message → sender resends
// → duplicate).
//
// So at connect we read the session logs: an inserted user message is PENDING iff its id never
// appears as a `user/message` record later in the log. The envelope id travels in the spliced text's
// mesh marker (`[mesh from <sender> · id <id> · action <a> · reply <r>]`), so the mapping survives
// the restart. Read-only; no writes to any session log.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** Envelope id out of a rendered mesh prompt, or null. */
export function envelopeIdFromText(text) {
	if (typeof text !== 'string' || !text.includes('[mesh from')) return null;
	const m = /\[mesh from [^\]]*?\bid ([^ ·\]]+)/.exec(text);
	return m ? m[1] : null;
}

/** Flatten a DSH content value (string | array of blocks | object) to text. */
export function textOfContent(content) {
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) {
		let out = '';
		for (const block of content) {
			if (typeof block === 'string') out += block;
			else if (block && typeof block.text === 'string') out += block.text;
		}
		return out;
	}
	if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
	return '';
}

/** Split a buffer into zstd frames and decompress each; frames can be concatenated by the writer. */
export function decodeSessionLog(buffer) {
	const parts = [];
	let i = 0;
	while (i < buffer.length) {
		const at = buffer.indexOf(ZSTD_MAGIC, i);
		if (at < 0) break;
		let next = buffer.indexOf(ZSTD_MAGIC, at + 4);
		if (next < 0) next = buffer.length;
		try {
			parts.push(zstdDecompressSync(buffer.subarray(at, next)));
		} catch {
			/* a torn trailing frame: keep what did decode */
		}
		i = next;
	}
	return Buffer.concat(parts).toString('utf8');
}

/**
 * The pending set: envelope ids inserted into a session inbox whose user-message id never became a
 * `user/message` record. Scan all session logs under `sessionsRoot` (one zstd per session dir).
 * Never throws: an unreadable root gives an empty set (and the caller decides).
 */
export function scanPendingInboxIds(sessionsRoot) {
	const pending = new Set();
	if (!sessionsRoot) return pending;
	let tops = [];
	try {
		tops = readdirSync(sessionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(sessionsRoot, d.name));
	} catch {
		return pending;
	}
	const now = Date.now();
	for (const top of tops) {
		let subs = [];
		try {
			subs = readdirSync(top, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(top, d.name));
		} catch {
			continue;
		}
		for (const dir of subs) {
			const file = join(dir, 'session.v4.jsonl.zstd');
			let buf;
			try {
				// Only recent logs: a pending inbox item is by construction recent; this keeps the
				// connect-time scan bounded (the live seat's log is ~30 MB of frames).
				if (now - statSync(file).mtimeMs > 14 * 24 * 3600 * 1000) continue;
				buf = readFileSync(file);
			} catch {
				continue;
			}
			let text;
			try {
				text = decodeSessionLog(buf);
			} catch {
				continue;
			}
			const inserted = new Map(); // user message id → envelope id
			const consumed = new Set();
			for (const line of text.split('\n')) {
				if (line === '' || !line.includes('"type"')) continue;
				let rec;
				try {
					rec = JSON.parse(line);
				} catch {
					continue;
				}
				const type = String(rec?.type ?? '');
				if (type === 'agent/inbox/spliced') {
					for (const item of rec?.data?.inserted ?? []) {
						const envId = envelopeIdFromText(textOfContent(item?.content));
						if (envId && typeof item?.id === 'string' && item.id !== '') inserted.set(item.id, envId);
					}
				} else if (type === 'user/message') {
					const id = rec?.data?.id;
					if (typeof id === 'string') consumed.add(id);
				}
			}
			for (const [userMessageId, envId] of inserted) {
				if (!consumed.has(userMessageId)) pending.add(envId);
			}
		}
	}
	return pending;
}
