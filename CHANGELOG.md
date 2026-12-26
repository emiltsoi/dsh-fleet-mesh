# Changelog

All notable changes to `dsh-fleet-mesh`. This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/).

## [0.9.0] — 2026-12-27

### Added — seat auto-resume + `sessionIdOverride` belt (WO-20261225-23, D2)

After a rack reboot DSH loads its plugins but no session is live until someone clicks — mesh and
Telegram traffic to a cold seat get 503 `unreachable — no live session with effective preset
"lily"`. This release makes the seat come up by itself.

- **`lib/auto-resume.mjs`**: `createSeatAutoResume` + `findLiveSeat`. Started from `apply()` when
  `autoResume` is on: polls `agents.list()`; if no live session matches the seat's **effective
  preset** (and `seatCwd` when configured), calls `agents.resume({ sessionId })` for the
  canonical seat; throttled (`attemptEveryMs`), bounded (`windowMs`, 0 = no limit), stops as soon
  as the seat is live, idempotent `start()`, `stop()` on dispose, never throws out of a timer.
  Full preset docs: see `README.md` § *Autostart & seat auto-resume* and
  `docs/wo-20261225-23-autostart.md`.
- **Config**: `sessionIdOverride` (the canonical seat id; also applied to the sole/`self` agent's
  `sessionId` when it has none — the inbound resolver's **belt** then `agents.resume()`s a cold
  seat on the first mesh/Telegram envelope) and `autoResume` (default **true** when
  `sessionIdOverride` is set; `false` opts out), `autoResumePollMs` (2000),
  `autoResumeAttemptEveryMs` (5000), `autoResumeWindowMs` (180000; 0 = no limit).
- **Belt safety in `resolveAgent`**: when a pinned `sessionId` is cold but a live seat with the
  same preset at `seatCwd` exists (e.g. a bridged session with a new id), the live seat is used;
  the pinned id is resumed only when no live seat matches. Pinned-live precedence unchanged.
- **Tests**: new `test/auto-resume.test.mjs` (38 assertions: tick, retries, window expiry, stop,
  idempotent start, wrong-cwd/wrong-preset decoys, belt resolution, config wiring) → **21 suites,
  1,328 checks** green.
- **Live profile**: `sessionIdOverride: 'session-6aede46b-0cdb-4150-a2da-92071acce3fb'`,
  `autoResume: true`. Companion: the `Lily-DSH-Autostart` Scheduled Task brings DSH up at logon
  (WO-20261225-23 D1), and `dsh-telegram-bridge` 0.4.0 holds a boot-window DM until the seat is
  live (D3).
- **Live verification (2026-12-27)**: real `shutdown /s` + NAS Wake-on-LAN on EMIL_DESKTOP — the
  task fired at logon+25 s (05:43:54), DSH auto-started (pid 8404), and the seat resumed via
  `session/end-seed` at 05:44:36 with **no human input** (4 min 01 s after shutdown initiation;
  2 min 55 s after power-off). The first boot also caught a bridge bug — the DM was refused
  `loopback-blocked` because the bridge did not pass `allowLoopback` to the 0.8.0 SSRF policy —
  fixed in `dsh-telegram-bridge` **0.4.1** (bridge default ON; `allowLoopback:false` = strict).
  Full timeline, incident notes and runbook: [docs/wo-20261225-23-autostart.md](docs/wo-20261225-23-autostart.md).

## [0.8.0] — 2026-12-26

### Security — hardening parity with mesh-peer-registry PR #4 (WO-20261226-14)

Ports the applicable findings of `mesh-peer-registry` PR #4 (merge `04c9e73`; review
`mesh_peer_registry_review.md`, 17 findings — 2 Critical, 4 High, 8 Medium, 3 Low) to the
Node/Windows relay. Full matrix, including N/A-with-reason for Python-server-only surfaces:
[`docs/hardening-parity-20261226.md`](docs/hardening-parity-20261226.md). New suite
`test/hardening.test.mjs` (149 assertions); **20 suites, 1,290 checks green**.
**Merged:** PR #1 → `fdfddd6` (reviewed by Britney; F-1 fix `9780848`; CI green Node 22/24).

- **Outbound SSRF policy** (`lib/target-policy.mjs`, `lib/outbound.mjs`): literal loopback,
  RFC1918 private, link-local (incl. `169.254.169.254`), IPv6 loopback/ULA/link-local and
  documentation ranges are refused by default (`loopback-blocked`, detail names the knob);
  hostname targets are DNS-resolved and **every** address is checked; no auto-allow. New
  `allowLoopback` config (default `false`) is the explicit opt-in the LAN mesh needs — it only
  admits targets, never touches TLS verification (no `CERT_NONE` path exists here). CGNAT,
  benchmark, multicast and reserved ranges stay blocked. Non-http(s) schemes → `invalid-target`.
- **HTTP client hardening** (findings 6): `deliverTo` uses `redirect:'manual'` (3xx →
  `redirect-blocked`) and caps peer responses at 64 KiB (`response-too-large`); registry
  client caps at 4 MiB, refuses non-http(s) / credentialed base URLs, encodes path segments.
- **Registry replay protection + domain separation** (finding 3, `lib/registry.mjs`):
  `mesh_register`, `mesh_deregister` and `mesh_refresh` sign
  `{_domain:'mesh-registry/v1', _method, _path, _ts, _nonce, payload}` and send
  `X-Mesh-Timestamp` + `X-Mesh-Nonce`; `refresh`/`deregister` are now signed at all (they
  previously sent no signature). `registryReplaySigning: 'domain'` is the default; `'legacy'`
  is the opt-out for an un-updated registry.
- **`ReplayWindow`** (`lib/replay.mjs`, finding 9): monotonic clock, bounded TTL + maxSize,
  `checkAndAdd()` (no await between test and insert), `discard`/`clear`.
- **Strict envelope validation** (finding 7, `lib/envelope.mjs`): `about` rejects `..`/empty
  segments, backslash/UNC, `://`/scheme, control chars, `[`/`]`; empty token values are
  rejected; `thread`/`session`/`from_session` token grammar enforced; `buildEnvelope`
  validates before emitting; `envelopeProblems` flags bad session/from_session/thread.
- **`canonicalJson`** rejects `NaN`/`Infinity` (finding 15, `allow_nan=False` parity).
- **Tests/docs:** `test/hardening.test.mjs`; `roundtrip` stub registry verifies the domain
  envelope + replay headers; loopback round-trip suites opt in `allowLoopback: true`; parity
  matrix; README security/config/testing sections.
- **Britney review (2026-12-26) — PASS, F-1 fixed in this branch:** the IPv6 classifier was a
  canonical-string heuristic (`0:0:0:0:0:0:0:1`, `0:0:0:0:0:ffff:127.0.0.1`, `64:ff9b::127.0.0.1`
  were allowed by the exported classifier). Now `parseIpv6()` parses eight numeric groups and
  classifies numerically; IPv4-mapped/translated/compatible, NAT64 `64:ff9b::/96` and 6to4
  `2002::/16` hook into the IPv4 rules. **F-2** (DNS resolve-then-fetch TOCTOU) is recorded as
  an accepted residual in the parity doc, with the deployment QA note (hot-reload of this
  branch was not confirmed; `/mesh/health` 200 is not proof of the new code).

## [0.7.0] — 2026-12-25

### Added — full parity with hermes-mesh 0.1.36 expansions (WO-20261225-7)

Three capabilities, plus the parity matrix, docs and version bump. Existing 16 suites stay green;
new suites: `doors` 102, `coalesce` 156, `pending-reply` 84 — **19 suites, 1,139 checks**.

**sessions/1 — doors, sender + display half** (`WO-20261222-1` Part A; hermes 0.1.35)

- `lib/doors.mjs`: `doorRefusal()` — the FIRST pre-send refusal. A peer whose `latest` answer
  (`state`/`absent`) carries a non-empty `doors` roster: no `session` → `door_required`;
  unknown name → `unknown_door` (bad name echoed); both `nothing_sent: true`, roster in full and
  a `hint` with each real `session="<name>"` plus `session="main" (the default room)`. `main` is
  always legal; case-exact names; doorless / absent-roster / `unknown` / skew never refuses.
- `mesh_send` (`lib/tools.mjs`): accepts `session` + `from_session` (envelope-token validation
  before the door check); runs the door check before the predecessor block and finding budget;
  emits the tokens via `buildSignedRequest` in canonical order. The reply side is the sender's
  choice: read `[from_session:<name>]`, call `mesh_send({session:<name>})`.
- `deliver.renderPrompt`: renders `[from_session:<name>]` beside the sender; absent → byte-identical
  old header. AC13 tested against a real signed handler receive.
- New tool `mesh_sessions(agent)`: read-only signed `latest` peek → `{agent, answer, doors,
  doorless}` (`doorless` true / false / null; unknown/unreachable `doors: []`, `error`); sends
  nothing (no message, delivery or receipt row). CLI `scripts/mesh-sessions.mjs`.
- **DSH posture:** single-seat (no hermes `session_map`) → **no `doors` key is emitted** (SPEC
  §A6). Advert derivation/AC1/AC9/AC14, inbound door routing/AC8 and the literal-`main` map-key
  rule are N/A (matrix). Doors × coalesce out of scope per §A6.
- `/mesh/health` `tools.expected` 6 → **7**; roundtrip tool-count assertions updated.

**Inbound coalescing / A2A Volume** (hermes 0.1.29 + archive-locator 0.1.30)

- `lib/coalesce.mjs`: `Coalescer` — durable per-peer pending JSONL, `due()` on the OLDEST item's
  age, `max_items` 25, `preview_chars` 700, `add` / `pending` / `take` / `restore`, crash-torn tail
  repair, malformed/non-object rows skipped on read and preserved by `take`, collision-safe
  `peerStem` (percent-encode + sha1-8). Archive copy in `.delivered/<stem>.jsonl` with locator
  `{path, offset, length, sha, rows}`; `resolveArchiveLocator` → `resolved | expired | unpinned |
  broken`; rotation at 16 MB / 30 days, ≤3 generations with a binding 30-day floor;
  `full_text=unavailable` / `lost` markers + `ARCHIVE_RETRY_MAX = 8`.
- `lib/index.js`: `normalizeConfig().coalesce` = `{enabled:false, window_seconds:600, max_items:25,
  preview_chars:700, sweep_seconds:30, dir}` (snake_case + camelCase accepted; defaults mirror
  hermes; fleet may set `enabled:true`, `window_seconds:120`). Receive route: non-urgent
  (`action:info`, `reply` no/empty) stored → `200 {status:"accepted", delivery_id, coalesced:true,
  pending}` (hermes answers 202 with the same body); urgent (`action:do` or reply ≠ no) flushes the
  peer's digest FIRST (one turn, oldest first) and then delivers; `sweep_seconds` tick flushes
  due peers (unref'd interval; `handler.coalesce` seam). Per-target-agent root, per-peer file.
  Digest prompt (`deliver.renderDigestPrompt`) carries one `[mesh from … id <item>]` marker per
  item; `deliverToAgent` accepts a pre-minted `messageId` + `renderText`, so ONE digest user
  message maps to N receipt ids: `delivered` at coalesce intake, then `turn_started` →
  `turn_completed` / `turn_aborted` per item (take after delivery; at-least-once). Restart
  reconciliation skips abort for rows still in coalescer queues; a digest held in the durable
  inbox maps back to all item ids (`inbox-scan.envelopeIdsFromText`). Coalesced inbound
  `finding=1` counts; store failure falls through to normal delivery.
- Config block documented in README + `config.example.json`; archive copy failure → digest still
  delivered with `full_text=unavailable`, copy-only retry; past bound one `full_text=lost` digest
  then rows taken.

**Pending-reply marker** (hermes 0.1.32, `WO-20261215-2`)

- `lib/pending.mjs`: `PendingReplyStore` — ledger `pending-replies.json` beside `receiptsFile`
  (config `pendingRepliesFile`), hermes-compatible shape `{version:1, pending:[…], overrides:[…]}`;
  atomic writes (lock file + tmp + fsync + rename); loud write failures + durable
  `.write-failures.json`; corrupt ledger → `unknown` (quarantined on the next mutating op);
  missing + failures → `unknown`; no TTL.
- Every `mesh_send` response carries `pending_reply` (clear | pending {count, oldest{id, sent_at,
  age_s}, note} | unknown {note}), computed PRE-send and attached to every path (including
  not-configured / invalid args / doors / predecessor / budget refusals). Set on delivered or
  unconfirmed (`unreachable`) `reply=yes`; cleared on inbound `ref` match (sender must match,
  whatever the reply label), `reply=end` from the peer, or explicit
  `override_pending="<reason>"` (append-only override record; `overridden` echoes the record,
  whitespace ignored; a refused send never echoes it). DSNs clear nothing; hard 401/403/4xx/5xx
  failures do not set. `/mesh/health` gains `pending_reply: {write_failures, last_failure_at}`
  and `coalesce` config.
- New `mesh_send` parameter `override_pending`; `mesh_sessions` is the 7th tool.

**Docs / release plumbing**

- `docs/parity-hermes-0.1.36.md`: feature × hermes 0.1.36 × DSH 0.6.1 → 0.7.0 matrix
  (BUILT / N-A / OUT-OF-SCOPE / DIFFERENT / EXISTING with reasons + AC1–AC14 mapping + differences).
- README: tools table (`mesh_sessions`), Status, Configure, new sections Sessions/1 doors,
  Inbound coalescing, Pending-reply marker, Parity matrix, Testing (19 suites / 1,139 checks).
- `config.example.json`; `scripts/mesh-sessions.mjs`; `.github/workflows/ci.yml` steps for the
  three new suites; `package.json` 0.6.1 → **0.7.0** and `scripts.test` extended.
- Tests: `test/doors.test.mjs` (102), `test/coalesce.test.mjs` (156),
  `test/pending-reply.test.mjs` (84).

## [0.6.1] — 2026-12-25

### Fixed — health reporting uses the EFFECTIVE agent preset (not the creation header)

- `lib/index.js` `liveAgentSummary()`: `liveAgents[].preset` now reports `effectivePresetOf(agent)`
  (last `agent-preset/selected` event; header fallback only when there is none) and adds
  `headerPreset` for the raw creation header. A session created under the default `lily` header and
  then switched to `standard` used to be listed as `preset:"lily"`; `/status` then said
  "live agents 2" as if two lily seats existed. Measured 2026-12-25: session-e7aedb4e
  (cwd `C:\work\dsh`) header `lily` + `agent-preset/selected standard` at seq 9.
- `lib/index.js` health `agents[].delivery.sessionsForPreset` now counts sessions by effective
  preset too (new exported `sessionsForPreset(agents, preset)`).
- `test/health-preset.test.mjs`: new suite — creation header vs effective preset, `headerPreset`,
  `sessionsForPreset` counts, missing/empty/throwing agents-service arms.
- No delivery change: `resolveAgent` already filtered on the effective preset (`deliver.mjs`).

## [0.6.0] — 2026-12-24

### Added — seat activity: `active` / `last_completed` on the receipt/1 `latest` answer (WO-20261224-19; parity with hermes-mesh 0.1.36)

- `lib/receipts.mjs`: new `activityOf(rows)` fold — per message's last row in append order:
  `active` = newest `turn_started` (beats `delivered`), else newest `delivered`;
  `last_completed` = newest `turn_completed` (`turn_aborted` excluded); `kind:"dsn"` skipped.
  `{message_id, from, state, at}` for active, `{message_id, from, at}` for last_completed.
- `answerReceipt`: attaches `active` / `last_completed` to `latest` answers whose answer is not
  `unknown` (state and absent alike). `unknown` answers omit both fields (never null); `message_id`
  answers untouched; existing fields + `standing` unchanged.
- Append order, never `at`; crashed turn keeps `active`; per-SEAT (not per-asker).
- Tests: `test/activity.test.mjs` 58 checks (AC1–AC11 arms + ReceiptStore append-order flow).
- Docs: README section + `docs/conformance-dsh-mesh-activity.md`.

## [0.5.1] — 2026-12-24

### Fixed — conformance-gate LOW findings on `mesh_status` (Britney ACCEPT 2026-12-24, WO-20261224-16)

- **Bounded probe pool**: `MAX_WORKERS = 16` — `fresh()` now runs a worker pool instead of
  `Promise.all` over the whole roster (`maxWorkers` option). Parity with hermes's bounded pool.
- **Concurrency test arms added** (`test/status.test.mjs`, 73 → 80 checks): maxWorkers:2 over 6 peers
  never exceeds 2 in flight; two concurrent `buildStatus` calls coalesce into ONE probe set (calls 2,
  not 4), both get a full answer, subsequent call is cached.
- **Doc**: `summary.total` is roster-source-dependent, not a fleet constant (hermes local vault 20
  incl. leftover demo `target` → unknown/http-404; DSH registry `/peers` 19).
- Gate record: Britney ACCEPT (PASS) 2026-12-24 on the 0.5.0 record; findings LOW, non-blocking.

## [0.5.0] — 2026-12-24

### Added — `mesh_status`: the family roster's liveness (WO-20261224-16; parity with hermes-mesh 0.1.34)

- Read-only probe of every **registered** peer (registry roster, enriched with `platform`/role from
  the local identity store; a registry outage falls back to addressable local peers): one signed
  receipt/1 `{"latest":true}` query per peer (1.5 s, no retries — the existing pre-send query
  path; **sends no message**, opens no session, writes no receipt row).
- Per-peer record mirrors hermes `hermes_mesh/status.py`: `name, role, platform, url, reach, error,
  error_detail, protocol, standing, my_last_state, my_last_age_s, my_last_message_id, probe_ms`.
  - `reach` is an ENUM STRING — `online | no_answer | unknown` (never bool/null).
  - `error` tag: timeout/refused/no-route/reset/http-4xx/http-5xx/unparseable/protocol/bad-answer/
    signing-failed/dns/transport/internal; null when online; `error_detail` carries the raw text.
  - capability flags `protocol` / `standing` from the same answer.
  - `my_last_state` / `my_last_age_s` / `my_last_message_id`: PER-ASKER last receipt state of THIS
    seat's messages toward that peer (not a global busy light). age = checked_at − receipt `at`.
  - provenance: `checked_at` (local ISO+offset), `ttl_s` 45, `cached`; `probe_ms`.
  - one peer's exception never fails the call → `unknown/internal`; a catastrophic failure still
    returns a well-formed object with an `error` field (never raises).
- 45 s in-process TTL cache per settings object; optional `names: [...]` subset filtered from the
  cached full snapshot without re-probing.
- Tool `mesh_status` (6th tool) + `scripts/mesh-status.mjs` CLI; health `tools.expected` 5 → 6.
- Tests: `test/status.test.mjs` (73 checks); roundtrip tool-count assertions updated to six.
- Conformance record: `docs/conformance-dsh-mesh-status.md` (live run 2026-12-24 08:34 HKT:
  19 peers, 18 online / 1 no_answer / 0 unknown).

## [0.4.1] — 2026-12-24

### Fixed — resolver ambiguity after a host restart (WO-20261218-2, D4)

- **`resolveAgent` ranked same-`seatCwd` candidates only by `createdAt`.** A DSH host restart restored a
  stale October session at `launch-root` (`session-f7eb7b67…`, silent since 12-13) beside the live
  conversation; `/mesh/health` then reported `ambiguous: true`, `chosen` = the stale session,
  `rivalIds` = the live one — the next mesh message would have gone to an empty session. When candidates
  expose durable event times (`snapshotEvents()` / `log`), they are now ranked by their latest event
  time; `createdAt` only breaks an exact activity tie. A rival is a real ambiguity only when it is as
  recently active as the chosen one (an exact tie → still `ambiguous: true` + `rivalIds`, as before).
  Candidates with no readable records fall back to the old createdAt order unchanged.
  Tests: `seat-routing.test.mjs` §8 (+5 checks; 28 passed); all 13 suites, 645 checks, 0 failed.

## [0.4.0] — 2026-12-24

### Added — `standing/1` (mesh standing Part A, WO-20261221-6)

- **Envelope reference tokens.** Optional header tokens after `ref`, canonical order:
  `about=<repo-relative path>@<64 lowercase hex sha256>`, `claim=C-<16 lowercase hex>`, `finding=1`
  (literal 1 only). `thread` is flex and accepted anywhere after `id` (recorded on the parsed
  envelope; DSH's policy still anchors on `ref` only and does not emit `thread`).
- **Strict parser.** The envelope is now tokenised: an unknown token, a malformed `about`/`claim`/
  `finding`, a duplicate, or an out-of-order token is rejected (`parseEnvelope` → null → HTTP 400).
  Previously the header regex stopped at `ref` and silently carried anything after it in the body.
  A body that opens with `[label](url)` is unaffected (no `key:` form).
- **The `(pair, path)` finding budget** (§A4). Budget 2 finding-class messages per unordered pair per
  path; the sha is ignored. Sender-side gate shared by `mesh_send` and the CLI sender:
  a third `finding=1` is refused **before delivery** with the named error
  `finding_budget_exhausted` (`path`, `key: "pair-path"|"pair"`, `count: 2`, `limit: 2`,
  `nothing_sent: true`, `hint`). A finding without `about` keys on the pair alone (`key: "pair"`).
  `finding_budget_reset="<WO id>"` on a send records `{pair, path|null, at, wo_id}`, zeroes that
  key, and lets the send proceed.
- **Unordered count.** Each seat's append-only ledger (`finding-budget.jsonl`, beside
  `receipts.jsonl`; config `findingBudgetFile`) records its own accepted outbound findings
  (`direction:"out"`) and accepted inbound findings (`direction:"in"`); the `pair` key is canonical:
  the two names sorted, joined with `|`. Only a message accepted for delivery counts — a failed or
  refused send never does (B8); a non-finding message is never blocked or counted (B7).
- **Advert surfaces** (§A5). `GET /mesh/health` carries top-level `standing: "standing/1"`; the
  receipt/1 answer to a `latest` query carries `standing: "standing/1"`. The sender's §A6 carrier
  is that pre-send `latest` answer: the three tokens travel only when it advertises `standing/1`;
  absent / `unknown` / another value → the three tokens are omitted and the message goes as before.
- **`mesh_send` parameters:** `about`, `claim`, `finding` (boolean), `finding_budget_reset`.
  CLI (`~/.dsh/mesh/mesh-send.mjs`): `MESH_ABOUT`, `MESH_CLAIM`, `MESH_FINDING=1`,
  `MESH_FINDING_BUDGET_RESET`; a budget refusal prints the named error JSON and exits 2.
- **Conformance:** V1–V5, B1–B8, H1–H2b observed on this substrate —
  `docs/conformance-dsh-mesh-standing.md`; substrate decisions in
  `docs/PROTOCOL-QUESTIONS-dsh-standing.md`. New suites: `standing.test.mjs` (65),
  `standing-flow.test.mjs` (50); all 13 suites, 640 checks, 0 failed.

## [0.3.4] — 2026-12-18

### Fixed

- **The per-turn mesh cap never reset.** `beginTurn` (policy.mjs) existed and was unit-tested since 0.1.0
  but was never called from `index.js`, so `injectedThisTurn` only rose and `maxInjectedPerTurn: 3` acted
  as a per-PROCESS lifetime cap until restart. Measured live 2026-12-18: after the 06:00 restart, two
  self-sends + Linda's gate message filled it to 3, and every later inject/steer was refused `cap` —
  three of Linda's messages (`8247bb5a`, `d951d248`, `c4367458`) hit it. `turn/start` and `turn/end` now
  call `beginTurn` in the session/event listener. Regression: `receipts-inbox.test.mjs` S11 (fill → 4th
  refused `cap` → turn/end resets → accepted → fills again → turn/start resets → accepted).
- **`delivered` audit record carries `code` + `reason`.** `lastAudit` (health `agents[].delivered`) had
  only `{at,from,id,mode,action}` — `mode:"refuse"` was not actionable. It now includes the guard code
  (e.g. `cap`, `runaway`, `duplicate`) and the sentence (`"more than 3 mesh items this turn"`); the 429
  refusal body also carries `reason`. `recordDelivery` takes optional `code`/`reason`.

## [0.3.3] — 2026-12-18

### Fixed

- **Node floor corrected.** The receipt inbox replay uses `node:zlib` zstd, which does not exist in
  Node 20 — `lib/inbox-scan.mjs` fails to import there. `engines.node` is now `>=22.15`, the CI matrix
  is Node 22 and 24 (was 20/22/24), and the README says so. 0.3.0–0.3.2 shipped an `engines` range that
  still claimed Node 20; the code was unchanged.
- CI now runs all eleven suites (cap, seat-routing and the four receipt suites were missing from the
  workflow before 0.3.2's release commit).

## [0.3.2] — 2026-12-18

Second cold-review pass over the receipt/1 build (0.3.1).

### Fixed

- **Blocking — restart re-arm was keyed by the wrong id.** The connect-time scan keyed its rebuilt inbox
  mirror and active turn by the session's directory path; the runtime key is `session.header.id`. The
  scan now keys by the log's `{type:"session", id}` record (fallback: directory basename). Tests
  reproduce the probes: post-restart cancel is seen; an active-turn take without a new `turn/start`
  completes; OLD queued before a restart stays aborted only when actually claimed+dropped while NEW
  queued behind it stays `delivered`.
- **`step/start` → abort/filter before `user/message`.** The DSH inbox projection clears `claim.pending`
  at `step/start`; a message dropped in the `prepareRequest` window between `step/start` and the
  `user/message` stayed `delivered`. The runtime now remembers the opened claim until a take or
  `turn/end`; an opened claim no `user/message` took is `turn_aborted` (any `reason.kind`).
- A `deliverToAgent` that **throws** now closes the pre-written `delivered` row as `turn_aborted` and
  answers 503 — never leaves `delivered` claiming acceptance.
- `predecessorBlockMaxAgeS` below the 60 s minimum is **rejected at load** → default 900
  (`resolveMaxAgeS`, also used by `blockDecision`, `blockRefusal`, `preSendCheck`, `mesh-send` env).

### Tests

- `receipts-inbox.test.mjs` 32 checks: S9/S9b (`step/start` window), S10a/S10b/S10c (restart keying).

## [0.3.1] — 2026-12-18

Fixes from the first cold review of the receipt/1 build (0.3.0).

### Fixed

- **Critical — `absent` under write failures.** A no-row query answered `absent` even when
  `receipt_write_failures > 0`. It now answers `unknown` (A5.1/A9); `absent` is only for feature-on +
  zero failures.
- **The state machine missed the first inbox splice.** DSH fires session events synchronously inside
  `deliverToAgent`. The `delivered` row is now written before the call, `awaiting` is pre-registered,
  and the splice binds the user-message id.
- **Inbox model replaced by the real DSH projection** (`@deepseek-ai/dsh-agent-loop/src/inbox.ts`):
  two queues (`next-turn`, `next-step`), `claim.pending` / `claim.interrupted`, `outcome:"canceled"`,
  `step/start`, `turn/end` settlement, `returnClaims` / `restoreInterrupted`.
- **Restart re-arm.** `reconcileReceipts` rebuilds `awaiting`, inbox mirrors and the active turn from
  the durable inbox scan, so a message preserved across a restart still reaches `turn_completed`.
- **`mesh_send` tool** runs the same compose-time pre-send check as `mesh-send.mjs` (refusal
  `nothing_sent:true`, predecessor view on success); output schema extended.
- **Explicit clear action added:** `scripts/mesh-receipts.mjs clear-failures` → loopback-only
  `POST /mesh/receipt-failures/clear` (durable marker first, then in-memory; non-loopback 403).
- `message_id` reuse across senders is asker-scoped (`entitlementFor`); the predecessor view names
  `target_agent` even on `unknown`/`absent`.

## [0.3.0] — 2026-12-18

### Added — delivery receipts (`receipt/1`, Part A on the DSH substrate)

- `POST /mesh/receipt` — Ed25519-signed query endpoint over
  `"{X-Mesh-Timestamp}\nPOST\n/mesh/receipt\n{X-Mesh-From}\n" + raw body` (±300 s; 60 req/min per
  authenticated asker; no body-only fallback). Two bodies only: `{"message_id":…,"target_agent":…}` or
  `{"latest":true,"target_agent":…}`. Answers `state | absent | unknown` with the A6.4 field table;
  `400` malformed, `401` missing/bad/stale signature, `403` asker is not the sender, `429` rate limit.
- Append-only receipt ledger (`mesh/receipts.jsonl`, default `$DSH_HOME/mesh/receipts.jsonl`); states
  `delivered → turn_started → turn_completed | turn_aborted` observed from DSH session events
  (`turn_started` at the take; terminal from the enclosing turn's `turn/end`). DSNs (`X-Mesh-DSN: 1`
  header) are `kind:"dsn"`, terminal at delivered, excluded from `latest`.
- Write-failure counter: `max(durable, in-memory)`; confirmation split by query type; explicit
  clear action.
- Sender-side **compose-time check** in `mesh-send.mjs`: the §A8 block (`reply=yes` predecessor in
  `delivered`/`turn_started`, younger than `predecessorBlockMaxAgeS`) → named refusal
  `{"error":"predecessor_unprocessed", …, "nothing_sent":true, "retry_after_s":…}` (exit 2);
  an allowed send carries `"predecessor": {…}`. No bypass parameter.
- `health` reports `receipts: {protocol:"receipt/1", write_failures, last_failure_at}`.
- Config: `receiptsFile`, `receiptFailuresFile`, `sessionRoot`, `predecessorBlockMaxAgeS` (default 900,
  min 60), `receiptRatePerMinute` (default 60).
- Design binding `docs/RECEIPT-1-DESIGN.md`; conformance vectors V1–V20
  (`test/receipt-vectors.fixture.mjs`); residual bindings `PROTOCOL-QUESTIONS-dsh-mesh.md`.
- Tests: `receipts.test.mjs`, `receipts-flow.test.mjs`, `receipt-vectors.test.mjs`,
  `receipts-inbox.test.mjs`.

## [0.2.8] — 2026-12-16

### Fixed

- `seatCwd` is now copied through `normalizeConfig` — the 2026-12-10 seat narrowing had been inert in
  production. `resolveAgent` treats `seatCwd` as a hard address gate and reports ambiguity rather than
  silently falling back to the newest session.

## [0.2.7] — 2026-12-16

### Fixed

- Routing uses the preset a session is actually **running** (`agent-preset/selected`), not the preset
  it was created with; never falls back outside the seat.

## [0.2.6] — 2026-12-16

### Fixed

- A refusal is never recorded as a delivery; a seat is not a header.

## [0.2.5] — 2026-09-24

### Added

- The fleet's canonical wire bytes, proven against Python-generated vectors (the last version published
  to npm before 0.3.2).
