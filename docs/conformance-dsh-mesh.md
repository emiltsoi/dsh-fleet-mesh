# receipt/1 conformance — `dsh-mesh` (`dsh-fleet-mesh`)

**Work order:** `WO-20261216-4` · **Substrate:** `dsh-mesh` — DeepSeek Harness, `dsh-fleet-mesh` plugin,
seat `lily` · **Commit:** `f88331f` (0.3.3; receipt code unchanged since `d97a6f4`) · **Spec:**
`../SPEC.md` rev6 **PART A only** (+ `VECTORS.md`). **Part B was not read** (hermes-mesh's binding).
**Run at:** 2026-12-18 06:20 HKT · **one writer:** lily

Every value below is **observed**, not transcribed from the spec. The query vectors are driven through
the plugin's real `createMeshHandler(ctx, settings)` → the real `POST /mesh/receipt` route, with the
fleet vector key (`VECTORS.md` "Test key": raw 32-byte PUB `2OLmwieDPGcryOLbV9UmsptYZw9sFb5YX9uN4uWNL4A=`,
timestamp `1765800000`) and a clock seam (`settings.now`) pinned to the vector timestamp. **V1 and V10
are the vector's exact signed request bytes**; the other queries are signed with the same vector key
(alice) under the receipt signing input. `RECEIPT_CONFORMANCE_PRINT=1 node test/receipt-vectors.test.mjs`
prints every observed response quoted here.

## How it was run

```
node test/receipts.test.mjs        153 checks  store/fold/answer, failure counter, block table,
                                               signing input, URL derivation, inbox replay
node test/receipts-flow.test.mjs    47 checks  signed /mesh/receive → session events → /mesh/receipt
                                               over the wire; DSN; 401/400/403/429; Q4 reconcile
node test/receipt-vectors.test.mjs  34 checks  V1–V20 (V1/V10 exact vector bytes; vector clock)
node test/receipts-inbox.test.mjs   32 checks  the DSH inbox projection: claim/cancel/interrupt/
                                               return; step/start window; restart re-arm; block/clear
all eleven suites                  518 checks, 0 failed  (Node 22 + 24 in CI)
```

The state-machine rows are observed through the real `session/event` listener with a stub agent that
emits the event chain **synchronously inside `deliverToAgent`** (as DSH does): `agent/inbox/spliced` →
`turn/start` → claim → `step/start` → `user/message` → `turn/end`. The inbox replay mirrors
`@deepseek-ai/dsh-agent-loop/src/inbox.ts` (two queues, claims, `outcome:"canceled"`, `step/start`,
`turn/end` settlement, `returnClaims`/`restoreInterrupted`).

**Live seat** (after restart, 2026-12-18 06:02 HKT): the deployed plugin on `192.168.1.48:8760`
answered; see the last section.

---

## C-1 … C-8

| # | claim | evidence | observed |
|---|---|---|---|
| **C-1** | answer `state` / `absent` / `unknown` in the §A6.4 field table | V1–V5, V11; `receipts.test` 2–7, 5b; `receipts-flow` | `state` answers carry exactly the 12 keys `age_s, ambiguous, answer, at, message_id, protocol, receipt_write_failures, reply, session, sessions, state, target_agent` (V1 exact-key-set assertion); `absent`/`unknown` omit all state fields and still carry `answer, target_agent, receipt_write_failures, protocol` (V4/V4b/V5) |
| **C-2** | unsigned → 401; non-sender → 403; bad `target_agent` → 400; no-auth → 401; body-only signature → 401; dual body → 400 | V7, V7b, V7c, V7d, V8, V9, V9b, V9c, V9d | `401 signature-required` · `401 bad-signature` · `401 bad-signature` swapped From · `401 stale-timestamp` · `403 {"status":"forbidden","error":"not-the-sender"}` · `400 {"error":"target_agent missing or unknown"}` · `400 {"error":"message_id and latest are mutually exclusive"}` · `400 {"error":"latest must be the boolean true"}` · no unauthenticated mode exists (unsigned = `401 signature-required`) |
| **C-3** | a cancelled or refused turn → `turn_aborted`, **never** `turn_completed` | V3; `receipts-flow` m-2; `receipts-inbox` S2 (claim dropped), S5 (`outcome:"canceled"`), S9/S9b (`step/start` opened, then turn ended before any take); control: the aborted tests assert **no** `turn_completed` row exists | sequences: `["delivered","turn_aborted"]` (S2, S5, S9, S9b) and `["delivered","turn_started","turn_aborted"]` (V3, q-m2, S6 m2); S3/S4 (claim returned to the queue / interrupted claim) stay `delivered` until a real take → `["delivered","turn_started","turn_completed"]` |
| **C-4** | a write failure is durable, reported, makes the answer `unknown`; a row after `last_failure_at` is confirmed | V5; `receipts.test` 9–11, 5b; `receipts-inbox` S8 | failure marker `{count:3,last_at:"2025-12-15T19:59:50.000+08:00"}`: M1 (latest row `19:59:55`) → `answer:"state"` `receipt_write_failures:3`; M6 (latest row `19:59:30`) → `answer:"unknown"`, `message_id` echoed; `latest` → `answer:"unknown"`, `message_id:null`; **no-row query with failures → `unknown`, never `absent`** (S8: `{"answer":"unknown","message_id":"anything-at-all","receipt_write_failures":1}`); after the loopback clear → same query is `absent` with `receipt_write_failures:0`; durable `max(durable, in-memory)` and later-of-two `last_failure_at` asserted in `receipts.test` 9 |
| **C-5** | coalescing, **if present**, fans out every message in a digest | **not present on DSH**: no digest/coalescing state exists — each accepted envelope keeps its own `message_id` and its own row chain (receipts-flow m-1/m-2; receipts-inbox every scenario) | each message is answered by its own `message_id`; no synthetic digest id is ever written. (Binding recorded in `../PROTOCOL-QUESTIONS-dsh-mesh.md` item 10.) |
| **C-6** | 404 → the sender sees `unknown` | `receipts.test` 19 (`queryPredecessor` 404), `receipts-flow` (outbound mock), V6 | `queryPredecessor` → `{answer:"unknown",reason:"404 — the peer has no receipt endpoint"}`; `preSendCheck` → `allowed:true`, predecessor `{message_id:null,target_agent:"bob",session:null,state:null,age_s:null,ambiguous:false}` — the send proceeds. 429, 5xx, timeout, transport error and an unrecognised `protocol` collapse to `unknown` the same way |
| **C-7** | **the block**: refuses only a `reply=yes` predecessor; never blocks `reply=no` or `reply=end` in either direction; passes on `unknown`; passes past T; no bypass | `receipts.test` 16 (19-row predicate table), 17 (refusal shape), 19 (`preSendCheck`); V12–V16, V20; **live** block below | `blockDecision`: reply=yes + `delivered`/`turn_started` + age<T → block (V12); `turn_completed`/`turn_aborted`/`absent`/`unknown` → pass; `reply:"no"` → pass (V13); `reply:"end"` predecessor → pass (V14); genuine terminator (`info`+`end`+`ref`) → pass; unanchored `reply=end` (ref null) → **blocked**, `action:"do"`+`end`+ref → blocked (V14); `age_s` 899 → blocked / 900 → pass at T=900 (V16); `preSendCheck({...,force:true,bypass:true})` still blocked — **no bypass parameter exists** on either DSH send path |
| **C-8** | `latest` is the most recent `delivered` row in append order, DSNs excluded | `receipts.test` 6; V10; `receipts-flow` DSN block; live seat | V10 → `message_id` = `22222222-…` (the later delivered row) even though `11111111-…` changed state last; a later `kind:"dsn"` delivered row does not displace it (flow: latest stayed `m-2` after the DSN); `latest` is filtered by `sender == asker` and `target_agent == self` |

---

## The vectors, with exact values

### Query face

Observed bodies are complete JSON as returned over the wire (key order as emitted). `at` values are on
the vector clock (`1765800000` = 2025-12-15 20:00:00 +08:00); the message ids for V2/V3/V10/V11 are the
vector's placeholders substituted with distinct ids in the fixture store.

| V | case | observed |
|---|---|---|
| **V1** | a completed turn — **exact vector signature** | `200` · `{"target_agent":"bob","receipt_write_failures":0,"protocol":"receipt/1","message_id":"11111111-1111-1111-1111-111111111111","answer":"state","state":"turn_completed","session":"sess-1","sessions":["sess-1"],"ambiguous":false,"at":"2025-12-15T19:59:55.000+08:00","age_s":42,"reply":"yes"}` |
| **V2** | queued, not started | `200` · `{"target_agent":"bob","receipt_write_failures":0,"protocol":"receipt/1","message_id":"33333333-3333-3333-3333-333333333333","answer":"state","state":"delivered","session":null,"sessions":[],"ambiguous":false,"at":"2025-12-15T19:59:19.000+08:00","age_s":41,"reply":"no"}` |
| **V3** | cancelled turn | `200` · `{"target_agent":"bob","receipt_write_failures":0,"protocol":"receipt/1","message_id":"44444444-4444-4444-4444-444444444444","answer":"state","state":"turn_aborted","session":"sess-1","sessions":["sess-1"],"ambiguous":false,"at":"2025-12-15T19:59:57.000+08:00","age_s":12,"reply":"yes"}` — never `turn_completed` |
| **V4** | no receipt, per message | `200` · `{"target_agent":"bob","receipt_write_failures":0,"protocol":"receipt/1","message_id":"nope-9999","answer":"absent"}` (state/session/sessions/ambiguous/at/age_s/reply absent) |
| **V4b** | no receipt, `latest` | `200` · `{"target_agent":"bob","receipt_write_failures":0,"protocol":"receipt/1","message_id":null,"answer":"absent"}` |
| **V5** | write failure (`count:3`, `last_at` 5 s before the last row, 25 s after M6) | M1: `200` `{"…","answer":"state","state":"turn_completed","age_s":42,"reply":"yes","receipt_write_failures":3}` · M6: `200` `{"target_agent":"bob","receipt_write_failures":3,"protocol":"receipt/1","message_id":"66666666-6666-6666-6666-666666666666","answer":"unknown"}` · `latest`: `{"message_id":null,"answer":"unknown","receipt_write_failures":3}` |
| **V6** | endpoint absent (404) | sender: `queryPredecessor` → `{answer:"unknown", reason:"404 — the peer has no receipt endpoint"}`; `preSendCheck` allowed, predecessor all-null view |
| **V7** | unsigned | `401` · `{"status":"unauthorized","error":"signature-required"}` |
| **V7b** | body-only signature (`{body}` and receive-form `{ts}\n{body}`) | `401` · `{"status":"unauthorized","error":"bad-signature"}` — the receive-path inputs are rejected; only `{ts}\nPOST\n/mesh/receipt\n{asker}\n` + raw body verifies |
| **V7c** | swapped `X-Mesh-From` (signed as alice, claimed carol) | `401` · `{"status":"unauthorized","error":"bad-signature"}` |
| **V7d** | stale timestamp (vector ts − 400 s) | `401` · `{"status":"unauthorized","error":"stale-timestamp"}` |
| **V8** | non-sender asks about a receipt | `403` · `{"status":"forbidden","error":"not-the-sender"}` — and the sender asking the same message is `200 state` |
| **V9** | unknown `target_agent` | `400` · `{"status":"bad request","error":"target_agent missing or unknown"}` |
| **V9b** | both `message_id` + `latest` | `400` · `{"status":"bad request","error":"message_id and latest are mutually exclusive"}` |
| **V9c** | `latest: false` | `400` · `{"status":"bad request","error":"latest must be the boolean true"}` |
| **V9d** | no-auth mode | none exists — unsigned is the V7 case: `401 signature-required` |
| **V10** | `latest` selection — **exact vector signature** | `200` · `{"target_agent":"bob","receipt_write_failures":0,"protocol":"receipt/1","message_id":"22222222-2222-2222-2222-222222222222","answer":"state","state":"turn_started","session":"sess-1","sessions":["sess-1"],"ambiguous":false,"at":"2025-12-15T19:59:56.000+08:00","age_s":41,"reply":"yes"}` |
| **V11** | two sessions | `200` · `{"target_agent":"bob","receipt_write_failures":0,"protocol":"receipt/1","message_id":"55555555-5555-5555-5555-555555555555","answer":"state","state":"turn_completed","session":"sess-B","sessions":["sess-A","sess-B"],"ambiguous":true,"at":"2025-12-15T19:59:59.000+08:00","age_s":42,"reply":"yes"}` |
| **V17** | rate limit (limit set to 3 for the test; default 60/min) | codes `[200,200,200,429]`; then a bad signature from the throttled asker → `401` (auth before the bucket); another asker's own bucket → `403` (entitlement), not 429. Rate limiting runs **after** Ed25519 verification, per authenticated asker |
| **V18** | unrecognised `protocol` | `classifyReceiptAnswer({protocol:"receipt/2",answer:"state",…})` → `answer:"unknown"`; no protocol → unknown; state answer missing fields → unknown |
| **V19** | corrupt/torn JSONL | `200` · `answer:"unknown"` (torn line → `corrupt:true` → unknown for every query, never `absent`); a directory as the store → `unreadable` → unknown |
| **V20** | `predecessor` on allowed / absent / unknown | live send #1 (absent): `{"message_id":null,"target_agent":"lily","session":null,"state":null,"age_s":null,"ambiguous":false}`; unit state view: `{"message_id":"m0","target_agent":"bob","session":"sess-1","state":"turn_completed","age_s":42,"ambiguous":false}` (6 keys, no `reply`); unknown view: same nulls + `ambiguous:false`, `target_agent` still named |

**Signature interop.** The fleet vector's own signature (V1, V10) verifies against this implementation's
receipt signing input; with `X-Mesh-From` changed to another name the same signature is `401`, and a
body-only or receive-form signature is `401` — the asker, method, literal path and timestamp are bound
into the signed string. `X-Mesh-Timestamp` is checked within ±300 s and `X-Mesh-From` must equal the
asker.

**URL derivation (§A6.2).** `receiptUrlFrom`: `http://192.168.1.79:8744/mesh/receive` →
`http://192.168.1.79:8744/mesh/receipt`; `https://host/alice/mesh/receive` →
`https://host/alice/mesh/receipt`; `https://host` → `https://host/mesh/receipt`. Live: the peer URL
`http://192.168.1.48:8760/mesh/receive` derived the endpoint that answered.

**DSN (`X-Mesh-DSN: 1` header).** `receipts-flow`: an ordinary signed receive carrying the header →
row `kind:"dsn"`, `state:"delivered"`, `session:null`; it takes **no** turn states even when its user
message is later taken (`rows.length === 1`); it is **excluded from `latest`** (latest stayed `m-2`).

### Block (§A8) — exact refusals

| V | case | observed |
|---|---|---|
| **V12** | `reply=yes` predecessor, `turn_started`, `age_s=41`, T=900 (unit) | `{"error":"predecessor_unprocessed","target_agent":"bob","message_id":"m-0","state":"turn_started","session":"s1","age_s":41,"retry_after_s":859,"nothing_sent":true,"hint":"her reply has not arrived — wait for it, or use another channel"}` |
| **V12 live** | `reply=yes` predecessor, `delivered`, `age_s=0`, T=900 — real `mesh-send` | exit **2**: `{"error":"predecessor_unprocessed","target_agent":"lily","message_id":"lily-mxs3v9q0","state":"delivered","session":null,"age_s":0,"retry_after_s":900,"nothing_sent":true,"hint":"her reply has not arrived — wait for it, or use another channel"}` — and **no receipt row** for the refused send; nothing was sent |
| **V13** | predecessor `reply:"no"` | pass (no block) |
| **V14** | predecessor `reply:"end"` | pass |
| **V14** | outgoing genuine terminator: `reply=end`, `action=info`, `ref="m-0"` | pass |
| **V14** | outgoing **unanchored** `reply=end` (`ref:null`) | **blocked** — `{"error":"predecessor_unprocessed",…}` |
| **V14** | `reply=end` with `action:"do"` (ref set) | **blocked** (not a genuine terminator) |
| **V15** | predecessor `unknown` (404 / 429 / 5xx / timeout / 400 / 401 / 403 / unrecognised protocol) | pass — `allowed:true`, all-null predecessor view |
| **V16** | `age_s=899` / `age_s=900` at T=900 | blocked / pass — the block decays at T; a `T` below the 60 s minimum is rejected at load → default 900 |
| **V20** | `predecessor` on an allowed send | see V20 above; live send #1 carried the all-null absent view, and the allowed `lily-mxs3v9q0` send logged `predecessor state turn_started (age 40s)` |

---

## Live seat — 2026-12-18 06:02–06:03 HKT (after restart, build `d97a6f4`)

**Health.** `GET /mesh/health` → `receipts: {"protocol":"receipt/1","write_failures":0,"last_failure_at":null}`.

**The chain.** `mesh-send lily info no` → envelope `lily-mxs3uegn`:

| state | at | session |
|---|---|---|
| `delivered` | `2026-12-18T06:02:17.431+08:00` | null |
| `turn_started` | `2026-12-18T06:02:17.601+08:00` | `session-6aede46b-0cdb-4150-a2da-92071acce3fb` |
| `turn_completed` | `2026-12-18T06:03:20.323+08:00` | `session-6aede46b-0cdb-4150-a2da-92071acce3fb` |

**Signed query** (`POST /mesh/receipt`, asker `lily`), mid-turn and after completion:

```json
{"target_agent":"lily","receipt_write_failures":0,"protocol":"receipt/1","message_id":"lily-mxs3uegn","answer":"state","state":"turn_started","session":"session-6aede46b-0cdb-4150-a2da-92071acce3fb","sessions":["session-6aede46b-0cdb-4150-a2da-92071acce3fb"],"ambiguous":false,"at":"2026-12-18T06:02:17.601+08:00","age_s":13,"reply":"no"}
```
```json
{"target_agent":"lily","receipt_write_failures":0,"protocol":"receipt/1","message_id":"lily-mxs3uegn","answer":"state","state":"turn_completed","session":"session-6aede46b-0cdb-4150-a2da-92071acce3fb","sessions":["session-6aede46b-0cdb-4150-a2da-92071acce3fb"],"ambiguous":false,"at":"2026-12-18T06:03:20.323+08:00","age_s":74,"reply":"no"}
```
`latest` → `message_id:"lily-mxs3v9q0"`, `state:"turn_completed"`, `at:"2026-12-18T06:03:20.324+08:00"`, `age_s:34`, `reply:"yes"`.
Live errors: unsigned → `401 signature-required`; signed `latest:false` → `400 latest must be the boolean true`.

**Block, live.** `lily-mxs3v9q0` (`do`/`yes`) delivered `06:02:57.948` → `turn_started` `06:02:58.146`; the
next `mesh-send` exited 2 with the V12-live refusal above and wrote no row. Both messages then got
`turn_completed` at `06:03:20.323` / `.324` (6 rows, append order: delivered → turn_started → delivered
→ turn_started → turn_completed → turn_completed).

**Restart / pending set (Q4).** `receipts-inbox` S7/S10a–c: a `delivered` row backed by a durable inbox
splice is left `delivered` at connect and can still transition afterwards (take → `turn_started` →
`turn_completed`), while a `delivered` row with no backing record (and every pre-restart `turn_started`)
is reconciled to `turn_aborted`; a second connect appends nothing.

---

## What is NOT claimed

- **Part B** (hermes-mesh's binding) was not read. DSH names its own explicit clearing action
  (`scripts/mesh-receipts.mjs clear-failures` → loopback-only `POST /mesh/receipt-failures/clear`).
- **DSN emission**: DSH consumes `X-Mesh-DSN: 1` on inbound envelopes; it does **not** emit DSNs
  (Part A does not require emission; Q2 ruling).
- **Coalescing (C-5)** does not exist on DSH — no digest fan-out is claimed because there is no digest.
- **Pre-feature delivery** reads `absent` (the store's first row is the honest bound); a feature-OFF
  receiver would answer `unknown` and never `absent` (§A9) — named residual in
  `../PROTOCOL-QUESTIONS-dsh-mesh.md` item 7.
- **Accepted residuals** (§A6.5): the 403 existence oracle; a `200 unknown` exposes
  `receipt_write_failures`.
- Named non-blocking residues from the two cold reviews: `decodeSessionLog` splits zstd frames by
  magic-byte scan (a false hit inside a large compressed payload could drop a log's prefix → its
  pending messages look unbacked); `message_id`-only keying inside `reconcileReceipts` (two senders
  reusing an id collapse there; the query/fold/entitlement paths are asker-scoped); auth alerts are a
  return flag printed to stderr (not durably logged); the failure count is a floor (`max`) rather than
  a rising tally; no tool-level refusal test (`mesh_send` runs the same `preSendCheck` as the CLI, by
  inspection + the shared unit tests).
- **`mesh_*` tools registered 0/5** on this harness — the pre-existing tool-registration defect
  (`@deepseek-ai/dsh-tools` only inside app.asar); receive/deliver and the `mesh-send.mjs` sender are
  what the live seat exercises. The tool path is wired to the same `preSendCheck` but is not exercised
  live until the tool surface registers.
- **Node floor:** the receipt inbox replay needs `node:zlib` zstd; `engines.node` is `>=22.15` from
  0.3.3 (0.3.0–0.3.2 mistakenly still said `>=20`; CI on Node 20 failed for those commits; Node 22/24
  are green from 0.3.3).
