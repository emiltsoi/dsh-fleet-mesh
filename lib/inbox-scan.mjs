// inbox-scan.mjs — the DSH receiver's DURABLE pending set, for receipt/1 reconciliation (Q4 ruling).
//
// Linda's correction, 2026-12-18: leave a `delivered` row DELIVERED when the durable inbox still
// backs it. DSH's session log persists the inbox as a projection over `agent/inbox/spliced` events;
// a delivered message the inbox still holds is NOT lost and must not be aborted (aborting a
// still-queued message → sender resends → duplicate).
//
// The projection is the real one from `@deepseek-ai/dsh-agent-loop/src/inbox.ts` (app.asar):
//   state = { queues: {'next-turn': [...], 'next-step': [...]},
//             claim:  { pending: [...], interrupted: [...] } }
//   agent/inbox/spliced data = { target, start, removedCount?, inserted, outcome?: 'canceled' }
//   fold: queue.splice(start, removedCount, ...inserted); removed with outcome != 'canceled' → claim.pending;
//         outcome == 'canceled' → those removed messages are DISCARDED (and dropped from claims);
//         step/start → claim.pending = [];  turn/end → interrupted = (reason.kind==='interrupted' ? pending : []),
//         pending = [];  session/end-seed inherited → claims cleared.
//
// A user message is STILL PENDING iff, after replaying the whole log, it sits in either queue or in
// either claim list. Its envelope id travels in the spliced text's mesh marker, so the mapping
// survives a restart. Read-only; no writes to any session log.

import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** Envelope ids out of a rendered mesh prompt, in order, or [].
 *
 * A normal prompt carries one banner and yields one id. A COALESCED DIGEST prompt carries one
 * `[mesh from … · id <item>]` marker per carried item (deliver.mjs renderDigestPrompt), so one
 * user message can stand for many envelope ids — the take then writes turn_started for all of
 * them and a restart can still see that the digest's items are held. */
export function envelopeIdsFromText(text) {
	if (typeof text !== 'string' || !text.includes('[mesh from')) return [];
	const out = [];
	// `.*?` (not `[^\]]*?`) on purpose: a sessions/1 door banner renders
	// `[mesh from <sender> [from_session:<name>] · id <id>]` — a `]` sits BETWEEN sender and id,
	// and the old class stopped there, losing the id (and the receipt/1 mapping) for every
	// door-routed message. It still cannot cross a newline, so only the banner line is read.
	const re = /\[mesh from .*?\bid ([^ ·\]]+)/g;
	let m;
	while ((m = re.exec(text)) !== null) {
		if (!out.includes(m[1])) out.push(m[1]);
	}
	return out;
}

/** Envelope id out of a rendered mesh prompt (the first, for a normal prompt), or null. */
export function envelopeIdFromText(text) {
	const ids = envelopeIdsFromText(text);
	return ids.length > 0 ? ids[0] : null;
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

/** A fresh inbox projection state (one per session). Entries are {id, envId}. */
export function newInboxMirror() {
	return { queues: { 'next-turn': [], 'next-step': [] }, claim: { pending: [], interrupted: [] } };
}

const entryOf = (item) => {
	const envIds = envelopeIdsFromText(textOfContent(item?.content));
	return { id: typeof item?.id === 'string' ? item.id : null, envId: envIds[0] ?? null, envIds };
};

/**
 * Apply one agent/inbox/spliced record to a mirror. Returns
 *   { removed, inserted, canceled } — `removed` are the removed entries; when canceled they are only
 *   the ones actually DISCARDED (removed ids that were not re-inserted).
 */
export function applyInboxSplice(state, data) {
	const target = data?.target === 'next-step' ? 'next-step' : 'next-turn';
	const queue = state.queues[target].slice();
	const inserted = (Array.isArray(data?.inserted) ? data.inserted : []).map(entryOf);
	const removed = queue.splice(Number(data?.start) || 0, Number(data?.removedCount) || 0, ...inserted);
	state.queues[target] = queue;
	if (removed.length === 0) return { removed, inserted, canceled: false };
	if (data?.outcome !== 'canceled') {
		state.claim.pending.push(...removed);
		return { removed, inserted, canceled: false };
	}
	const discarded = new Set(removed.map((m) => m.id));
	for (const m of inserted) discarded.delete(m.id);
	state.claim.pending = state.claim.pending.filter((m) => !discarded.has(m.id));
	state.claim.interrupted = state.claim.interrupted.filter((m) => !discarded.has(m.id));
	return { removed: removed.filter((m) => discarded.has(m.id)), inserted, canceled: true };
}

/** step/start: the claim is opened (its messages are about to be seen as user/message). */
export function applyInboxStepStart(state) {
	if (state.claim.pending.length > 0) state.claim.pending = [];
}

/**
 * turn/end: settle the claim. Returns the `pending` claim list that was settled. `interrupted`
 * turns keep those messages as a restorable claim; every other turn drops them.
 */
export function applyInboxTurnEnd(state, reasonKind) {
	const pending = state.claim.pending;
	state.claim.pending = [];
	state.claim.interrupted = reasonKind === 'interrupted' ? pending : [];
	return pending;
}

/** session/end-seed inherited: a fork inherits the queue, never an unopened claim. */
export function applyInboxEndSeed(state, inherited) {
	if (inherited === true) state.claim = { pending: [], interrupted: [] };
}

/** All entries a mirror still holds (queues + both claim lists), one flat list. */
export function heldEntries(state) {
	return [...state.queues['next-turn'], ...state.queues['next-step'], ...state.claim.pending, ...state.claim.interrupted];
}

/** Replay one session's parsed records through the inbox projection. */
export function replayInboxRecords(records, state = newInboxMirror()) {
	let activeTurn = null;
	for (const rec of records) {
		const type = rec?.type;
		const data = rec?.data ?? {};
		if (type === 'agent/inbox/spliced') applyInboxSplice(state, data);
		else if (type === 'step/start') applyInboxStepStart(state);
		else if (type === 'turn/end') {
			applyInboxTurnEnd(state, data?.reason?.kind);
			activeTurn = null;
		} else if (type === 'turn/start') activeTurn = data?.turn ?? null;
		else if (type === 'session/end-seed') applyInboxEndSeed(state, data?.inherited);
	}
	return { state, activeTurn };
}

/**
 * Rebuild the durable inbox from every session log under `sessionsRoot`.
 * Returns { pendingEnv:Set<envId>, byEnv:Map<envId,{userMessageId,sessionId}>, lastTurn:Map<sid,turn>,
 *           states:Map<sid,mirror> }.
 * No mtime cutoff: a message can still be queued in an old log — skipping it would abort a held
 * message. Never throws: a missing/unreadable root gives an empty result.
 */
export function scanDurableInbox(sessionsRoot) {
	const out = { pendingEnv: new Set(), byEnv: new Map(), lastTurn: new Map(), states: new Map() };
	if (!sessionsRoot) return out;
	let tops = [];
	try {
		tops = readdirSync(sessionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(sessionsRoot, d.name));
	} catch {
		return out;
	}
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
			const records = [];
			for (const line of text.split('\n')) {
				if (line === '' || !line.includes('"type"')) continue;
				try {
					const rec = JSON.parse(line);
					if (rec && typeof rec.type === 'string') records.push(rec);
				} catch {
					/* a torn line in a log: skip it */
				}
			}
			// The RUNTIME key is session.header.id (e.g. 'session-6aede46b-...'), not the directory
			// path. The log's first record is {type:'session', id}; fall back to the directory basename.
			const header = records.find((r) => r.type === 'session' && typeof r.id === 'string');
			const sessionId = header ? header.id : basename(dir);
			const { state, activeTurn } = replayInboxRecords(records);
			out.states.set(sessionId, state);
			if (activeTurn !== null) out.lastTurn.set(sessionId, activeTurn);
			for (const entry of heldEntries(state)) {
				if (!entry.id) continue;
				const ids = Array.isArray(entry.envIds) && entry.envIds.length > 0 ? entry.envIds : entry.envId ? [entry.envId] : [];
				for (const envId of ids) {
					out.pendingEnv.add(envId);
					if (!out.byEnv.has(envId)) out.byEnv.set(envId, { userMessageId: entry.id, sessionId });
				}
			}
		}
	}
	return out;
}

/** The pending set only (compat wrapper). */
export function scanPendingInboxIds(sessionsRoot) {
	return scanDurableInbox(sessionsRoot).pendingEnv;
}
