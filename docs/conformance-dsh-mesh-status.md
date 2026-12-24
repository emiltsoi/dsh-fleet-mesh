# `mesh_status` on dsh-fleet-mesh — conformance record

**WO-20261224-16** (req=Emil, filed by Zero) · substrate **dsh-mesh** (seat `lily`, Windows DSH host) ·
release **dsh-fleet-mesh 0.5.0**, tag `v0.5.0` · committed 2026-12-24.

**GATE: ACCEPT (PASS) — Britney, 2026-12-24** (relayed by Zero, mesh 70d0e3de). Her checks: record
`8b2763ab` present in her `~/.hermes`; npm `dsh-fleet-mesh` latest = 0.5.0 (shasum
`a836dd5f8c126d33`); parity table matches the hermes contract she gated. Stated limit: she did not
re-run the DSH tests (Windows host, no SSH this pass) — acceptance rests on this record's numbers,
the npm/registry checks and parity-table consistency. Three LOW findings (not blocking) addressed
in **0.5.1** below.


Parity target: **hermes-mesh 0.1.34** — `hermes_mesh/status.py` @ `571658c` (WO-20261224-12, Britney gate),
contract as recorded in that module's docstring and `tests/test_status.py`. This is the **read side
only**: DSH already advertises receipt/1 + standing/1 (WO-20261221-6, closed).

## What was built

- `lib/status.mjs` — `createMeshStatus({settings, self, probe?, roster?, now?})` → `buildStatus({names?})`;
  pure pieces `foldPeer`, `classifyProbeError`, `parseAt`, `localIso`; `TTL_S = 45`, `PROBE_TIMEOUT_MS = 1500`;
  `makeProbe` (signed receipt/1 `latest` probe), `buildRoster` (registry roster, local-store enrichment).
- `lib/tools.mjs` — 6th tool descriptor **`mesh_status`** (`parameters.names: string[]`, text render),
  service cache per settings object so the 45 s TTL survives calls.
- `scripts/mesh-status.mjs` — CLI for the same verb (`MESH_SELF=… node scripts/mesh-status.mjs [--names …]`).
- `lib/index.js` — health `tools.expected: 5 → 6`.
- `test/status.test.mjs` — 73 checks in 0.5.0, **80 checks in 0.5.1** (gate LOW-1/LOW-2 arms added), 0 failed; roundtrip tool-count assertions updated five → six.
- README section + CHANGELOG 0.5.0 + CI step.

## Field parity (hermes → DSH)

| field | hermes `status.py` | DSH `status.mjs` | observed |
|---|---|---|---|
| `name`, `role`, `url` | vault identity | registry row (role/url), local store fallback | 19 peers |
| `platform` | vault identity | local identity store (registry has no platform); `''` if unknown | `hermes` / `dsh` |
| `reach` | enum string online\|no_answer\|unknown | same enum string, never bool/null | ✓ |
| `error` / `error_detail` | tag (+ raw when different) | same tag family mapped from DSH probe reasons | ✓ |
| `protocol`, `standing` | flags from same answer | same (`receipt/1`, `standing/1` or null) | ✓ |
| `my_last_state`, `my_last_age_s`, `my_last_message_id` | PER-ASKER receipt state of this seat's messages to that peer; age = checked_at − `at` | same; age = checked_at − receipt `at` (no-offset `at` treated as UTC) | ✓ |
| `probe_ms` | yes | yes (hrtime) | 19–1511 ms live |
| `checked_at`, `ttl_s`, `cached`, `summary{total,online,no_answer,unknown}` | local ISO+offset; 45; bool; counts | same | ✓ |
| `names` subset | full snapshot probed then filtered; cached subset no re-probe | same | ✓ |
| `busy` | not in final hermes contract (sketch only) | not emitted | — |

## Test arms — `node test/status.test.mjs` → **80 passed, 0 failed** (0.5.1)

- **online / absent / summary / provenance**: state answer → reach `online`, error null, `protocol`
  `receipt/1`, `standing` `standing/1`, `my_last_state` `turn_completed`, `my_last_message_id` `m-1`,
  `my_last_age_s` ≥0; absent → online with no `my_last_*` and standing null; `checked_at` local ISO
  with offset; `ttl_s` 45; first call `cached:false`; summary `{total:2, online:2, no_answer:0, unknown:0}`;
  peers sorted; full 13-field record; `probe_ms` numeric.
- **error classes** (observed → reach/tag): TimeoutError → `no_answer/timeout`; ECONNREFUSED →
  `no_answer/refused`; EHOSTUNREACH → `no_answer/no-route`; ECONNRESET → `no_answer/reset`;
  404 → `unknown/http-404`; 429 → `unknown/http-429`; 503 → `unknown/http-503`; unparsable →
  `unknown/unparseable`; protocol mismatch → `unknown/protocol`; missing fields → `unknown/bad-answer`;
  signing → `unknown/signing-failed`; ENOTFOUND → `unknown/dns`; odd → `unknown/transport`.
- **isolation**: peer probe throws `boom` → that peer `unknown/internal` + `error_detail` contains
  `boom`, other peer still online, summary online 1 / unknown 1; **roster throws** → well-formed empty
  answer, no throw; **clock throws** → error object with `peers:[]` + `error:"internal: …"`, no throw;
  malformed args/answers never throw.
- **signing failure**: `makeProbe` with a nonexistent keyPath → every peer
  `unknown/signing-failed`, **zero fetch calls**.
- **cache**: first call probes each peer once; second call inside TTL `cached:true`, same `checked_at`,
  no re-probe; subset from cache no re-probe and summary over filtered set; after TTL `cached:false`
  and re-probe; cold subset still probes the full roster then filters; unknown name → empty list.
- **reach enum**: every record's `reach` is a string in {online,no_answer,unknown}.
- **`my_last_age_s` origin**: `at` 42 s before `checked_at` → age ≈42; offset and no-offset parse;
  junk → null; future `at` clamps to 0.
- **probe sends NO message**: with an ephemeral Ed25519 key + spy fetch against a 2-peer fixture
  (ada/lily at real-shape webhook URLs): exactly 2 requests, every one `POST …/mesh/receipt` with body
  exactly `{"latest":true,"target_agent":"ada"|\"lily\"}`, `X-Mesh-From: zero`, numeric timestamp,
  base64 signature >20 chars; **zero requests to /mesh/receive**; plain `200 absent` → online,
  `protocol receipt/1`, `my_last_*` null.

## Live run — the real roster (2026-12-24 08:34:44 HKT)

`MESH_SELF=lily MESH_REGISTRY=http://yanmac-mini:8646 node scripts/mesh-status.mjs --compact`
(exit 0, 5,829 chars JSON; same code path as the tool).

- `checked_at` `2026-12-24T08:34:44+08:00` · `ttl_s` 45 · `cached` false
- `summary`: **total 19 · online 18 · no_answer 1 · unknown 0**
- **no_answer**: `iris` — error `timeout`, probe_ms 1511 (budget 1.5 s). (A resting off-host sleeper —
  the consumer decides what no_answer means.)
- capability flags heard from the same answers: `protocol: "receipt/1"` on all 18 online peers;
  `standing: "standing/1"` on ada, britney, clara, cleopatra, daji, hotaru, isa, jessie, lilith, lily,
  linda, vera, yoyo, zero; `standing: null` on aurelia, kore, michi, vesper; null on iris (no answer).
- per-asker `my_last_state` present only where this seat (lily) has receipts: `lily`
  `turn_completed` age 523832 s, `linda` `turn_completed` age 10638 s, `zero` `turn_completed`
  age 512792 s — every other online peer has `my_last_state: null`. **Not a global busy light.**
- probe_ms: 19–77 ms for answered peers; 1511 ms for the timeout. `platform`: `hermes` for 18, `dsh`
  for `lily` (local store enrichment); `telegram` (local-only door, not registered) is absent from the
  registry roster.

## Gate findings (Britney, 2026-12-24) — three LOW, addressed in 0.5.1

1. **Concurrency parity gap — FIXED.** hermes used a bounded pool; 0.5.0 used `Promise.all` over the
   roster with no worker cap. 0.5.1 adds `MAX_WORKERS = 16` and a worker pool in `fresh()` (at most
   `maxWorkers` probes in flight, default 16, configurable via `createMeshStatus({maxWorkers})`).
   Test arms: `maxWorkers:2` over 6 peers → every peer probed, `maxActive ≤ 2`; `MAX_WORKERS === 16`.
2. **Coalescing was a claim without an arm — FIXED.** Test: two concurrent `buildStatus({})` calls
   over a 2-peer roster with a 30 ms probe → **one** probe set (`calls === 2`, not 4); both callers get
   a full answer (`online: 2`), neither marked `cached`; the next (serial) call is `cached: true` with
   no re-probe.
3. **Roster-source delta — documented.** `summary.total` is **roster-source-dependent, not a fleet
   constant**: hermes reads its local vault (20, including the leftover demo row `target` →
   unknown/http-404); DSH reads the registry `/peers` (19). Both honest; the 20-vs-19 delta is exactly
   that row.

After 0.5.1: `status.test.mjs` 80 checks; all 14 suites **725 checks, 0 failed**.

## What is NOT claimed / decisions

- **DSH tool registration is still 0/6** on this host (known core-module resolution gap); the verb is
  callable today via `scripts/mesh-status.mjs` CLI (and through the descriptor in tests/wiring). The
  live run above used the CLI path, not a registered tool call.
- Roster = **live registry** `/peers` (19). A registry outage falls back to the local identity store's
  addressable peers (this would include local-only `telegram`; not exercised live).
- DSH probe error reasons differ from hermes's error strings, so `classifyProbeError` maps them to the
  hermes tag family. `http-<code>` tags are produced for 4xx/5xx statuses that reach us (`http-404`,
  `http-429`, `http-503`); a malformed peer URL/no derived receipt URL → `unknown/no-route`.
- Cache is **in-process per settings object** (DSH tool calls share it); the CLI is one-shot so
  each invocation probes afresh.
- Probe budget 1.5 s per peer; bounded pool of `MAX_WORKERS = 16` concurrent probes (0.5.1); no retries.
- `checked_at` is the time the fresh snapshot started; `my_last_age_s` uses that epoch.
- Not exercised live: error classes against real peers (only timeout observed live), registry outage
  fallback. (Concurrent-call coalescing IS tested — see Gate findings.)

## Reproduce

```powershell
cd C:\Users\tsoiy\.dsh\plugins\dsh-fleet-mesh
node test/status.test.mjs          # 73 passed, 0 failed
node test/roundtrip.test.mjs       # six tools named/handed; 39 passed
$env:MESH_SELF='lily'; $env:MESH_REGISTRY='http://yanmac-mini:8646'
node scripts/mesh-status.mjs --compact
```
