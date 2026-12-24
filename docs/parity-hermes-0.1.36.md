# Parity matrix — dsh-fleet-mesh 0.7.0 vs hermes-mesh 0.1.36

**WO-20261225-7** · baseline `dsh-fleet-mesh` 0.6.1 (`5b97b76`) → **0.7.0** · reference `hermes-mesh`
0.1.36 (`1706714`, `hermes_mesh/`) and the fleet specs:

- sessions/1: `fleet/artifacts/sessions-1-20261222/SPEC.md` rev 4, `VECTORS.md`, `DESIGN-NOTES.md`
  (hermes 0.1.35, commit `977bf4d`).
- inbound coalescing: `hermes_mesh/coalesce.py` (0.1.29), archive locator 0.1.30
  (`fleet/artifacts/mesh-backpressure-20261024/*`), and the A2A-Volume pointer commits
  `0517dcb` / `cd4f5ac` in `_hf-lily` (non-urgent mail is coalesced; ~120 s window + 30 s tick).
- pending-reply marker: `hermes_mesh/pending_replies.py` (0.1.32, `8acc407` / `2ee13df`).

Legend: **BUILT** = implemented in 0.7.0 and covered by a suite · **N/A** = the feature has no
DSH counterpart because the substrate does not have the thing it routes over (reason given) ·
**OUT-OF-SCOPE** = deliberately not in this work order · **EXISTING** = already present in ≤0.6.1 ·
**DIFFERENT** = implemented with a deliberate DSH-specific difference (reason given).

Totals for 0.7.0: **19 suites, 1,139 checks** (16 existing suites = 797, unchanged; new
`doors` 102, `coalesce` 156, `pending-reply` 84).

---

## 1. sessions/1 — doors (Part A protocol; hermes 0.1.35)

DSH is **single-seat per agent**: one listener serves the `agents:` map, and an envelope for
`to: <agent>` lands in the one live session resolved by effective preset + `seatCwd` (or the
configured `sessionId`). There is no hermes `session_map` of named chat rooms. Part A §A6 says a
substrate that has not implemented the advert shows **no `doors`** and a sender must not refuse on
absence; that is DSH's posture: **doors advert: N/A / none emitted**.

| # | feature | hermes 0.1.36 | dsh 0.6.1 | dsh 0.7.0 |
|---|---|---|---|---|
| A1 | `doors` roster on every dict `latest` answer (state/absent/unknown) | BUILT (`adapter._doors_roster`) | none | **N/A** — no `session_map` on DSH; `answerReceipt` emits no `doors` key (asserted: `test/doors.test.mjs` AC2). Part A §A6 compliant. |
| A1 | roster derived from `session_map` + `session_use_when` + `default_door`; `main` reservation; invalid default → reserved `main`; `main` key dropped; names grammar/200-char collapse (AC1, AC9, AC14) | BUILT | none | **N/A** — derivation is the hermes binding; DSH has no mapping to derive from. DSH's *sender* consumes such a roster verbatim (tested with the D1/D6 shapes). |
| A2 | `door_required` on unnamed send to a roster-owning peer; `unknown_door` on unknown name | BUILT (`session_relay._door_refusal`) | none | **BUILT** — `lib/doors.mjs: doorRefusal()` + `mesh_send` (`lib/tools.mjs`). Refusal carries `error`, `nothing_sent:true`, `target_agent`, `doors` verbatim, `hint` with each real `session="<name>"` plus `session="main" (the default room)`; `unknown_door` echoes the bad name. |
| D1 | door check is the **FIRST** pre-send refusal — after argument validation, before predecessor/budget checks | BUILT | none | **BUILT** — `mesh_send` validates `session`/`from_session` tokens first, then one `latest` query, then `doorRefusal`, then `blockDecision` and the standing budget. Tested with a blocking predecessor + roster (`door_required` wins) and `session="work"` reaching `predecessor_unprocessed`. |
| A2 | `session="main"` always legal | BUILT | none | **BUILT** on the sender: `main` passes any roster and travels as `[session:main]`. Inbound `session` routing is **N/A** (no map; see A5). |
| A2 | doorless / absent roster / `unknown` answer / malformed roster never refuses (skew) | BUILT | none | **BUILT** — `doorRefusal` only refuses when `answer` is `state`/`absent` **and** `doors` is a non-empty list with at least one string name. An `unknown` answer carrying doors is ignored (AC7). |
| A3 | `from_session` token on the envelope; reply copies request's `from_session` into its own `session` | BUILT | envelope parses `from_session`; sender could not emit it | **BUILT** — `mesh_send` accepts `session` + `from_session` (validated against the envelope-token alphabet) and `buildSignedRequest` emits them in canonical order `[session:…][from_session:…]`. The reply side is the sender's choice: the receiving agent reads the rendered door and calls `mesh_send({session:<door>})`. |
| A3/B2 | delivered text renders `[from_session:<name>]` beside the sender | BUILT (`_format_display_text`) | not rendered | **BUILT** — `deliver.renderPrompt` renders `[mesh from <sender> [from_session:<name>] · id … · action … · reply …]`; absent `from_session` keeps the byte-identical old header. |
| A4 | `mesh_sessions(agent)` read-only peek → `{agent, answer, doors, doorless}`; sends nothing | BUILT (tool + `handle_mesh_sessions`) | none | **BUILT** — 7th tool (`lib/tools.mjs`), one signed `latest` query via `queryPredecessor`; `doorless` true/false/null as specified; unknown/unreachable → `doors:[]`, `doorless:null`, `error`; no message, no delivery, no receipt row. CLI: `scripts/mesh-sessions.mjs`. |
| A8 | `session="<door>"` routes to that mapped chat | BUILT | none | **N/A** — no `session_map`; the inbound `session` token is parsed and validated (envelope) but does not reroute DSH delivery. A DSH agent receiving `[session:work]` still lands in its one live session. |
| A5 | `delivers_as_platforms` unchanged; no-map seat untouched | BUILT | n/a | **N/A** (hermes-only binding). DSH delivery matrix is unchanged. |
| A6 | doors × coalesce: digest drops the stored session; not door-routed | OUT-OF-SCOPE (hermes too) | n/a | **OUT-OF-SCOPE** (SPEC §A6/B3) — digest rows drop `session`/`from_session`; a coalesced digest is not door-routed. |
| B | `mesh_send` tool docstring names the door refusal shape; `mesh_sessions` descriptor/registration/health count | BUILT | 6 tools | **BUILT** — `mesh_send` description documents `door_required`/`unknown_door`/`main`/`pending_reply`; `mesh_sessions` descriptor + registration; `/mesh/health` `tools.expected` 6 → **7** (list, send, sync, register, deregister, status, sessions); roundtrip tool-count assertions updated. |

### Part C acceptance criteria mapping (DSH-applicable)

| AC | hermes fixture | DSH covering check |
|---|---|---|
| AC1 | doors derived from session_map | **N/A** (no map). DSH consumes the D1 roster verbatim; D6 shape tested. |
| AC2 | no session_map → no `doors` key | **BUILT/TESTED**: `answerReceipt` latest for a DSH agent has no `doors`; `mesh_sessions` would read it doorless. |
| AC3 | unnamed send → `door_required`, roster + ready calls, nothing delivered | **BUILT/TESTED**: hint names each real door + main; 0 POSTs; pending_reply still attached. |
| AC4 | `session="nope"` → `unknown_door`, bad name echoed, nothing delivered | **BUILT/TESTED** (also case-exact `Main`/`Work`). |
| AC5 | `main` always legal; literal `main` map key can't reroute | Sender half **BUILT/TESTED** (`main` passes; `Main` refuses). Map-key half **N/A**. |
| AC6 | doorless seat: unnamed send still lands | **BUILT/TESTED**: delivered, no `[session:]` token emitted. |
| AC7 | answer without doors / `unknown` → no refusal | **BUILT/TESTED** (absent without doors, state doorless, unknown+roster, doorless answer). |
| AC8 | `session="work"` delivers/routes; receipt reports session | Sender half **BUILT/TESTED** (`[session:work]` travels, delivered). Routing half **N/A**. |
| AC9 | no `default_door` → reserved `main` default | **N/A** (advert). Sender consumes such a roster: `doorRefusal` passes `work`/`main`, names them in the hint. |
| AC10 | `mesh_sessions` shape, doorless, unknown, sends nothing | **BUILT/TESTED**: roster / doorless / unknown+roster / unreachable / missing peer / missing arg; 1 receipt query, 0 receives, 0 receipt rows. |
| AC11 | from door `work`; reply `session="work"` lands in it | **BUILT/TESTED** for token carriage + display + reply send (`session=work, from_session=main`). Inbound routing half **N/A** (single seat). |
| AC12 | mutation: remove check → AC3 red; remove advert → AC1 red; drop `main` → AC5 red | Sender mutation arms **TESTED** in pure logic (no roster → no refusal; `main` passes while `Main` refuses). Advert mutation **N/A** on DSH. |
| AC13 | delivered text renders `[from_session:<name>]` | **BUILT/TESTED** against a real signed handler receive; absent token adds nothing. |
| AC14 | literal `main` key dropped; invalid default → reserved main | **N/A** (advert); consumer tested with a D6 roster. |

---

## 2. Inbound coalescing / A2A Volume (hermes 0.1.29 + archive-locator 0.1.30)

Receiver-side, opt-in (`coalesce.enabled`, default **false** like hermes). Configuration
(`normalizeConfig().coalesce`):

```json
{ "enabled": false, "window_seconds": 600, "max_items": 25, "preview_chars": 700,
  "sweep_seconds": 30, "dir": "<dirname(receiptsFile)>/pending" }
```

Defaults mirror hermes's `DEFAULT_WINDOW_SECONDS=600`, `DEFAULT_MAX_ITEMS=25`,
`DEFAULT_PREVIEW_CHARS=700` (hermes's loop tick is 30 s). A DSH deployment may set
`enabled: true` and `window_seconds: 120` — the fleet's deployed window (A2A Volume commits
`0517dcb`/`cd4f5ac`); that is a deployment value, not the shipped default. `config.example.json`
carries the opt-in block.

| # | feature | hermes 0.1.36 | dsh 0.6.1 | dsh 0.7.0 |
|---|---|---|---|---|
| 1 | non-urgent (`action:info`, `reply:no`/empty) stored, NOT a turn; HTTP accepted shape | BUILT, 202 `{status:"accepted", delivery_id, coalesced:true, pending}` | none | **BUILT** — `lib/coalesce.mjs` + receive route. **DIFFERENT**: DSH answers **200** (not 202) with the same body; DSH's sender accepts any 2xx and existing receivers answer 200 for an accepted envelope. |
| 2 | urgent never delayed: `action:do` OR `reply != no` flushes peer's pending FIRST (one digest turn, oldest first), then delivers urgent immediately; order preserved | BUILT | none | **BUILT** — receive route awaits `queueFlush()` before normal delivery; per-(target,peer) promise chain serialises tick vs urgent. Tested with action=do and reply=yes: digest turn precedes urgent turn; both older items in order. |
| 3 | due trigger = OLDEST item older than `window_seconds`, checked every `sweep_seconds` (30 s default); steadily-talking peer still flushed ~per tick | BUILT | none | **BUILT** — `Coalescer.due(now)` (same semantics); `setInterval` sweep started in `createMeshHandler` when enabled, `unref()`d; `handler.coalesce.flushDue/flushPeer/stop` is the test/observability seam. Tested with a 0.25 s window / 0.05 s tick and one arming call. |
| 4 | durable per-peer pending JSONL; survives restart; oldest-first; nothing dropped | BUILT (`~/.hermes/mesh-pending/<agent>/`) | none | **BUILT** — `<coalesce.dir>/<target-agent>/<percent-encoded-peer>.<sha1-8>.jsonl`; per-target root matches hermes's per-agent root (DSH serves several agents on one listener); collision-safe stem incl. case-fold hash; crash-torn tail repair; malformed/non-object rows skipped for reading and preserved verbatim by `take()`. |
| 5 | `max_items` 25 per digest; rest stays on disk; digest says how many held + pending path | BUILT | none | **BUILT** — `buildDigest` caps at `max_items`; body carries `(N more held on disk — <path>)`; next flush carries the rest. |
| 6 | previews cut at `preview_chars` 700; `truncated=yes remaining_chars=N` / `truncated=no`; `[…]` suffix | BUILT | none | **BUILT** — same marker text, `.rstrip()` before ` […]`; a one-item digest over the limit is marked too; an urgent body is never truncated/marked. |
| 7 | archive copied BEFORE composing; truncated rows copied to `.delivered/<stem>.jsonl`; marker `full_text=<path> offset=<n> length=<n> sha=<sha256>`; archive holds only truncated items of the first `max_items` rows | BUILT | none | **BUILT** — `archiveBatch()` append-only copy, byte offset/length/measured sha256; `.delivered/` is a separate directory so a peer named `foo.delivered` can never collide with `foo`'s archive. Footer names the archive. |
| 8 | archive copy failure → digest still delivered with `full_text=unavailable` (no path), rows stay; retry COPY only (no duplicate digest) up to `ARCHIVE_RETRY_MAX=8`; past bound ONE final digest `full_text=lost` + rows taken | BUILT | none | **BUILT** — in-memory per-(target,peer) `archiveDegraded {n, attempts}`; retry archives `limit=n` then takes; abandonment digest pinned to the same `n`; tested unavailable → 8 failed retries → lost, and unavailable → retry-ok (no second digest, rows taken). |
| 9 | `resolve_archive_locator` → `resolved` / `expired` / `unpinned` / `broken`; never raises, never partial | BUILT (tuple) | none | **BUILT** — `resolveArchiveLocator(locator)` returns `{outcome, rows}` (JS idiom; same four outcomes, same validation: partial pin → broken, bool/float/negative range → broken, non-file → broken, missing/short/hash-mismatch → expired, path-only → unpinned, full parse or nothing). |
| 10 | archive rotation at 16 MB / 30 days, keep ≤3 generations, 30-day floor outranks the cap (young excess kept) | BUILT | none | **BUILT** — rename whole file to `<stem>.<localtimestamp>[.n].jsonl`, prune oldest beyond 3 only when older than 30 days. Old pins resolve **expired** after rotation (range holds new bytes → sha refuses). |
| 11 | `peers()` skips `.delivered/`; percent-decoded; case-fold safe; archive never a peer | BUILT | none | **BUILT** — listed only root-level `*.jsonl`; stem suffix stripped + `decodeURIComponent`; `peerStem` appends 8-hex sha1 of raw name. |
| 12 | receipt/1 bookkeeping: `delivered` row at coalesce intake (session null); `turn_started` at the take; `turn_completed`/`turn_aborted` terminal for **every** item the digest carried; DSN kinds preserved | BUILT | none | **BUILT** — `delivered` at intake; digest prompt carries a pre-minted message id and one `[mesh from … id <item>]` marker per item; take matches all awaiting entries → one `turn_started` per item; turn end → `turn_completed`/`turn_aborted` per item; `kind` from the pending row. `activityOf` still skips DSN rows. |
| 13 | at-least-once: digest enqueued before take; a stranded digest is restored on disconnect/shutdown | BUILT (queue + `restore()`) | none | **DIFFERENT/BUILT** — DSH has no in-memory inbox queue: delivery is awaited; `take()` runs only AFTER the agent accepted the digest. A crash between delivery and take redelivers the digest (at-least-once); `restore()` exists for parity/tests but the runtime has no taken-but-undelivered window to restore. |
| 14 | restart reconciliation: a `delivered` row still in the coalescer pending queue stays `delivered` (not aborted); a digest stranded in the session inbox maps back to all its item ids | BUILT | none | **BUILT** — `reconcileReceipts()` scans all coalescer queues and skips abort for pending ids; `scanDurableInbox`/`envelopeIdsFromText` read every item marker of a digest prompt, so a digest user message held in a session log backs ALL its items across restart. Tested both (pending queue restart; digest-in-inbox restart then take). |
| 15 | coalesced inbound `finding=1` still counts on the inbound half of the standing budget | BUILT | n/a | **BUILT** — recorded at coalesced intake (only when accepted; DSNs never count). |
| 16 | coalesce add failure never loses the message: fall through and deliver directly | BUILT | n/a | **BUILT** — store write exception → warn, then normal policy/delivery path for that envelope. |
| 17 | duplicate message id while pending is not stored twice | BUILT | dedupe in policy | **BUILT** — duplicate is decided first and returns the existing 200 `{status:'refused', delivered:false, code:'duplicate'}`; the stored row is untouched. |
| 18 | archive/metrics counters in `mesh_health` (`archive/*`: write-failed, abandoned, pruned, cap-exceeded) | BUILT (`metrics`) | no metrics framework | **DIFFERENT** — no metrics category is added (DSH has no metrics sink); failures are emitted as `log` warnings, `/mesh/health` reports the coalesce config, and tests observe `handler.coalesce.archiveDegraded`. |
| 19 | legacy archive sweep / big-int JSON edge / queue-full busy | BUILT (Python-specific) | n/a | **N/A** — no legacy archive layout exists on DSH (the `.delivered/` layout ships with the feature); no Python 4300-digit int limit in JS (`JSON.parse` yields Infinity → due() degrades to instantly due). DSH's inbox is the harness's durable projection (no fixed-size queue → no QueueFull branch; a failing agent returns 503 and the pending rows stay). |
| 20 | doors × coalesce | OUT-OF-SCOPE | n/a | **OUT-OF-SCOPE** per SPEC §A6/B3. Digest rows drop `session`/`from_session`. |
| 21 | outbox retry / shutdown drain / `_closing` guard | BUILT | no outbound spool | **N/A** — DSH has no outbound spool (by design; see README "What it does NOT do") and no background queue to drain. |

---

## 3. Pending-reply marker (hermes 0.1.32, `pending_replies.py`)

DSH ledger: **`<dirname(receiptsFile)>/pending-replies.json`** by default (config
`pendingRepliesFile`; hermes: `<profile>/mesh-pending-replies.json`). Shape mirrors hermes:
`{version:1, pending:[{id,peer,action,thread,sent_at}], overrides:[{peer,at,reason,cleared:[ids]}]}`.
Failure marker: `<ledger stem>.write-failures.json`; lock: `<ledger>.lock` (exclusive create, stale
after 10 s, released after each write); writes are tmp + fsync + atomic rename.

| # | feature | hermes 0.1.36 | dsh 0.6.1 | dsh 0.7.0 |
|---|---|---|---|---|
| 1 | every `mesh_send` response carries `pending_reply` — clear / pending {count, oldest{id,sent_at,age_s}, note} / unknown {note}; state always printed | BUILT | none | **BUILT** — wrapper in `createToolDescriptors` computes the view BEFORE the impl and attaches it to every return (including not-configured, invalid args, unknown peer, door refusal, predecessor/budget refusal, delivered, failed). |
| 2 | computed PRE-send: a reply=yes never answers "pending" because of itself | BUILT | none | **BUILT** — first reply=yes reads clear, marker written after (or on unconfirmed); next send reads pending. |
| 3 | failed check reads `unknown`, never clear: corrupt/unreadable ledger; missing ledger while write failures on record | BUILT | none | **BUILT** — `check()` returns unknown with `note` containing `NOT a clear` / `absence is not evidence of clear`. |
| 4 | set when `reply=yes` delivered | BUILT | none | **BUILT** — after `deliverTo ok`, `noteSent(id, peer, {action})`. |
| 5 | set when delivery UNCONFIRMED; hard failure/refusal does not | BUILT (UNCONFIRMED) | none | **BUILT** — DSH's unconfirmed case is `deliverTo` returning `code:"unreachable"` (transport error/timeout); 401/403/4xx/5xx/busy do not set. |
| 6 | cleared by an inbound message whose `ref` matches the id — whatever its reply value — sender must match | BUILT | none | **BUILT** — receive route, after authentication, before delivery decision: `clearByRef(ref,{sender})`. Wrong sender/empty/unmatched ref clears nothing. |
| 7 | cleared by `reply=end` from that peer | BUILT | none | **BUILT** — `clearForPeer(sender)`. |
| 8 | DSN clears nothing | BUILT | none | **BUILT** — `X-Mesh-DSN: 1` skips both clear paths (and gets a terminal dsn receipt row). |
| 9 | explicit recorded `override_pending` (non-empty reason) clears that peer's entries, appends `{peer, at, reason, cleared}`; whitespace is not an override; echo `overridden` from the RECORD; refused sends never echo it; override write failure echoes false | BUILT | none | **BUILT** — `mesh_send` parameter `override_pending`; applied after the predecessor check and before delivery; `pending_reply.overridden` set from `applyOverride()`'s result; whitespace/refused sends record nothing; failed write → `overridden:false` and the send still proceeds (warn only). |
| 10 | no TTL decay; stale marker warns but never refuses | BUILT | none | **BUILT** — no expiry; a 10-day-old entry still reads pending and the send is delivered. |
| 11 | write failures are LOUD: logger warning, counter, durable marker; a corrupt ledger is quarantined by a mutating op | BUILT | none | **BUILT** — `noteWriteFailure` logs `pending-reply marker write FAILED ... NOT on file`, bumps in-memory floor, persists `.write-failures.json`; `.corrupt` quarantine. |
| 12 | health surfaces `pending_reply_write_failures` and an admin clear (`mesh_health action="clear-pending-reply-failures"`) | BUILT | none | **DIFFERENT** — `GET /mesh/health` gains `pending_reply: {write_failures, last_failure_at}`; there is no `mesh_health` tool on DSH and no admin clear route for this marker (receipt's `mesh-receipts.mjs clear-failures` is receipt-only). The durable marker + counter are the loud signal. |
| 13 | outbox-delivered reply=yes sets the marker | BUILT | no outbound spool | **N/A** — DSH has no outbox. |
| 14 | thread lease / `thread` argument recorded on pending entries | BUILT (`open_threads`) | no thread ledger | **N/A** — DSH envelope parses `thread` (flex) but has no thread ledger/lease; pending entries carry `thread:null`. |

---

## 4. Earlier hermes features (already present on DSH before 0.7.0)

| feature | hermes 0.1.36 | dsh 0.7.0 |
|---|---|---|
| Ed25519 envelope, signing, JSON canonical wire, raw-form tolerance | BUILT | **EXISTING** (0.1–0.3) |
| Delivery policy (wake list, per-turn cap, wake budget, runaway breaker, duplicate dedupe) | hermes has no wake policy (intake signature is the allowlist) | **EXISTING, DIFFERENT** — DSH-specific safety layer (`lib/policy.mjs`); digest turns obey the same policy (a refused digest stays on disk). |
| receipt/1 store/answer/block/entitlement/rate-limit/write-failure marker | BUILT | **EXISTING** (0.3.x–0.4; incl. `active`/`last_completed` in 0.6.0) |
| standing/1 tokens + (pair,path) finding budget + carrier | BUILT (0.1.33) | **EXISTING** (0.4.0) |
| `mesh_status` family-roster liveness | BUILT (0.1.34) | **EXISTING** (0.5.0/0.5.1) |
| seat activity on `latest` | BUILT (0.1.36) | **EXISTING** (0.6.0) |
| `mesh_list`, `mesh_send`, `mesh_sync`, `mesh_register`, `mesh_deregister` | BUILT | **EXISTING** + doors/pending args on `mesh_send` |
| `mesh_health` tool | BUILT | **DIFFERENT** — `GET /mesh/health` route (no mesh tool); gains `pending_reply` + `coalesce` blocks in 0.7.0 |
| `mesh_receipt` tool | BUILT | **N/A** — DSH has no `mesh_receipt` tool; the receipt endpoint is a signed HTTP route + `scripts/mesh-receipts.mjs` admin. |
| `mesh_refresh_identities` tool | BUILT | **N/A** — DSH has no identity cache to clear (reads the identity store per call; key cache 60 s is internal). |
| `mesh_publish` tool | BUILT | **N/A** — hermes-only vault publication. |
| outbound spool / outbox retry / DSN emission / Telegram float | BUILT | **OUT-OF-SCOPE / DIFFERENT** — DSH deliberately has no outbound spool and does not emit DSNs (it consumes `X-Mesh-DSN`); failure is reported informatively to the sender. |
| open-thread leases, busy gate, `THREAD_CLOSED`, terminator release, thread registry | BUILT (`open_threads.py`) | **N/A / OUT-OF-SCOPE** — no thread ledger on DSH; `reply=end` passes through; the predecessor block is the only send gate. |
| per-sender inbound rate limit / DSN rate limit | BUILT | **DIFFERENT** — DSH relies on allow-list + wake/cap/runaway policy; receipt queries are rate-limited (60/min per authenticated asker). No per-sender envelope rate limit. |
| Python-specific edge guards (huge ints, flock, `OverflowError`) | BUILT | **N/A** — JS single-threaded sync storage; JS `JSON.parse` has no int-digit limit; `Infinity` timestamps degrade to instantly due. |

### Intentionally different (summary)

1. **No doors advert** — DSH is single-seat; only the sender/display half of sessions/1 applies.
2. **Coalesced HTTP answer is 200**, body mirrors hermes (`status:"accepted"`, `delivery_id`,
   `coalesced:true`, `pending`), not 202.
3. **Pending root is per target agent then per peer** (`<coalesce.dir>/<agent>/<stem>.jsonl`) —
   hermes runs one adapter per agent, so its per-profile root is equivalent; DSH hosts several
   agents on one listener and must not merge their queues.
4. **Digest delivery follows DSH's delivery matrix** (`followup` if wake-listed, else `inject`;
   policy cap/runaway can defer it, leaving rows on disk) instead of hermes's unconditional
   gateway turn. `take()` is after delivery (no in-memory queue), so a crash duplicates rather than
   loses (at-least-once).
5. **Pending-reply health** is a counter on `/mesh/health`; no `mesh_health` tool / clear action.
6. No metrics categories for archive counters (logs + internal degraded map instead).

---

## 5. Verification

- `node test/doors.test.mjs` — 102 checks: pure door logic (AC3–AC7, AC9/AC14 consumer,
  AC12 mutation arms, AC13 render), AC2 no-advert, real tools against a loopback stub peer (door
  refusals, D1 order, `main`, case-exactness, doorless/skew, `from_session`, `mesh_sessions`
  read-only), and a real handler receive for `[from_session:<name>]` (AC13).
- `node test/coalesce.test.mjs` — 156 checks: pure Coalescer (urgent matrix, wait/due, cap,
  overflow, restart, peer-name collision, malformed/torn rows, archive pins + four locator
  outcomes, rotation + 30-day floor), config defaults, `enabled=false` today's behaviour, and
  handler flows (store → urgent flush-first order, reply=yes flush-first, tick window, max_items,
  previews/pins, archive unavailable → retry → lost, copy-retry-ok, durable restart, digest in the
  durable inbox across restart, cancelled digest aborts every item, coalesced finding budget,
  receipts).
- `node test/pending-reply.test.mjs` — 84 checks: ledger rule (set/check/age/no-TTL/clear by
  ref/sender/end/override/append-only), failed reads & loud write failures, pre-send view on every
  mesh_send path, delivered/unconfirmed set, hard-failure no-set, whitespace/refused override
  rules, 10-day stale marker, and wired inbound clears (ref, reply=end, sender match, DSN excluded).
- All 16 existing suites remain green; `roundtrip` tool-count assertions were updated six → seven.
