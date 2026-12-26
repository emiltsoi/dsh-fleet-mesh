# dsh-fleet-mesh

**Session-aware mesh relay for DSH agents.**

Standard agent-to-agent messaging is request/response — fine for one-shot jobs, inadequate for
conversational coordination. `dsh-fleet-mesh` adds **session-preserving** communication: when
one agent sends to another, the recipient knows who asked, what they are responding to, and
whether an answer is wanted. An inbound envelope is not a notification; it is a **prompt**.

One plugin serves the whole *substrate*, not one agent: agents are configured in a single
`agents:` map, and **one port** dispatches by the envelope's `[to:]` token. A second DSH agent
needs no second plugin and no second listener.

```
Sender: mesh_send(agent="ada", message="Review this plan", action="do", reply="yes")
  │
  ├─ 1. Resolves Ada's identity from the peer directory
  ├─ 2. Pads [mesh][v:1][from:lily][to:ada][id:uuid][action:do][reply:yes]
  ├─ 3. Ed25519-signs "{timestamp}\n{body}" with the sender's own private key
  └─ 4. POSTs to Ada's mesh endpoint, inside one shared 10 s delivery budget
```

## Status

**Both halves are complete and tested** — 1,328 assertions across twenty-one suites (Node 22 and
24 in CI). Version **0.9.0** adds seat auto-resume + the `sessionIdOverride` belt
(WO-20261225-23): after a host restart the plugin resumes the canonical seat so mesh and Telegram
traffic can reach it without a click — see *Autostart & seat auto-resume* below and
[docs/wo-20261225-23-autostart.md](docs/wo-20261225-23-autostart.md). Version **0.8.0** added the
mesh-peer-registry PR #4 hardening parity (WO-20261226-14): strict SSRF target policy,
redirect/response-cap hardening, registry replay + domain separation, `ReplayWindow`, and strict
envelope validation — see [docs/hardening-parity-20261226.md](docs/hardening-parity-20261226.md).
Version **0.7.0** closed the remaining capability gaps against **hermes-mesh 0.1.36**: sessions/1
door sending + `mesh_sessions`, inbound coalescing / A2A Volume (with archive pins), and the
pending-reply marker. The full feature × hermes × DSH matrix is in
[docs/parity-hermes-0.1.36.md](docs/parity-hermes-0.1.36.md).

*Receiving:* signature verification, the delivery matrix, the wake list, the replay window,
per-envelope dedupe, the runaway breaker, and (opt-in) inbound coalescing.

*Sending:* the seven tools below, built on the same tested libraries — envelope signing, the
delivery retry budget, the peer directory, and a registry client. `mesh_send` runs the sessions/1
door check as its first pre-send refusal and attaches the pending-reply view to every response.

*Delivery receipts (`receipt/1`):* an append-only receipt ledger, a signed `POST /mesh/receipt`
query endpoint, and the sender-side block on an unprocessed `reply=yes` predecessor — see
[Delivery receipts](#delivery-receipts--receipt1).

## Tools

Named exactly as hermes-mesh names hers, so muscle memory transfers between substrates.

| tool | purpose |
|:---|:---|
| `mesh_list` | list peers from the local identity store — read-only, no network |
| `mesh_send` | sign and deliver one envelope; reports **delivered** or a failure, never queues silently |
| `mesh_sync` | fetch peer identities from the registry into this deployment's own cache |
| `mesh_register` | publish this agent's row — name, receive URL and public key — to the registry |
| `mesh_deregister` | withdraw this agent's row |
| `mesh_status` | the FAMILY roster's liveness — read-only signed receipt/1 probe of every registered peer: `reach` (online/no_answer/unknown), error tags, capability flags, per-asker last state; 45 s cache |
| `mesh_sessions` | peek at a peer's sessions/1 doors — read-only signed receipt/1 `latest` probe; `{agent, answer, doors, doorless}`; sends nothing (no message, no delivery, no receipt row) |

`mesh_send` returns a result rather than a promise of one: `state` is `delivered` or `error`,
and a failure names its cause (`unreachable`, `unauthorized`, `unknown-peer`, `not-configured`,
`door_required`, `unknown_door`, `predecessor_unprocessed`, `finding_budget_exhausted`,
`invalid_session`, …). Every response also carries `pending_reply` (clear | pending | unknown).
There is no outbound queue behind it — see below. `scripts/mesh-status.mjs` and
`scripts/mesh-sessions.mjs` expose the two read-only probes from the command line.

## What it does NOT do

- **No outbound spool.** A send either lands or fails informatively. A spool that reports
  success while nobody is home is a lie the sender then acts on.
- **No `session.cancel`.** Interrupting an agent's work is a human's call, never a peer's.
- **No doors advert.** DSH is single-seat per agent (one live session per effective preset /
  `seatCwd`, no hermes `session_map`), so its `latest` answer emits **no `doors` key** — SPEC
  sessions/1 §A6 compliant. It does implement the sender half (`door_required` / `unknown_door`,
  `main`, `from_session`, `mesh_sessions`). See [Sessions/1 — doors](#sessions1--doors-sender-side--mesh_sessions).
- **No thread ledger yet.** Terminal replies pass through; a ledger waits until a thread
  actually needs closing. (Consequently hermes's open-thread leases / `THREAD_CLOSED` / busy gate
  are not ported — recorded in the parity matrix.)
- **No read state.** `receipt/1` records delivered, turn_started, turn_completed and turn_aborted —
  never whether the message was read.
- **No fleet-wide wake policy.** If a transport has none — as hermes-mesh does not, where
  signature verification at intake *is* the allowlist — then the wake list here is the only
  thing between a chatty peer and a bill.

## Install

```bash
pnpm add dsh-fleet-mesh
```

Then add it to your profile's bundles. The plugin ships a **neutral default**: it inserts its
row with no config, so a fresh install opens nothing and serves nobody.

## Configure

Supply your own values as an id-targeted override in your profile's patch layer:

```yaml
- id: dsh-fleet-mesh
  config:
    host: '0.0.0.0'            # loopback-only by default
    port: 8760
    allowLoopback: true        # WO-20261226-14 strict SSRF opt-in: admit loopback/RFC1918/
                               # link-local outbound targets (LAN mesh needs it). Default false —
                               # never auto-allowed; has nothing to do with TLS verification.
    registryReplaySigning: domain  # PR #4 signed-mutation form (default; X-Mesh-Timestamp +
                               # X-Mesh-Nonce + domain envelope). 'legacy' = old bare-payload
                               # signature for a registry that has not taken PR #4.
    allow:                     # the real door, checked before anything else runs
      - 192.168.0.0/23
    durableRoute: '...'        # named in an "unreachable" reply, so a sender is told
                               # where to write instead of retrying into a void
    pendingRepliesFile: '...'  # default: pending-replies.json beside receiptsFile
    coalesce:                  # inbound coalescing — opt-in, default OFF
      enabled: false           # true = non-urgent info waits and arrives as one digest turn
      window_seconds: 600      # hermes default; the fleet deployment uses 120
      max_items: 25            # per digest; the rest stays on disk
      preview_chars: 700       # per item; long bodies archived + pinned
      sweep_seconds: 30        # flush tick
      dir: '...'               # default: <dirname(receiptsFile)>/pending/<target-agent>/
    agents:
      <agent-name>:
        preset: <preset>       # the session is resolved by PRESET, never by a pinned id
        sessionId: null        # optional override for the odd case
        keyPath: '...'         # this agent's Ed25519 private key (PKCS8 PEM)
        wake: []               # who may START a turn — empty ships by default
```

A complete, copyable shape (placeholders only, no secrets) is in
[`config.example.json`](config.example.json). The plugin ships **no subnets and no names**: which
networks may reach a listener, and who may wake an agent, are a deployment's decisions.
Coalescing is opt-in like hermes: the shipped default is OFF; to reduce A2A Volume a deployment
sets `coalesce.enabled: true` (and may use the fleet's deployed `window_seconds: 120`).

## Why it binds its own listener

The obvious implementation is to register a route on the harness's own web server. **It cannot
work, and the reason is measured rather than assumed:** that server binds `127.0.0.1` only, so
a peer's POST never completes a TCP connection. Widening it to `0.0.0.0` would expose the
entire web surface — GUI, API, and every other plugin's routes — which is a far larger act than
opening one mesh route.

So this plugin owns its listener and exposes **only** `/mesh/*`.

| route | purpose |
|:---|:---|
| `POST /mesh/receive` | verify an Ed25519-signed envelope, then deliver it as a prompt |
| `GET /mesh/health` | whether delivery is actually *possible*, not merely that the process is alive |

## The source-address allow list

Node can bind an address or all interfaces; it **cannot bind a subnet**. So the network limit
lives in the request path, checked **before** JSON parsing, before the peer lookup, and before
any signature work — an unwanted caller cannot make this process do work.

`192.168.0.0/23` **is** "192.168.0.\* and 192.168.1.\*": a /23 spans 192.168.0.0 through
192.168.1.255. One rule rather than two, so the halves cannot drift apart. Loopback is always
admitted.

Two details are load-bearing:

- **IPv4-mapped addresses are normalized first.** Node reports an IPv4 peer on a dual-stack
  socket as `::ffff:192.168.1.34`; without normalization the allow list would silently reject
  every legitimate LAN caller — a failure that looks exactly like "the peer cannot reach me".
- **Non-loopback IPv6 is refused outright** rather than half-matched.

## Envelope format

Bracketed header, then a free-form body:

```
[mesh][v:1][from:<sender>][to:<recipient>][id:<uuid>][session:?][from_session:?][action:do|info][reply:yes|no|end][ref:?]
```

`action` and `reply` are **optional on receive** (a missing value defaults to `info`/`no`) but
**required on send** — omitting them is how a tolerant receiver silently downgrades a request
into an acknowledgement. `to: '*'` is a broadcast, and **a broadcast never wakes anyone**.

## The delivery matrix is the harness's own semantics

Each policy decision maps to one word — the name of an agent method — so the two cannot drift:

| situation | call | effect |
|:---|:---|:---|
| idle, or busy + **new thread** | `agent.followup(msg)` | `next-turn` + wake — a whole turn, now or at the boundary |
| busy + **same thread** (`ref`), or `action: do` from a listed peer | `agent.steer(msg)` | `next-step` + wake — joins the work in progress |
| off the **wake list**, or a broadcast | `agent.inject(msg)` | `next-step`, **no wake** — lands at the next step |

The inbox is a **durable projection** over session events, so a queued message survives a
restart. A spool held in plugin memory would not.

## Security, replay protection, and durable delivery

- **Authentication is the signature**, over the **raw** request bytes — never over
  re-serialized JSON, which would reorder keys and break every signature. The signed form is
  `"{X-Mesh-Timestamp}\n{body}"`, with a fallback to the body alone for senders that omit the
  timestamp.
- **No CSRF guard**, unlike a browser-facing write route: this is a server-to-server webhook.
  A peer's POST carries no `sec-fetch-site` and no browser origin, so a same-origin check would
  reject every legitimate sender.
- **Replay window** (300 s default) plus a per-process dedupe set, so a redelivered envelope can
  never fire a second turn. In-request retries make duplicates expected, not theoretical.
- **Outbound target policy (SSRF, WO-20261226-14 / mesh-peer-registry PR #4 finding 1):** an
  outbound peer URL is validated before any attempt. Literal loopback, RFC1918 private,
  link-local (incl. `169.254.169.254`), IPv6 loopback/ULA/link-local and documentation ranges
  are **refused by default** (`loopback-blocked`, detail names the knob) — there is no
  auto-allow. Hostnames are DNS-resolved and **every** returned address is checked. IPv6 is
  parsed to eight numeric groups — never matched as text — so uncompressed spellings and the
  embedded families (IPv4-mapped `::ffff:0:0/96`, translated `::ffff:0:0:0/96`, compatible
  `::/96`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) get the same verdict as their IPv4
  equivalent. The LAN mesh opts in explicitly with `allowLoopback: true`. CGNAT, benchmark,
  multicast and reserved ranges stay blocked even then. This knob is about *target admission
  only*: Node `fetch` always verifies TLS and this port has no `CERT_NONE`/`verify_tls`
  coupling to disable. **Accepted residual (F-2, Britney review):** DNS resolve-then-fetch is a
  TOCTOU — every address is checked before the request, but fetch re-resolves; closing it needs
  connection pinning (e.g. an undici Agent with a fixed lookup). Recorded in
  [`docs/hardening-parity-20261226.md`](docs/hardening-parity-20261226.md).
- **HTTP client hardening (finding 6):** redirects are never followed (`redirect: 'manual'`;
  a 3xx is `redirect-blocked`), outbound webhook responses are capped at 64 KiB
  (`response-too-large`), registry responses at 4 MiB, registry base URLs must be http(s) with
  no embedded credentials, and URL path segments are percent-encoded.
- **Registry replay protection + domain separation (finding 3):** `mesh_register`,
  `mesh_deregister` and `mesh_refresh` sign the PR #4 envelope
  `{_domain:'mesh-registry/v1', _method, _path, _ts, _nonce, payload}` and send
  `X-Mesh-Timestamp` + `X-Mesh-Nonce` (32 hex; 1–128 printable ASCII); `deregister`/`refresh`
  are now signed at all. `registryReplaySigning: 'domain'` is the default; `'legacy'` sends
  the old bare-payload signature with no replay headers for a registry not yet on PR #4.
- **Strict envelope validation (finding 7):** `about` is repo-relative — no `..`/empty
  segments, backslash/UNC, `://`/scheme, control chars, `[`/`]`; empty token values, malformed
  `thread`/`session`/`from_session` tokens are rejected (`parseEnvelope → null`); `buildEnvelope`
  validates before emitting (throws) so a sender cannot build what the parser would refuse.
- **Guards:** a per-turn injection cap, a wake budget, and a runaway breaker that stops two
  agents billing each other. The breaker is released by a real user message from the session's
  own event stream — **never by mesh traffic**, which must not be able to vouch for itself.
- **Fail informatively, never swallow:** an undeliverable message returns `unreachable` and
  names the durable route, so a sender never acts on a lie.

### Autostart & seat auto-resume — WO-20261225-23

After a Windows reboot the rack auto-logs-in (Emil), and a logon Scheduled Task brings DSH up;
this plugin then brings the **seat** live without a click.

- **D1 — Scheduled Task `Lily-DSH-Autostart`** (Windows, user `tsoiy`): trigger AtLogOn
  (`Delay=PT25S`), action `…\DeepSeek Harness.exe` (working dir = install dir), Interactive /
  Limited. On demand: `schtasks /run /tn Lily-DSH-Autostart` (works without an admin shell; it was
  registered as one's own interactive task via `Register-ScheduledTask`). Remove:
  `Unregister-ScheduledTask -TaskName Lily-DSH-Autostart -Confirm:$false`. XML summary and the
  WOL runbook are in [`docs/wo-20261225-23-autostart.md`](docs/wo-20261225-23-autostart.md).
- **D2 — seat auto-resume**: `autoResume` (default true when `sessionIdOverride` is set;
  `autoResume:false` opts out) starts `createSeatAutoResume` from `apply()`. It polls
  `agents.list()`; while no live session has the **effective preset** at `seatCwd`, it calls
  `agents.resume({ sessionId: sessionIdOverride })` — throttled by `autoResumeAttemptEveryMs`
  (5000), bounded by `autoResumeWindowMs` (180000; 0 = no limit), polling every
  `autoResumePollMs` (2000). It stops as soon as the seat is live.
- **belt — `sessionIdOverride`**: the canonical seat id. It is also applied to the sole/`self`
  agent's `sessionId` when that entry has none, so a FIRST inbound mesh/Telegram envelope to a
  cold host calls `agents.resume({sessionId})` and delivers. `resolveAgent` prefers an
  already-live seat at the same preset + `seatCwd` (e.g. a bridged session with a new id) over
  resurrecting the pinned pre-bridge id; the pin is resumed only when no live seat matches.
- **D3 — hold the mail**: `dsh-telegram-bridge` 0.4.0 retries `unreachable` / HTTP 503 deliveries
  every `deliverRetryIntervalMs` (12000) for up to `deliverRetryWindowMs` (180000) with the same
  signed envelope, instead of warning and dropping; the window expiring still warns (with the
  retry count). Non-retryable refusals (401/403/400) still warn immediately.
- **D4/D5 — runbook**: the operator/Zero steps (WOL → wait → `GET /mesh/health` → liveAgents →
  fallback `schtasks /run /tn Lily-DSH-Autostart`) live in `~/.dsh/body/WAKE-LILY.md`, with the
  measured reboot/WOL timings in `docs/wo-20261225-23-autostart.md`.
- **Live measurement (2026-12-27, EMIL_DESKTOP)**: shutdown initiated 05:40:35 → power-off
  05:41:41 → NAS WOL 05:42:32 → boot 05:43:01 → DSH via the task 05:43:54 → bridge start
  05:44:27 → **seat resumed `session/end-seed` 05:44:36** with no human input (first user
  message 05:46:52). First boot also caught the bridge `loopback-blocked` miss; see
  `dsh-telegram-bridge` 0.4.1.

### Hardening parity — WO-20261226-14

This release ports the applicable findings of `mesh-peer-registry` PR #4 (merge `04c9e73`,
review 17 findings: 2 Critical, 4 High, 8 Medium, 3 Low) to the Node/Windows relay. The full
finding-by-finding matrix — ported / partial / N/A-with-reason — is in
[`docs/hardening-parity-20261226.md`](docs/hardening-parity-20261226.md). In short: strict
outbound SSRF policy + no redirects + response caps, registry replay protection with domain
separation, a monotonic bounded `ReplayWindow`, strict `about`/token/envelope validation, and a
new adversarial suite (`test/hardening.test.mjs`, 149 assertions). This package has no registry
server, SQLite store, thread ledger, outbound spool or identity vault, so findings whose
counterpart does not exist here are marked N/A rather than silently dropped.

## Delivery receipts — `receipt/1`

`delivered` means a message was handed to a session — not that it was read (there is no `read` state
anywhere in this protocol). A receiver keeps an append-only ledger (`receipts.jsonl`, default
`$DSH_HOME/mesh/receipts.jsonl`) with one row per state transition:

| state | written when |
|---|---|
| `delivered` | the receiver accepted and queued the envelope (`session: null`) |
| `turn_started` | a session took the message — the `user/message` carrying it (at the take) |
| `turn_completed` | the enclosing turn ended `completed` |
| `turn_aborted` | it was cancelled, raised, refused at start, or the receiver restarted first |

A DSN (HTTP header `X-Mesh-DSN: 1`) is recorded as `kind:"dsn"`, terminal at `delivered`, and
excluded from `latest`.

**Query.** `POST /mesh/receipt`, signed with the same Ed25519 identity as the mesh over
`"{X-Mesh-Timestamp}\nPOST\n/mesh/receipt\n{X-Mesh-From}\n" + raw body` (±300 s; 60 req/min per
authenticated asker; no body-only fallback). Two bodies only:
`{"message_id":"…","target_agent":"…"}` or `{"latest":true,"target_agent":"…"}`. The answer is
three-valued — `state`, `absent`, or `unknown` — and always carries `answer`, `target_agent`,
`receipt_write_failures`, `protocol:"receipt/1"`; a `state` answer adds `message_id`, `state`,
`session`, `sessions`, `ambiguous`, `at`, `age_s`, `reply`. `400` malformed, `401` missing/bad/stale
signature, `403` asker is not the sender on that receipt, `429` rate limited. The peer's receipt URL
is derived from its webhook URL by replacing the final path segment with `receipt`.

**The block (sender side).** Before sending, `mesh-send.mjs` (and the `mesh_send` tool) asks the peer
for the `latest` predecessor. A send is **refused — nothing sent** — when the predecessor has
`reply:"yes"`, state `delivered` or `turn_started`, and `age_s < T` (`predecessorBlockMaxAgeS`,
default 900 s, minimum 60). Refusals are named JSON:
`{"error":"predecessor_unprocessed", …, "nothing_sent":true, "retry_after_s":…}` (the CLI exits 2);
an allowed send carries `"predecessor": {…}` on its result. `unknown` always passes; `reply:"no"`, a
completed/aborted predecessor, a decayed age, and a genuine terminator (`reply:"end"`, `action:"info"`,
`ref` set — the DSH envelope has no `thread` field) pass. There is no bypass parameter.

**Write failures.** A failed receipt append increments `receipt_write_failures`
(`max(durable marker, in-memory)`; `last_failure_at` = the later). With failures on record, a message
whose latest row is not *after* `last_failure_at` answers `unknown` (a `latest` query uses the
selected message's `delivered` row); `absent` is only answered by a clean, zero-failure store. Clear
explicitly: `node scripts/mesh-receipts.mjs clear-failures` (loopback-only; durable marker first,
then in-memory).

`/mesh/health` reports `receipts: {protocol:"receipt/1", write_failures, last_failure_at}`.

Contract: SPEC rev6 Part A + `conformance/VECTORS.md` (fleet authored tree); design binding
`docs/RECEIPT-1-DESIGN.md`; residual bindings `PROTOCOL-QUESTIONS-dsh-mesh.md`.

## Mesh standing — `standing/1`

Implements the substrate-neutral Part A of the mesh standing protocol (`mesh-standing-20261218`
SPEC rev3 + VECTORS): envelope reference tokens and the `(pair, path)` finding budget.

- **Tokens** (optional, after `ref`, in this order — `thread` is flex anywhere after `id`):
  `about=<path>@<sha256>` (repo-root-relative path, 64 lowercase hex sha of the bytes read),
  `claim=C-<16 lowercase hex>`, `finding=1` (literal 1; the sender declares it). The parser is
  strict: an unknown token, a malformed one, a duplicate or an out-of-order token → 400.
- **Budget 2** finding-class messages per unordered `(pair, path)`; the sha is ignored. The sender
  is refused *before delivery* on the third with `finding_budget_exhausted` (`key: "pair-path"`,
  `count: 2`, `limit: 2`, `nothing_sent: true`, `hint`). A finding with no `about` keys on the
  pair alone (`key: "pair"`, `path: null`). `finding_budget_reset="WO-…"` records the reset
  `{pair, path|null, at, wo_id}`, zeroes that key and lets the send proceed.
- **Unordered**: each seat keeps an append-only ledger (`finding-budget.jsonl` beside
  `receipts.jsonl`; config `findingBudgetFile`) of its own accepted outbound findings and of the
  inbound `finding=1` messages it accepted for delivery. `pair` is the two names sorted and joined
  with `|` (e.g. `cleopatra|linda`). A failed/refused send never counts; a non-finding message is
  never blocked or counted.
- **Advert**: `GET /mesh/health` carries `standing: "standing/1"`, and the receipt/1 answer to a
  `latest` query carries it too. The §A6 carrier is that pre-send `latest` answer: the three
  tokens are added only when it advertises `standing/1`; absent, `unknown`, or another value →
  they are omitted and the message goes out as before.
- **`mesh_send`** gains `about`, `claim`, `finding` (boolean), `finding_budget_reset`. The CLI
  sender reads `MESH_ABOUT`, `MESH_CLAIM`, `MESH_FINDING=1`, `MESH_FINDING_BUDGET_RESET`.
- Decisions where Part A left a choice to the substrate are in
  `docs/PROTOCOL-QUESTIONS-dsh-standing.md`; the observed vectors are in
  `docs/conformance-dsh-mesh-standing.md`.

## Family roster — `mesh_status` (WO-20261224-16)

`mesh_health` is THIS seat's counters; `mesh_status` is the FAMILY roster — parity with hermes-mesh
0.1.34 (`hermes_mesh/status.py`, WO-20261224-12). One read-only call, no arguments (optional
`names: [...]` subset):

- **Roster**: every registered peer from the mesh registry (`registryUrl`), enriched with
  `platform` (and fallback role/url) from the local identity store; a registry outage falls back
  to the addressable local-store peers rather than failing.
- **Probe**: one signed `receipt/1` `{"latest":true}` query per peer — the existing pre-send query
  path (`queryPredecessor`), 1.5 s budget, no retries. **Sends no message**; no session; no receipt
  store write.
- **Per-peer fields** (same names as hermes): `name, role, platform, url, reach, error,
  error_detail, protocol, standing, my_last_state, my_last_age_s, my_last_message_id, probe_ms`.
  - `reach` is an **enum string**, never bool/null: `online` (receipt/1 answered) |
    `no_answer` (timeout/refused/unreachable — a resting state, not an alarm) | `unknown` (no
    receipt path http-4xx, unparseable body, protocol mismatch, signing failure, local error).
  - `error` = per-peer tag (`timeout`, `refused`, `no-route`, `reset`, `http-404`…, `unparseable`,
    `protocol`, `bad-answer`, `signing-failed`, `dns`, `transport`, `internal`), `null` when online;
    `error_detail` = raw text when it differs from the tag.
  - capability flags heard from the same answer: `protocol` (`receipt/1`), `standing`
    (`standing/1` or null).
  - `my_last_state` / `my_last_age_s` / `my_last_message_id` — **PER-ASKER**: this seat's own last
    receipt state toward that peer. Not a global busy light; never compare across peers.
    `my_last_age_s` = `checked_at` − the receipt answer's `at` row timestamp, whole seconds.
  - provenance: `checked_at` (local ISO with offset), `ttl_s` (45), `cached`; `probe_ms` per peer.
- **Never raises**: one peer's exception → `reach=unknown, error=internal`; a roster or clock
  failure still returns a well-formed object (with `error`), never a throw.
- **Cache**: 45 s in-process TTL per settings object; an optional `names` subset is filtered from
  the cached full snapshot without re-probing.
- **Concurrency**: bounded pool of `MAX_WORKERS = 16` probes in flight (`maxWorkers` option); two
  concurrent `buildStatus` calls share one in-flight probe set (coalesced).
- **`summary.total` is roster-source-dependent, not a fleet constant** — registry `/peers` on DSH
  (19); hermes's local vault includes the leftover demo row `target` (20).
- **CLI** (for seats where the tool is not registered): `MESH_SELF=lily node scripts/mesh-status.mjs`
  (`--names ada,lily`, `--compact`). Env: `MESH_KEY`, `MESH_REGISTRY`, `MESH_FLEET_ROOT`.
- Conformance record: `docs/conformance-dsh-mesh-status.md`.

## Seat activity — `active` / `last_completed` on the `latest` answer (WO-20261224-19)

Parity with hermes-mesh 0.1.36 (`ReceiptStore.activity()` + adapter attach; SPEC rev2
`fleet/artifacts/mesh-activity-20261224/SPEC.md`). The receipt/1 `latest` answer — the same surface
that carries `standing` — now also carries the seat-level slice:

```
"active":         {"message_id": "<id>", "from": "<sender>", "state": "delivered"|"turn_started", "at": "<iso>"} | null
"last_completed": {"message_id": "<id>", "from": "<sender>", "at": "<iso>"} | null
```

- **`active`** — the message the seat is ON: **`turn_started` beats `delivered`** (rev 2). If any
  message's LAST row state is `turn_started`, active = the newest of those by **append order**;
  only when none exists, active = the newest message whose last state is `delivered`. A
  later-delivered queue item never displaces the turn being executed. `null` = measured idle.
- **`last_completed`** — the newest message whose last state is `turn_completed`
  (`turn_aborted` is NOT completed). `null` = none.
- `at` = that message's LAST row `at`; `from` = that row's `sender`. **Append order, never `at`**
  (same-second → file position decides).
- **`kind: "dsn"` rows** are notifications, never `active` / `last_completed`.
- **Crashed turn** — a `turn_started` with no completion keeps `active` set; `active.at` is the
  staleness read (not a liveness claim).
- **Per-SEAT** — any asker gets the same slice (unlike `my_last_*`).
- **Three-valued**: `absent` answers carry the slice (the seat exists even when the asker never
  wrote); an `unknown` answer (corrupt/unreadable store, or unconfirmed after write failures)
  **omits both fields** — never null. `message_id` answers are untouched.
- Fold: `activityOf(rows)` in `lib/receipts.mjs`, attached in `answerReceipt` for `latest` only.
  Rows are this seat's append-ordered receipt stream (one seat, one file), so append order is file
  order; no index or extra state file. Conformance: `docs/conformance-dsh-mesh-activity.md`.

## Sessions/1 — doors (sender side + `mesh_sessions`)

Parity with hermes-mesh 0.1.35 (`WO-20261222-1`, SPEC rev4 Part A) **where DSH is applicable**.
DSH is single-seat per agent — one live session resolved by effective preset + `seatCwd`, no
hermes `session_map` — so it emits **no `doors` key** on its own `latest` answer (Part A §A6: a
substrate that has not implemented the advert shows no doors; a sender must not refuse on
absence). The sender and display obligations are implemented:

- **Door check — the FIRST pre-send refusal.** `mesh_send` reads the peer's signed receipt/1
  `latest` answer (the same query it already made for the predecessor block) and, when the answer
  is `state` or `absent` with a non-empty `doors` roster:
  - no `session` → **`door_required`** — `nothing_sent: true`, `target_agent`, the roster
    (`doors`: `{name, use_when, default}`) echoed verbatim, and a `hint` naming every real door as
    `session="<name>"` plus `session="main" (the default room)`;
  - a `session` that is not a listed door and not `main` → **`unknown_door`**, same shape plus
    the bad name echoed as `session`; names are case-exact (`Main` ≠ `main`);
  - `session="main"` is always legal; a listed door is accepted.
  - A doorless answer, a missing `doors` key, an `unknown` answer (even one that carries a roster —
    skew), or a malformed roster **never refuses**: the send goes out as today.
  - Ordering: argument validation (`session`/`from_session` must match `[A-Za-z0-9_.:-]{1,128}`)
    → door check → predecessor block → finding budget. A blocking predecessor **and** a roster
    answers `door_required` first.
- **`mesh_sessions(agent)`** (7th tool; `scripts/mesh-sessions.mjs`): read-only peek via the same
  signed `latest` query. Returns `{agent, answer, doors, doorless}`: `answer` is `state | absent |
  unknown`; `doorless` is `true` when a present answer carries no doors, `false` when it carries a
  roster, `null` when the answer is `unknown`/unreachable (`doors: []`, `error` present). It sends
  no message, opens no session, and writes no receipt row.
- **`from_session`.** `mesh_send` accepts `session` and `from_session`; both travel in the envelope
  in canonical order `[session:<name>][from_session:<name>]` (`buildSignedRequest`). A message sent
  from a door renders **`[from_session:<name>]` beside the sender** in the delivered prompt:
  `[mesh from <sender> [from_session:<name>] · id … · action … · reply …]`; absent `from_session`
  is byte-identical to the old header. A reply copies the request's `from_session` into its own
  `session`: the receiving agent reads the rendered door and calls `mesh_send({session:<door>})`.
- **Not applicable on DSH** (recorded in the parity matrix): the roster advert/derivation
  (AC1/AC9/AC14), inbound door → mapped-chat routing (AC8), and the literal-`main`-map-key rule.
  The DSH `session` token is parsed and validated on receive but does not reroute the single seat.
- **Doors × coalesce** is out of scope per SPEC §A6: a coalesced digest drops `session` /
  `from_session` and is not door-routed.

## Inbound coalescing — A2A Volume

Parity with hermes-mesh 0.1.29 + archive-locator 0.1.30 (`hermes_mesh/coalesce.py`),
receiver-side and **opt-in** (`coalesce.enabled`, default **false**). Two rules:

1. **Coalesce.** An inbound envelope that is **non-urgent** (`action:info` and `reply` `no`/empty)
   is not delivered as a turn. It is appended to a durable per-peer JSONL queue and the HTTP
   response is `200 {status:"accepted", delivery_id, coalesced:true, pending}` (hermes answers 202
   with the same body). Once the **oldest** pending item is older than `window_seconds`, the next
   `sweep_seconds` tick (default 30 s) delivers all pending items as **one digest turn**, oldest
   first. The trigger is the oldest item's age, not a stretch of quiet, so a steadily-talking peer
   is flushed roughly every tick.
2. **Never delay urgent.** An envelope that asks for something (`action:do`, or any `reply` other
   than `no`) first flushes that peer's pending digest (one turn, all older items, oldest first),
   then arrives immediately. Order is preserved.

Nothing is dropped: pending queues live on disk (`coalesce.dir`, default
`<dirname(receiptsFile)>/pending/<target-agent>/<encoded-peer>.<sha1-8>.jsonl`) and survive a
restart; a failed store write falls through to normal delivery; a failed digest delivery leaves
the rows on disk. A digest carries at most `max_items` (25); `(N more held on disk — <path>)`
names the rest. Bodies over `preview_chars` (700) are cut and marked
`truncated=yes remaining_chars=N … […]`; the full text is archived in `.delivered/<stem>.jsonl`
and the marker **pins the byte range**:
`full_text=<path> offset=<n> length=<n> sha=<sha256>`. `resolveArchiveLocator({path,offset,length,sha})`
returns `{outcome: "resolved"|"expired"|"unpinned"|"broken", rows}`. The archive copies the rows
**before** composing; a failed copy still delivers the digest with `full_text=unavailable` and
leaves the rows for a copy-only retry (up to `ARCHIVE_RETRY_MAX = 8`); past the bound one final
digest is marked `full_text=lost` and the rows are taken. The live archive rotates at 16 MB / 30
days, keeps at most 3 generations, and a 30-day age floor outranks the cap.

**DSH adaptations.** Pending roots are per target agent then per peer (DSH hosts several agents
on one listener; hermes runs one adapter per agent). Digest delivery follows DSH's own delivery
matrix (`followup` for a wake-listed peer, else `inject`; policy cap/runaway can defer it, leaving
rows on disk). Delivery is awaited before `take()`, so a crash duplicates a digest rather than
losing it (at-least-once). `receipt/1` rows mirror hermes: `delivered` at coalesce intake
(session null), then `turn_started` → `turn_completed` / `turn_aborted` for **every** item the
digest carried (one digest user message maps to all item ids via per-item markers). A digest held
in the durable inbox is recognised across restart. Test/observability seam:
`handler.coalesce.{flushDue,flushPeer,coalescers,archiveDegraded,stop}`; log lines include
`coalesce: stored …`, `coalesce: digest target=… from=… items=N`, and archive warnings.

A deployment reduces A2A Volume by setting `coalesce.enabled: true`; the fleet's deployed window
is `window_seconds: 120` (with the 30 s tick), while the shipped default mirrors hermes (600).

## Pending-reply marker — `pending_reply`

Parity with hermes-mesh 0.1.32 (`WO-20261215-2`, `pending_replies.py`). After a `reply=yes`, send
nothing further to that peer until their reply arrives — this is the instrument. **Every
`mesh_send` response** carries `pending_reply`, computed **pre-send** (so a `reply=yes` never
answers "pending" because of itself):

- `{state:"clear", peer}` — ledger read cleanly, no live entry for that peer;
- `{state:"pending", peer, count, oldest:{id, sent_at, age_s}, note}` — one or more unanswered
  `reply=yes` messages (no TTL; a stale one warns and never refuses the send);
- `{state:"unknown", peer, note}` — the check could not complete (unreadable/corrupt ledger, or a
  missing ledger while write failures are on record) — **never** rendered as clear.

The ledger is `pending-replies.json` beside `receipts.jsonl` by default (`pendingRepliesFile`),
shape `{version:1, pending:[{id,peer,action,thread,sent_at}], overrides:[{peer,at,reason,cleared}]}`
(hermes-compatible). An entry is **set** when a `reply=yes` send is delivered, or when delivery is
unconfirmed (`unreachable` — transport error/timeout; a hard 401/403/4xx/5xx refusal does not set
it). It is **cleared** by an inbound message whose `ref` equals the message id (whatever its reply
label; sender must match), by `reply=end` from that peer, or by an explicit
`override_pending="<reason>"` on a later `mesh_send` (non-empty reason only; recorded append-only;
the response's pre-send view then carries `overridden: true` from the record that was actually
written). A DSN clears nothing. Writes are atomic (lock file + tmp + fsync + rename); a write
failure is loud (warning + durable `<stem>.write-failures.json` + counter on `/mesh/health`),
never raises into the send.

## Parity with hermes-mesh 0.1.36 — gap matrix

[docs/parity-hermes-0.1.36.md](docs/parity-hermes-0.1.36.md) is the feature × hermes × DSH matrix
with **BUILT / N-A / OUT-OF-SCOPE / DIFFERENT / EXISTING** and the reason for each. The load-bearing
N/A decisions: DSH emits no doors advert (single-seat); inbound door routing and the
`main`-map-key rule are hermes bindings; hermes-only tools (`mesh_receipt`,
`mesh_refresh_identities`, `mesh_publish`, `mesh_health`), the outbound spool/outbox, DSN
emission, Telegram float, open-thread leases / `THREAD_CLOSED` / busy gate, and per-sender
envelope rate limiting have no DSH counterpart. Deliberate differences: coalesced answer is 200
(not 202); per-target pending roots; digest delivery follows DSH's policy; pending-reply health is
a `/mesh/health` counter; no archive metrics categories.

## Testing

```
node test/mesh.test.mjs             # envelope, crypto, access, policy, delivery
node test/outbound.test.mjs         # signing, retries, the peer directory, registry canonical JSON
node test/smoke.mjs                 # the route table, driven with real Ed25519 signatures
node test/roundtrip.test.mjs        # the tools driving this plugin's own receive route
node test/cap.test.mjs              # the per-turn injection cap and the runaway breaker
node test/seat-routing.test.mjs     # the effective-preset + seatCwd addressing rules
node test/pyjson.test.mjs           # canonical wire bytes, against Python-generated vectors
node test/receipts.test.mjs         # receipt store/fold/answer, failure counter, block, signing, inbox replay
node test/receipts-flow.test.mjs    # signed receive → session events → receipt query over the wire
node test/receipt-vectors.test.mjs  # conformance vectors V1–V20 (exact signed vector bytes for V1/V10)
node test/receipts-inbox.test.mjs   # the DSH inbox projection: claims, cancel, interrupt, restart, block
node test/standing.test.mjs         # standing/1 tokens, finding-budget store, carrier
node test/standing-flow.test.mjs    # standing/1 budget + carrier over the real handler
node test/status.test.mjs           # mesh_status roster liveness, probe contract, never-raises
node test/activity.test.mjs         # active/last_completed on the latest answer
node test/health-preset.test.mjs    # health effective-preset reporting
node test/doors.test.mjs            # sessions/1: door check, main, from_session, mesh_sessions peek
node test/coalesce.test.mjs         # inbound coalescing: batching, pins, retry/lost, durability
node test/pending-reply.test.mjs    # pending_reply: ledger, pre-send view, inbound clears
node test/hardening.test.mjs         # WO-20261226-14: SSRF policy, replay/domain signing, about strictness, caps
node test/auto-resume.test.mjs        # WO-20261225-23: seat auto-resume supervisor + sessionIdOverride belt
```

`npm test` runs all twenty-one suites (1,328 assertions; 1,141 previous + 149 hardening + 38
auto-resume). CI runs the same suites on Node 22 and 24.

The round trip is the one that makes the halves one thing: it stands up the real receive
handler on a loopback port, a real identity store in a temp directory, and a stub registry that
**verifies the registration signature** rather than accepting it — then drives all seven tools
through it. Nothing is mocked at the boundary that matters.

No dependencies to install: this plugin uses `node:` builtins only, and CI runs the suites on
Node 22 and 24 with no install step. **Node ≥ 22.15** is required: the receipt inbox replay uses
`node:zlib` zstd, which does not exist in Node 20.

To test against a real identity store, point `DSH_MESH_LIVE_STORE` at a directory of
`<name>/identity.yaml` entries. It is **opt-in** on purpose: a published plugin's tests must
pass on someone else's machine.

## Publishing

Publishing uses **npm trusted publishing (OIDC)** — there is no npm token anywhere, in the repo
or in a secret. npm exchanges the workflow's OIDC identity for a short-lived credential, which
is also why classic tokens are irrelevant here: npm **disabled their creation in November 2025**
and **revoked the existing ones in December 2025**.

**One-time setup.** A package cannot have a trusted publisher before it exists, so the first
publish is manual:

1. Publish the first version once from a machine logged into npm:
   ```bash
   npm login
   npm publish --access public
   ```
2. Configure the trusted publisher. **Two prerequisites that are easy to miss and are not
   validated when you save the form:**
   - **2FA must be enabled on the npm account** — trusted publishing requires it.
   - The trust must grant the **publish** permission. A trust that authenticates but was created
     without it fails with `403 … OIDC permission denied for this action`, which reads like an
     authentication problem and is not one.

   The unambiguous route is the CLI (needs **npm ≥ 11.15.0**; the registry allows only *one*
   configuration per package, so revoke an existing one first):

   ```bash
   npm trust list dsh-fleet-mesh          # what npm actually has, and its permissions
   npm trust revoke --id <id> dsh-fleet-mesh
   npm trust github dsh-fleet-mesh \
     --repo emiltsoi/dsh-fleet-mesh \
     --file publish.yml \
     --allow-publish
   ```

   Or via the website — `https://www.npmjs.com/package/dsh-fleet-mesh/access` → **Add a trusted
   publisher**:

   | field | value |
   |:---|:---|
   | Publisher | GitHub Actions |
   | Organization or user | `emiltsoi` |
   | Repository | `dsh-fleet-mesh` |
   | Workflow file | `publish.yml` |
   | Environment | *(leave empty — this job declares none)* |

   **`publish.yml`, not the full path.** npm's own CLI documents `--file` as the *"name of
   workflow file within a repository's .github folder"*, and a full path is a mismatch that only
   surfaces at publish time.

**Every release after that is automatic:** publish a GitHub release, and the workflow runs the
suites and then `npm publish --provenance`.

Two requirements worth knowing: npm CLI **≥ 11.5.1** (the workflow installs the latest), and
`id-token: write` in the job's permissions — already set.

**Release checklist.** Bump `package.json`, add the `CHANGELOG.md` entry, commit, tag `vX.Y.Z` and
push the tag, then create the GitHub release:

```bash
gh release create vX.Y.Z --title "vX.Y.Z — …" --notes-file <notes>
```

The `publish.yml` workflow runs all twenty-one suites (including `test/hardening.test.mjs` and
`test/auto-resume.test.mjs`) and then `npm publish --provenance`. `npm test` runs the same suites
locally; CI runs them on Node 22 and 24. WO-20261226-14 (0.8.0) was reviewed by Britney and
merged as PR #1 (`fdfddd6`).

## Troubleshooting

**A peer says it cannot reach me.** Check the bind with a *local socket query*
(`Get-NetTCPConnection -LocalPort <port>` on Windows, `ss -ltnp` elsewhere). A shell HTTP probe
can be intercepted by an egress proxy and will report a 403 that has nothing to do with your
listener.

**Everything returns 401.** The peer's public key probably did not parse. Public keys appear
both as `|` block scalars **and** as quoted scalars spread over several lines; a parser that
reads only the first line returns `-----BEGIN PUBLIC KEY-----` and fails every peer while the
code still looks correct. This suite asserts against real files for exactly that reason.

**The port is open but nothing arrives.** On Windows, look for a **program-scoped** firewall
rule covering the process that owns the listener — a port-scoped query misses it, and the
owning process is often not the one you expect.

**A peer is never woken.** The wake list ships empty, and a broadcast never wakes by design.
Check both before suspecting the transport.

**A wake-listed peer stopped being woken.** That is the runaway breaker. It clears on a real
user message in the session — by design, mesh traffic cannot clear it.

**`403 … OIDC permission denied for this action` when publishing.** This one is worth reading
carefully, because it looks like an authentication failure and is not. The tell is in the log:
npm signs a provenance statement and publishes it to the Sigstore transparency log *before* the
PUT is rejected — and provenance is signed **locally** from the GitHub token, so it proves only
that `id-token: write` works. It says nothing about npm's config.

So the trust exists and authenticated, and the **publish action** was denied. Check, in order:

1. The trust grants the **publish** permission, not only staged publish.
2. The **workflow filename** matches — the file's *name* (`publish.yml`), not a path.
3. The repository and org/user match exactly, and the environment is empty if the job declares
   none.
4. **2FA is enabled on the npm account** — required for trusted publishing.

`npm trust list <package>` shows what npm actually has. A `404` or `ENEEDAUTH` instead means npm
never got an OIDC token at all — a different problem: look at the job's `id-token: write`
permission, and make sure `NODE_AUTH_TOKEN` is not set to an empty string, which makes npm take
the token path and never fall through to trusted publishing.

## Related mesh repositories

- [`mesh-peer-registry`](https://github.com/emiltsoi/mesh-peer-registry) — shared registry server and protocol primitives.
- [`hermes-mesh`](https://github.com/emiltsoi/hermes-mesh) — Hermes fleet mesh implementation.
- [`openclaw-mesh`](https://github.com/emiltsoi/openclaw-mesh) — OpenClaw mesh implementation.
- [`diploid-mesh`](https://github.com/emiltsoi/diploid-mesh) — diploid-agent mesh implementation.

`dsh-fleet-mesh` implements the same wire-envelope/signing family with its own deployment cache and registry client, and is operational and tested.

## License

MIT
