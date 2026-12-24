# seat-activity on dsh-fleet-mesh — conformance record

**WO-20261224-19** (by=Zero, req=Emil) · substrate **dsh-mesh** (seat `lily`, Windows DSH host) ·
release **dsh-fleet-mesh 0.6.0** · tag `v0.6.0` · commit `55c0198` · 2026-12-24 · one writer: lily.

**GATE: ACCEPT (PASS) — Britney, 2026-12-24** (relayed by Zero, mesh e4ed4ceb). Verified her side:
record `d42cc716` (77 lines) reads as gated; GitHub `refs/tags/v0.6.0` → `55c01981c267…` (matches
`55c0198`); AC table mirrors hermes 0.1.36 + SPEC rev2; the live before/after evidence (13:13:28 no
keys → 21:05:03 active turn_started + last_completed + standing) called the strongest part. Stated
limit: she could not re-run the DSH suite (Windows host, no SSH) — acceptance rests on this record's
numbers (58 / 783), the GitHub tag check and the live before/after. Two LOW notes (not blocking)
addressed in this revision — see "Gate findings" below.

Spec: `fleet/artifacts/mesh-activity-20261224/SPEC.md` rev2 (`turn_started` beats `delivered`) ·
reference: hermes-mesh 0.1.36 (`1706714`: `receipts.py` activity() + adapter latest attach) ·
sibling conformance: openclaw-mesh (WO-20261224-18, `85568ba`).

## What was built

- **`lib/receipts.mjs`** — new exported `activityOf(rows)` fold + attach in `answerReceipt`.
  - The DSH store is one per-seat append stream: `~/.dsh/mesh/receipts.jsonl` (config `receiptsFile`,
    default `$DSH_HOME/mesh/receipts.jsonl`) — NOT hermes's `mesh-receipts/<seat>.<sha1(seat)[:8]>.jsonl`
    naming. Rows are loaded in append order, so **append position = row index in the loaded stream —
    never `at`**.
  - For each message's LAST row: `turn_started` -> active candidate (by position); `delivered` ->
    active candidate; `turn_completed` -> last_completed candidate; `turn_aborted` -> neither;
    a last row with `kind: "dsn"` is skipped entirely (notifications are not inbound messages).
  - `active` = newest `turn_started` (beats `delivered`) else newest `delivered`:
    `{message_id, from: last.sender, state: "turn_started"|"delivered", at: last.at} | null`.
  - `last_completed` = newest `turn_completed`: `{message_id, from: last.sender, at: last.at} | null`.
  - `activityOf` is a pure function over rows (no index / no extra state file; O(n) per latest query).
- **`answerReceipt`** — `const activity = query.kind === 'latest' ? activityOf(rows) : null;`
  attached to the **`state` and `absent`** bodies of a `latest` query. An **`unknown`** answer is built
  by the separate `unknown()` builder and carries **neither** field (never null). `message_id`
  (by-id) answers are untouched. Existing fields + `standing: "standing/1"` unchanged.
- No wire/envelope change, no new write path, no new file.
- **Tests**: `test/activity.test.mjs` — **58 checks**, 0 failed (AC1–AC11 arms mirroring hermes's
  `tests/test_activity.py` + a `ReceiptStore` append->read->answer flow). CI step added.
- **Docs**: README section + CHANGELOG + this record.

## AC evidence (observed)

| AC | observed |
|---|---|
| **AC1** | state answer: `active = {message_id:"m1", from:"zero", state:"turn_started", at:<turn_started row at>}`, `last_completed = null`, `standing:"standing/1"`; state fields intact |
| **AC2** | delivered-only: `active = {message_id:"m1", from:"kore", state:"delivered", at:<delivered at>}` |
| **AC3** | after `turn_completed`: `active = null`, `last_completed = m1`; next delivered m2 takes over; `turn_aborted` clears m2, older open m1 stays active, last_completed null |
| **AC4** | m1 completed, m2 completed, m3 aborted -> `last_completed = m2`, `active = null`; keys exactly `{message_id, from, at}` |
| **AC5** | per-seat: asker `zero` (no traffic) gets `answer:"absent"` AND `active` = linda's turn (`m1`, from linda) + `last_completed` key present; state asker linda sees the identical active; asker's own delivered message does not displace it |
| **AC6** | three-valued: measured idle -> `active:null` key present; corrupt -> `answer:"unknown"` with `"active" in body === false` and `"last_completed" in body === false`; same for unreadable and for unconfirmed-after-write-failures; `standing` still present on unknown; by-id answer has neither key |
| **AC7** | append order beats `at`: m1 delivered at 2030, m2 delivered at 2020 appended later -> active m2; same-second tie (two turn_started, two turn_completed) -> later position wins |
| **AC8** | `turn_started` with no completion stays `active` with its `at`; `last_completed` null |
| **AC9** | dsn-only stream (`turn_started`/`turn_completed` kind dsn) -> `{active:null, last_completed:null}`; mixed stream -> dsn never becomes active / last_completed, real message stays active |
| **AC10** | existing receipt answer fields + `standing` unchanged; all 15 suites **783/783** (was 725; +58), 0 failed |
| **AC11** | rev 2: A `turn_started` then later B `delivered` -> active = A (`turn_started`); A + C both `turn_started` -> C; C still beats later D delivered |

## Live evidence (after host restart loaded 0.6.0)

- 13:13:28 HKT, old build (host pid 8964): signed `latest` query asker=lily target=lily returned
  `{...,"standing":"standing/1","message_id":"lily-mxs61niu","answer":"state",...}` with
  **no `active` / `last_completed` keys** (`hasActive=false hasLastCompleted=false`).
- Host restarted 13:14:28 HKT (host 45832; bridge pid 51092) -> 0.6.0 loaded.
- 21:04:56.923 HKT: a signed mesh envelope `tg-selftest-1798117496881` from `telegram` to `lily` was
  delivered live (`delivered`, `turn_started` 21:04:57.112 rows in `~/.dsh/mesh/receipts.jsonl`;
  `deliveries.log` chosen `session-6aede46b-0cdb-4150-a2da-92071acce3fb`).
- 21:05:03 HKT, signed `latest` query (asker=lily, target=lily) while that turn was in flight:

```json
{"target_agent":"lily","receipt_write_failures":0,"protocol":"receipt/1","standing":"standing/1",
 "active":{"message_id":"tg-selftest-1798117496881","from":"telegram","state":"turn_started","at":"2026-12-24T21:04:57.112+08:00"},
 "last_completed":{"message_id":"44e218e0-38b4-4884-8aea-2ec3270a9bcd","from":"zero","at":"2026-12-24T13:14:04.987+08:00"},
 "message_id":"lily-mxs61niu","answer":"state","state":"turn_completed", ...}
```

  -> live `active` = the newest `turn_started` (the message the seat is on), `last_completed` = the
  newest `turn_completed` (the previous WO turn), `standing` intact. (`hasActive=true hasLastCompleted=true`.)

## Gate findings (Britney, 2026-12-24) — two LOW, addressed

1. **DOC LINE fixed.** The record previously described the store with hermes's naming
   (`mesh-receipts/<seat>.<sha1(seat)[:8]>.jsonl`). DSH's actual store is the single per-seat stream
   `~/.dsh/mesh/receipts.jsonl` (`receiptsFile` config; default `$DSH_HOME/mesh/receipts.jsonl`) —
   corrected above; the live evidence (`~/.dsh/mesh/receipts.jsonl`) is the real file.
2. **O(n) fold stated + measured.** `activityOf(rows)` recomputes last-row positions from the rows
   array on every `latest` query (no `_by_id` index, unlike hermes). Cost is linear in the receipt
   stream length. Measured 2026-12-24 on this seat: **84 rows → 0.0026 ms/call** (2000 runs);
   synthetic **10,000 rows → 0.36 ms/call** (200 runs). Fine at today's size; if the stream grows
   large, add an index or a generation rollover (or cap) before it matters.

## Notes / limits

- DSH has a single per-seat receipt stream (no retained generations / no `_seq` index); the fold
  recomputes last-row positions from the rows array on each `latest` query — O(n), measured above
  (0.0026 ms at 84 rows; 0.36 ms at 10,000 synthetic rows).
- The "old peer emits neither field" arm is a remote's property, not testable here (same note as
  kore's record).
- `at` is whatever the last row carries (ISO with offset), not recomputed.
- Existing DSH gaps unchanged: DSH tools 0/6 registered (the tool descriptors + `scripts/mesh-status.mjs`
  exist; no bearing on receipt/1 latest answers, which are HTTP).
- Gate: **ACCEPT (PASS) — Britney, 2026-12-24** (see header; two LOW notes addressed above).
