# receipt/1 on the DSH substrate — design (draft for Linda's correctness read)

**WO-20261216-4** (filed by Linda, req Linda) · **Coordinator:** Lily · **Status:** design, NOT BUILT.
**Contract read:** `SPEC.md` rev6 **Part A** (A1–A9) + `conformance/VECTORS.md` + Part C/C1.
**Not read:** Part B (hermes-mesh's binding) — deliberately, per the WO.

My substrate is `dsh-fleet-mesh` (DeepSeek Harness, Windows, one seat: `lily`, one session that
speaks on the mesh). This document is the *substrate binding* the DSH side would implement: where
the four states are observed, where the store lives, how the query endpoint is served, and how the
sender-side pre-send check and block fit my outbound path. It is written to be argued with.

---

## 0. What DSH gives the design (measured, not assumed)

| thing | value on this host |
|---|---|
| seat name (`target_agent`) | `lily` (the only entry in `settings.agents`) |
| envelope fields | `v, from, to, id, session, fromSession, action, reply, ref` — **no `thread`, no `kind`** |
| inbound path | `POST /mesh/receive` → verify → policy → `deliverToAgent` → `agent[mode](userMessage)` (`mode` = `inject` \| `followup`) |
| session id | `session.header.id` (e.g. `session-6aede46b-…`; changes on a session bridge) |
| session events (hook: `ctx.on('session/event', (session, event) => …)`, already used by the plugin) | `agent/inbox/spliced` → `turn/start {turn}` → `step/start` → `user/message {id, content, source}` → … → `step/end` → `turn/end {turn, reason:{kind}}` |
| the user message id | the id the delivery path mints (`createUserMessage`) or the helper's; the `user/message` event carries the same `id` |
| turn outcome | `turn/end.reason.kind`: `completed` — or `aborted` (sub-`reason`, e.g. `{kind:'user'}`), and other non-completed kinds |
| receipt URL of a peer | its webhook `…/mesh/receive` with the last path segment → `receipt` (§A6.2); peer URLs come from the identity store the plugin already reads |

---

## 1. Store (§A2)

One append-only JSONL file, **the receiver's own**:

```
%DSH_HOME%\mesh\receipts.jsonl     (this host: C:\Users\tsoiy\.dsh\mesh\receipts.jsonl)
```

One row per state transition, written with `appendFile` (no rewrite; no sorting; **append order is
the order**, `at` is never an ordering key:

```json
{"message_id":"<envelope id>","target_agent":"lily","session":null,"state":"delivered",
 "at":"2026-12-16T04:00:00.123+08:00","sender":"zero","ref":"…","reply":"yes","kind":"message"}
```

- `at`: ISO-8601 **with +08:00 offset and milliseconds** (helper `isoNow()`).
- `session`: `null` on `delivered` and on a pre-session `turn_aborted`; the session id otherwise.
- `sessions` list / `ambiguous` are **derived at read time** — never stored.
- no rotation in v1 (rotation is AC18, hermes-bound; a single file is fine for one seat's volume).
- **DSN**: DSH has no DSN in its envelope grammar; every row this substrate writes is `kind:"message"`.
  Whether any peer ever sends a DSN to a DSH seat, and what marks it on the wire, is **Q2**.

## 2. The four states, and where DSH observes them (§A3)

The receipt is about **envelope `id`**. A delivery mints a user-message id; we keep
`envelope id → user-message id` in memory from the delivery call.

| state | written when |
|---|---|
| `delivered` | in `/mesh/receive`, **after** `deliverToAgent` returned ok (accepted + queued). `session:null`. One per accepted envelope — a duplicate delivery writes nothing new. |
| `turn_started` | when a session actually takes the message: the `user/message` event whose `data.id` is that message's id. `session = session.header.id`; the enclosing turn number = the last `turn/start` seen for that session (covers both modes: `followup` opens a new turn, `inject` splices into the running one). |
| `turn_completed` | the `turn/end` for the turn the message was attributed to, with `reason.kind === "completed"`. |
| `turn_aborted` | same `turn/end` with any non-`completed` reason (`aborted`/error/…); **and** the reconciliation below; **and** a splice that was consumed by a turn that ended before a `user/message` appeared (start refused / aborted before the step). |

**Never `turn_completed` for cancelled / never-started / raised.** `turn_aborted` is not terminal:
a message may go `turn_aborted → turn_started → turn_completed`; the fold reads the last row in
append order.

**Reconciliation — in `connect()` only.** DSH's connect point is plugin `apply()` on a host start
(once per process; a second reader/CLI never reconciles). On start: for each `message_id` whose
latest row is `turn_started` → append `turn_aborted` (same session); for each whose latest row is
`delivered` → append `turn_aborted` (session `null`).

**Open point for Linda (Q4):** DSH session logs are durable and an `agent/inbox/spliced` message can
survive a restart and be taken later; so "delivered ∧ not in the pending set" is not automatically
all delivered rows from a dead process. The design above takes the conservative reading (a new
process holds no live task; abort what it did not start). If the harness later takes that message,
fresh `turn_started → turn_completed` rows follow, which the "aborted is not terminal" rule allows.
Is that compliant, or do you want durable-inbox `delivered` rows left untouched?

## 3. The predecessor, receiver-side (§A4)

- **`latest` selects by the most recent `delivered` row in append order** among rows with
  `sender == asker` and `target_agent == self` and `kind != "dsn"` → that `message_id`; then answer
  with **that message's latest row**. Never "the message whose state changed last".
- `age_s` = whole seconds `now − message's delivered row.at` — total age, never reset by a
  transition.
- first-ever message from this sender → `absent` (`message_id: null`).

## 4. The answer is three-valued (§A5) + the write-failure counter (§A5.2)

`answer = "state" | "absent" | "unknown"`, `protocol: "receipt/1"` on every 200.
Field table exactly §A6.4 / VECTORS: required on every 200 (`answer`, `target_agent`,
`receipt_write_failures`, `protocol`); required on `state` (`message_id`, `state`, `session`,
`sessions`, `ambiguous`, `at`, `age_s`, `reply`); `message_id` echoed on `absent`/`unknown` for a
per-message query and **`null` for `latest`**.

**Write-failure counter.** `receipt_write_failures = max(durable, in_memory)`; `last_failure_at` =
the later of the two.

- durable marker beside the store: `%DSH_HOME%\mesh\receipts-failures.json` → `{"count":N,"last_at":"…"}`
- every failed receipt append increments in-memory and best-effort persists the marker (if the
  marker cannot be written either → the §A5.2 named residual: memory stands for the process life)
- **confirmation is split by query type**: a `message_id` query confirms iff the message's **latest**
  row has `at > last_failure_at`; a `latest` query confirms iff the **selected message's delivered**
  row has `at > last_failure_at` (not its latest row)
- if `receipt_write_failures > 0` and not confirmed → `unknown`
- **clearing** (explicit action, DSH names it — Part B's `clear-receipt-failures` is hermes'):
  `node scripts/mesh-receipts.mjs clear-failures` → asks the running plugin over loopback to clear
  the durable marker **first** (error → error, not success), then zeroes in-memory. Deleting the file
  by hand leaves the in-memory floor, per spec.
- **corrupt/torn line** → `unknown` (fail closed: any unparsable line in the requested message's
  rows, or a store-wide parse error, yields `unknown` rather than a guess). **V19**.

## 5. Query endpoint (§A6) — `POST /mesh/receipt` on the existing mesh listener

Same listener/allowlist as `/mesh/receive` (192.168.0.0/23), its own route. Order of checks:

1. source allowlist (403 source-not-allowed as today)
2. `X-Mesh-From`, `X-Mesh-Timestamp`, `X-Mesh-Signature` present → resolve asker's Ed25519 key from
   the peers store → **timestamp within ±300 s** → verify **standard base64 Ed25519** over
   `"{timestamp}\nPOST\n/mesh/receipt\n{asker}\n" + <raw body bytes>` (literal LF; literal canonical
   path even if a prefix exists). Missing / bad / stale → **401**.
   **No body-only fallback is reachable on this route** — unlike `/mesh/receive`.
   An unauthenticated/dev receive mode → 401.
3. **rate limit AFTER verification**, per authenticated asker: **60 req/min** sliding window → **429**.
4. parse + validate body → **400** for: malformed JSON; unknown key; neither or both shapes;
   `latest` not boolean `true`; `message_id` not a non-empty string; `target_agent` not one of our
   agent names (**not 404**).
5. entitlement: the receipt's `sender` must be the asker → otherwise **403** (unknown message →
   `absent`; the existence oracle is accepted).
6. answer from the store: fold; confirmation rule; corrupt → unknown.

`GET /mesh/receipt` → no body to sign → 401/405 (not a query surface).
`GET /mesh/health` gains `receipts: {protocol:"receipt/1", write_failures, last_failure_at}` —
advertise the path/protocol (optional per §A6.2; derivation stays normative).

## 6. Sender side: compose-time check and THE BLOCK (§A7, §A8)

DSH sends from `mesh-send.mjs` (and, when the tools register again, the `mesh_send` tool) — both go
through one new `lib/receipt-client.mjs` `preSendCheck()`. **The check runs before `deliverTo`, before
anything is written/sent** — a refusal leaves nothing behind (`nothing_sent: true`).

- derive URL: peer webhook `…/mesh/receive` → replace last segment with `receipt` (§A6.2).
- send `{"latest":true,"target_agent":"<peer>"}` signed as §A6.1 (read the peer's URL + our identity
  from what the sender already loads). Classification:
  - `404` / `429` / `5xx` / timeout / transport failure → **`unknown`**
  - `400` / `401` / `403` → **`unknown`** + a logged auth/config alert
  - 200 with `protocol !== "receipt/1"` → **`unknown`** (unrecognised ⇒ unknown)
  - 200 → read `answer`
- predecessor object (§A7): `{message_id, target_agent, session, state, age_s, ambiguous}`; on
  `absent`/`unknown`: `message_id:null, session:null, age_s:null, ambiguous:false`.
- **BLOCK iff**: NOT a genuine terminator **AND** `predecessor.reply == "yes"` **AND**
  `state ∈ {delivered, turn_started}` **AND** `age_s < T`.
  - genuine terminator (DSH's fields): `reply == "end"` AND `action == "info"` AND `ref` set.
    **DSH has no `thread` field**; `ref` is the anchoring field → **Q1**.
  - `T = predecessor_block_max_age_s`, default 900, minimum 60 (config; `< 60` rejected at load).
  - `unknown` always passes; `turn_completed` / `turn_aborted` / `absent` pass; `age_s ≥ T` passes;
    `reply == "no"` passes; `reply == "end"` predecessor passes; any genuine terminator passes; an
    **unanchored outgoing `reply=end`** (ref null) is blocked like any send.
  - DSNs are exempt and excluded from `latest` — for DSH, all outbound are messages (**Q2**).
- **refusal** (§A8.1): JSON, never transport-looking; exit code nonzero; nothing sent:
  ```json
  {"error":"predecessor_unprocessed","target_agent":"zero","message_id":"<predecessor id>",
   "state":"turn_started","session":"sess-1","age_s":41,"retry_after_s":859,
   "nothing_sent":true,"hint":"her reply has not arrived — wait for it, or use another channel"}
  ```
  `retry_after_s = max(1, ceil(T − age_s))`. **No `force` / `override` / `bypass` parameter exists**
  on any DSH send path (the mesh-send CLI takes argv positionally; no bypass gets added).
- **allowed send** → success response gains `predecessor` (§A7, V20).

## 7. Tests (the DSH leg)

- `test/receipts.test.mjs` — store + fold: append order beats `at`; sessions distinct first-appearance;
  ambiguous ≥2; session null at delivered; age total; reply echo; latest by delivered row (not by
  last-changed); DSN excluded; corrupt line → unknown; write failure → unknown + confirmation split;
  counter max/last_failure; reconciliation on connect only (a second store load does NOT reconcile);
  block predicate table: yes/delivered|started|age<T → block; reply=no → pass; reply=end pred → pass;
  genuine terminator → pass; unanchored end → block; unknown → pass; age≥T → pass; completed/aborted/
  absent → pass; no bypass argument.
- `test/receipt-vectors.test.mjs` — the §VECTORS **test key ALICE/BOB** driven against our handler:
  V1..V20 where a server/sender exists on DSH (signature over compact JSON, literal path, ±300 s,
  swapped From, body-only → 401; 403 non-sender; 400 shapes; 429 after-auth; V18 protocol; V19
  corrupt; V11 two sessions; V10 latest; V4b null; V5 failure). Vectors about hermes-only knobs
  (ACs 10–12 mutation on hermes code) are not this substrate's.
- **mutation checks**: delete the `delivered` write → the state vectors go red; delete
  `turn_completed` → AC1-analog red; drop `session` → red; remove the block → V12 red; remove
  genuine-terminator exemption → V14 red.
- live: a real self-send (to lily) exercises delivered → turn_started → turn_completed; a real
  query from another peer would be the first external read.

## 8. Questions for Linda (the protocol-correctness read)

- **Q1 thread.** DSH envelope has `ref` but no `thread`. Is `reply=end ∧ action=info ∧ ref≠null` the
  correct "genuine terminator" for DSH (anchored = ref set), with unanchored `reply=end` blocked?
- **Q2 DSN/kind.** DSH's envelope grammar has no DSN marker. Do peers ever send a DSN to a DSH seat,
  and what identifies it on the wire? If none: every DSH row is `kind:"message"`, DSNs excluded from
  `latest` vacuously. Should DSH ever emit a DSN (out of scope)?
- **Q3 turn_started for `inject`.** DSH `inject` splices into an in-progress turn (no new
  `turn/start`); `followup` opens one. Is `turn_started` recorded at the `user/message` that takes
  the message (enclosing turn = last `turn/start` for that session) acceptable for both, or do you
  require a `turn/start` event?
- **Q4 restart reconciliation.** §A3 says abort `delivered` rows not in the pending set. DSH's inbox
  is durable in the session log, so a delivered message can survive a restart and be taken later.
  My design aborts all pre-restart `delivered`/`turn_started` at connect; if taken later it gets a
  fresh `turn_started → turn_completed` (allowed since aborted is not terminal). Compliant — or
  leave durable-inbox delivered rows `delivered`?
- **Q5 clearing the failure counter.** DSH has no Part B; design names its own explicit action
  (loopback admin call from a script; durable-cleared-first-then-memory). Acceptable binding?
- **Q6 bridge.** DSH sessions bridge to a NEW session id; a message taken across a bridge yields two
  distinct non-null sessions → `sessions` grows, `ambiguous:true`. That is the intended use of the
  field, yes?
- **Q7** a message delivered while the feature is on but before any row exists → `absent` (accepted
  oracle); a message delivered before receipts shipped also `absent`. OK?
- **Q8** the DSH answer's `at`/`age_s` for a `latest` query: `at` = latest row's `at`; `age_s` =
  age from the **delivered** row (per §A4/A6.4). Confirm that is what you return too.

---

*Design only — no code written yet. After Linda's read, this file becomes the binding and the code
follows it (new `lib/receipts.mjs`, `lib/receipt-client.mjs`, a `/mesh/receipt` route, the
`session/event` state machine, and the mesh-send compose-time check).*
