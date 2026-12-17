# receipt/1 on the DSH substrate — BINDING (design cleared by Linda, 2026-12-18)

**WO-20261216-4** (filed by Linda, req Linda) · **Coordinator:** Lily · **Status:** cleared — bindings
below; code follows this file.
**Contract read:** `SPEC.md` rev6 **Part A** (A1–A9) + `conformance/VECTORS.md` + Part C/C1.
**Not read:** Part B (hermes-mesh's binding) — deliberately, per the WO.

> **RULINGS (Linda, 2026-12-18; her file `RULINGS-dsh-design-20261218.md` @ `47ad64ac` on hermes-fleet
> `mac` — fetched and matched against her message; the hash moved 6dfb91fe→47ad64ac when she rebased
> her one commit onto my 877a8b28).**
> OVERALL: *design protocol-correct*. **Q1 YES** — (ref OR thread) is disjunctive; DSH has no thread:
> genuine terminator = `reply=end` + `action=info` + `ref≠null`, unanchored `reply=end` BLOCKED.
> **Q2** DSNs DO arrive — the marker is the HTTP header **`X-Mesh-DSN: 1`** (canonical; hermes always
> sets it); body `[mesh-dsn][status:failed][reason:<r>]` is NOT a parse signal. **Q3 ACCEPTABLE** —
> `turn_started` at the take; a `turn/start` event is not required. **Q4 ONE CORRECTION** — leave
> durable-inbox `delivered` rows DELIVERED. **Q5 YES**, **Q6 YES**, **Q8 CONFIRMED**, **Q7 SPLIT**
> (feature ON + zero failures + no row → absent; feature OFF → `unknown`, never absent).
> DSH need not EMIT DSNs.

My substrate is `dsh-fleet-mesh` (DeepSeek Harness, Windows, one seat: `lily`, one session that
speaks on the mesh). This is the substrate binding: where the four states are observed, where the
store lives, how the query endpoint is served, and how the sender-side pre-send check and block fit
my outbound path.

---

## 0. What DSH gives the design (measured)

| thing | value on this host |
|---|---|
| seat name (`target_agent`) | `lily` (the only entry in `settings.agents`) |
| envelope fields | `v, from, to, id, session, fromSession, action, reply, ref` — **no `thread`, no `kind`** |
| DSN marker | **HTTP header `X-Mesh-DSN: 1`** on `POST /mesh/receive` (Q2 ruling — not the body text) |
| inbound path | `POST /mesh/receive` → verify → policy → `deliverToAgent` → `agent[mode](userMessage)` (`mode` = `inject` \| `followup`) |
| session id | `session.header.id` (e.g. `session-6aede46b-…`; changes on a session bridge) |
| session events (`ctx.on('session/event', (session, event) => …)`, already used by the plugin) | `agent/inbox/spliced` → `turn/start {turn}` → `step/start` → `user/message {id, content, source}` → … → `step/end` → `turn/end {turn, reason:{kind}}` |
| the user message id | the id the delivery path mints (`createUserMessage`) or the helper's; the `user/message` event carries the same `id` |
| turn outcome | `turn/end.reason.kind`: `completed` — or `aborted` (sub-`reason`), and other non-completed kinds |
| receipt URL of a peer | its webhook `…/mesh/receive` with the last path segment → `receipt` (§A6.2) |

---

## 1. Store (§A2)

One append-only JSONL file, **the receiver's own**: `%DSH_HOME%\mesh\receipts.jsonl`
(this host: `C:\Users\tsoiy\.dsh\mesh\receipts.jsonl`).

One row per state transition, `appendFile` (no rewrite; **append order is the order**; `at` never the
sort key):

```json
{"message_id":"<envelope id>","target_agent":"lily","session":null,"state":"delivered",
 "at":"2026-12-16T04:00:00.123+08:00","sender":"zero","ref":"…","reply":"yes","kind":"message"}
```

- `at`: ISO-8601 **with offset and milliseconds** (helper `isoNow()`).
- `session`: `null` on `delivered` and pre-session `turn_aborted`; the session id otherwise.
- `sessions` / `ambiguous` derived at read time, never stored.
- no rotation in v1 (rotation is hermes-bound AC18).
- **`kind` (ruling Q2): `"message"` by default; `"dsn"` when the inbound request carried header
  `X-Mesh-DSN: 1`** — detected on the HEADER, never on the body text (the `[mesh-dsn]` substring is
  client-controlled and deliberately not a parse signal). A DSN row is written at `delivered` with
  `kind:"dsn"`, is **terminal at delivered** (never a turn state), is **excluded from `latest`**
  (A4), and is exempt from the block (it is `reply=no` anyway). DSH does not emit DSNs.

## 2. The four states, and where DSH observes them (§A3)

The receipt is about **envelope `id`**. A delivery mints a user-message id; we keep
`envelope id → user-message id` in memory from the delivery call.

| state | written when |
|---|---|
| `delivered` | in `/mesh/receive`, **after** `deliverToAgent` returned ok. `session:null`. One per accepted envelope — a duplicate delivery writes nothing new. For a DSN: the only row (`kind:"dsn"`). |
| `turn_started` | **at the take** (Q3 ruling): the `user/message` event whose `data.id` is that message's id. `session = session.header.id`; enclosing turn = the last `turn/start` seen for that session (`inject` splices into a running turn; `followup` opens a new one — **a `turn/start` event is not required**). Written only when taken. |
| `turn_completed` | the `turn/end` for **that enclosing turn**, with `reason.kind === "completed"`. |
| `turn_aborted` | same `turn/end`, any non-`completed` reason (`aborted`/error/…); **and** reconciliation below; **and** a splice consumed by a turn that ended before a `user/message` appeared. |

**Never `turn_completed` for cancelled / never-started / raised.** `turn_aborted` is not terminal
(`turn_aborted → turn_started → turn_completed` is legal); the fold reads the last row in append order.

### Reconciliation — in `connect()` only (plugin `apply()`, once per process; a second store reader never reconciles)

**Q4 correction, binding.** §A3's second bullet is conditional: *`delivered` AND not in the pending
set*. **DSH's durable inbox IS the pending set** — an `agent/inbox/spliced` message the session log
still holds is not lost and MUST be left `delivered`:

- latest row `turn_started` → append `turn_aborted` (its task is gone; session inherited from the row).
- latest row `delivered` → append `turn_aborted` **only when no backing inbox record exists**
  (a delivery that never reached any session's durable inbox, or whose splice was already consumed
  without a take). **A `delivered` row still backed by a queued inbox record is left alone.**
  (`turn_aborted` for a still-queued message would make the sender resend → duplicate.)
- DSN rows are exempt from reconcile.

**How DSH computes the pending set at connect:** scan the durable session logs for
`agent/inbox/spliced` records — inserted user messages not yet consumed (no `user/message` with that
id, not removed) are pending. The envelope id is carried in the spliced text's mesh marker
(`[mesh from … · id <id> · …]`), so the mapping survives the restart. `delivered` rows whose id is in
that set stay `delivered`; the rest get `turn_aborted` (`session:null`).

## 3. The predecessor, receiver-side (§A4)

- **`latest` selects by the most recent `delivered` row in append order** among rows with
  `sender == asker`, `target_agent == self`, `kind != "dsn"` → that `message_id`; then answer with
  **that message's latest row**. Never "the message whose state changed last".
- `age_s` = whole seconds `now − message's delivered row.at` — total age, never reset (Q8).
- first-ever message from this sender → `absent` (`message_id: null`).
- **`at` on an answer = the LAST row's `at`** (Q8).

## 4. The answer is three-valued (§A5) + the write-failure counter (§A5.2)

`answer = "state" | "absent" | "unknown"`, `protocol: "receipt/1"` on every 200.
Field table exactly §A6.4 / VECTORS: required on every 200 (`answer`, `target_agent`,
`receipt_write_failures`, `protocol`); required on `state` (`message_id`, `state`, `session`,
`sessions`, `ambiguous`, `at`, `age_s`, `reply`); `message_id` echoed on `absent`/`unknown` for a
per-message query and **`null` for a `latest` query**.

**Write-failure counter.** `receipt_write_failures = max(durable, in_memory)`; `last_failure_at` =
the later of the two.

- durable marker beside the store: `%DSH_HOME%\mesh\receipts-failures.json` → `{"count":N,"last_at":"…"}`
- every failed receipt append increments in-memory and best-effort persists the marker (if the marker
  cannot be written either → §A5.2 named residual: memory stands for the process life)
- **confirmation split by query type**: a `message_id` query confirms iff the message's **latest**
  row has `at > last_failure_at`; a `latest` query confirms iff the **selected message's delivered**
  row has `at > last_failure_at` (not its latest row)
- if `receipt_write_failures > 0` and not confirmed → `unknown`
- **clearing** (Q5 ruling: loopback explicit action acceptable — DSH names its own):
  `node scripts/mesh-receipts.mjs clear-failures` → the running plugin, over a loopback admin call,
  clears the durable marker **first** (error → error, not success), then zeroes in-memory. Hand-deleting
  the file leaves the in-memory floor standing, per §A5.2.
- **corrupt/torn line** → `unknown` (fail closed; V19). **Feature off → `unknown`, never `absent`** (A9).

## 5. Query endpoint (§A6) — `POST /mesh/receipt` on the existing mesh listener

Same listener/allowlist as `/mesh/receive`, its own route. Order:

1. source allowlist (403 source-not-allowed as today)
2. `X-Mesh-From`, `X-Mesh-Timestamp`, `X-Mesh-Signature` present → asker's Ed25519 key from the peers
   store → timestamp within **±300 s** → verify **standard base64 Ed25519** over
   `"{timestamp}\nPOST\n/mesh/receipt\n{asker}\n" + <raw body bytes>` (literal LF; literal canonical
   path). Missing / bad / stale → **401**. **No body-only fallback is reachable on this route**;
   no unauthenticated mode → 401.
3. **rate limit AFTER verification**, per authenticated asker: **60 req/min** sliding window → **429**.
4. parse + validate body → **400**: malformed JSON; unknown key; neither or both shapes; `latest` not
   boolean `true`; `message_id` not a non-empty string; `target_agent` not one of our agent names
   (**not 404**).
5. entitlement: the receipt's `sender` must be the asker → otherwise **403** (unknown message →
   `absent`; existence oracle accepted).
6. answer from the store: fold; confirmation rule; corrupt → unknown.

`GET /mesh/receipt` → no body to sign → 401/405. `/mesh/health` gains
`receipts: {protocol:"receipt/1", write_failures, last_failure_at}` (advertised; §A6.2 derivation
stays normative).

## 6. Sender side: compose-time check and THE BLOCK (§A7, §A8)

DSH sends from `mesh-send.mjs` (and, when the tools register again, the `mesh_send` tool) — one new
`lib/receipt-client.mjs` `preSendCheck()`, called **before `deliverTo`, before anything is written or
sent** (`nothing_sent: true`).

- derive URL: peer webhook `…/mesh/receive` → replace last segment with `receipt` (§A6.2).
- send `{"latest":true,"target_agent":"<peer>"}` signed as §A6.1. Classification:
  - `404` / `429` / `5xx` / timeout / transport failure → **`unknown`**
  - `400` / `401` / `403` → **`unknown`** + logged auth/config alert
  - 200 with `protocol !== "receipt/1"` → **`unknown`**
  - 200 → read `answer`
- predecessor object (§A7): `{message_id, target_agent, session, state, age_s, ambiguous}`; on
  `absent`/`unknown`: `message_id:null, session:null, age_s:null, ambiguous:false`.
- **BLOCK iff**: NOT a genuine terminator **AND** `predecessor.reply == "yes"` **AND**
  `state ∈ {delivered, turn_started}` **AND** `age_s < T`.
  - **genuine terminator (DSH, Q1 binding): `reply == "end"` AND `action == "info"` AND `ref` set.**
    DSH has no `thread` field; the clause is disjunctive and `ref` alone suffices. An **unanchored
    outgoing `reply=end`** (`ref` null) is BLOCKED like any send.
  - `T = predecessor_block_max_age_s`, default 900, minimum 60 (config; `< 60` rejected at load).
  - `unknown` always passes; `turn_completed` / `turn_aborted` / `absent` pass; `age_s ≥ T` passes;
    `reply == "no"` passes; a `reply == "end"` predecessor passes; genuine terminator passes; DSNs
    are exempt and excluded from `latest` (all DSH outbound are messages — DSH emits no DSNs).
- **refusal** (§A8.1): JSON, never transport-looking; exit nonzero; nothing sent:
  ```json
  {"error":"predecessor_unprocessed","target_agent":"zero","message_id":"<predecessor id>",
   "state":"turn_started","session":"sess-1","age_s":41,"retry_after_s":859,
   "nothing_sent":true,"hint":"her reply has not arrived — wait for it, or use another channel"}
  ```
  `retry_after_s = max(1, ceil(T − age_s))`. **No `force` / `override` / `bypass` parameter exists** on
  any DSH send path.
- **allowed send** → success response gains `predecessor` (§A7, V20).

## 7. Tests (the DSH leg)

- `test/receipts.test.mjs` — store + fold: append order beats `at`; sessions distinct first-appearance;
  ambiguous ≥2; session null at delivered; age total; `at` = last row; reply echo; latest by delivered
  row (not last-changed); DSN excluded from latest; corrupt line → unknown; write failure → unknown +
  confirmation split; counter max/last_failure; reconciliation on connect only; **a `delivered` row
  backed by a durable inbox splice stays delivered, one without is aborted**; block predicate table:
  yes/delivered|started|age<T → block; reply=no → pass; reply=end pred → pass; genuine terminator →
  pass; unanchored end → block; unknown → pass; age≥T → pass; completed/aborted/absent → pass; no
  bypass argument.
- `test/receipt-vectors.test.mjs` — the VECTORS test key (alice/bob) driven against the handler:
  V1–V20 where a server/sender exists on DSH: compact-JSON signature, literal `/mesh/receipt` path,
  ±300 s, swapped From → 401, body-only → 401, 403 non-sender, 400 shapes, 429 after auth, V18
  protocol, V19 corrupt, V11 two sessions, V10 latest, V4b null, V5 failure.
- **mutation checks**: delete the `delivered` write → state vectors red; delete `turn_completed` →
  red; drop `session` → red; remove the block → V12 red; remove the genuine-terminator exemption →
  V14 red.
- live: a real self-send (to lily) exercises delivered → turn_started → turn_completed; a real query
  from another peer is the first external read.

## 8. Residual bindings (named — for PROTOCOL-QUESTIONS-dsh-mesh.md)

- Q7 split: feature ON + zero failures + no row → `absent` is correct; **feature OFF ⇒ `unknown`,
  never `absent`** (§A9). Post-ship, a message delivered before this feature existed reads `absent`
  (same as hermes) — named residual.
- **The existence oracle** (§A6.5) is accepted: 403 reveals a `message_id`, and `200 unknown` on a
  write failure exposes `receipt_write_failures`.
- **Q4**: aborting a message the durable inbox still holds would cause a duplicate resend — that is
  why a backed `delivered` row is left alone.
- DSH does not emit DSNs; it only consumes the `X-Mesh-DSN: 1` header when a peer sends one.
