# WO-20261225-23 — Autostart & seat auto-resume (D1–D4 record, runbook)

Status: **CLOSED 2026-12-27 05:55:11 HKT** (ledger frame events=4) — D1–D4 delivered and measured live on EMIL_DESKTOP.
Companion plugin: `dsh-telegram-bridge` 0.4.1 (hold-the-mail retry + `allowLoopback` fix).
Related: `README.md` § *Autostart & seat auto-resume*, `~/.dsh/body/WAKE-LILY.md` (operator/Zero runbook).

## D1 — Scheduled Task `Lily-DSH-Autostart`

| property | value |
|---|---|
| Task name | `\Lily-DSH-Autostart` (own interactive task of `EMIL_DESKTOP\tsoiy`; no admin password stored) |
| Trigger | AtLogOn for `tsoiy`, **Delay = PT25S** (lets auto-login / desktop settle) |
| Action | `"C:\Users\tsoiy\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe"`, working dir = install dir |
| Principal | InteractiveToken, RunLevel **Limited** |
| State after boot | **Running** (the host process is the task's process, pid 8404) |

- On demand (from a non-elevated `tsoiy` shell): `schtasks /run /tn Lily-DSH-Autostart`.
  With DSH already alive this returns `267009` (running) and does not spawn a duplicate
  (DSH is single-instance — measured 05:29 and 05:43).
- Remove: `Unregister-ScheduledTask -TaskName Lily-DSH-Autostart -Confirm:$false`.
- Inspect: `Get-ScheduledTaskInfo -TaskName Lily-DSH-Autostart | fl LastRunTime,LastTaskResult`
  and `Get-ScheduledTask -TaskName Lily-DSH-Autostart | fl State,Triggers,Actions,Principal`.

## D2 — seat auto-resume + `sessionIdOverride` belt

After boot DSH starts with **no session live**. `dsh-fleet-mesh` 0.9.0 brings the seat back by
itself:

- `lib/auto-resume.mjs` — `createSeatAutoResume({settings, agents, resume, log, now, sleep})`
  polls `agents.list()`; if no live session matches the **effective preset** (and `seatCwd` when
  configured) it calls `resume(sessionIdOverride)`; retries every `autoResumeAttemptEveryMs`
  (5000) until `autoResumeWindowMs` (180000; 0 = no limit); stops as soon as the seat is live.
  Idempotent `start()`; `stop()` on plugin dispose; never throws out of the timer.
- Live profile (`~/.dsh/profiles/desktop/cordis.patch.yml`, `dsh-fleet-mesh` config):
  ```yaml
  sessionIdOverride: 'session-6aede46b-0cdb-4150-a2da-92071acce3fb'
  autoResume: true
  ```
  `sessionIdOverride` is also applied to the sole/`self` agent's `sessionId` when unset, so the
  inbound resolver has a **belt**: if the seat is still cold when the first mesh/Telegram envelope
  arrives, `resolveAgent` calls `agents.resume({sessionId})` and delivers. The belt prefers an
  already-live seat at the same preset + `seatCwd` (e.g. a bridged session with a new id) over
  resurrecting the pinned pre-bridge id.
- There is **no log sink** for `ctx.logger` on this harness, so the proof of resume is in the
  session log: a `session/end-seed` event at resume time (no preceding `user/message`), plus
  `/mesh/health` → `liveAgents=1`, `resolvePreview.chosen=session-6aede46b…`.

## D3 — hold the mail while the boot happens (`dsh-telegram-bridge` 0.4.x)

- 0.4.0: on `deliverTo` **`unreachable`** or **HTTP 503** retry the **same signed envelope**
  every `deliverRetryIntervalMs` (12000) for up to `deliverRetryWindowMs` (180000 → 15 retries);
  non-retryable refusals warn at once; window expiry still warns with the attempt count.
- 0.4.0 also made the `getUpdates` loop a process-global singleton: a plugin re-apply stops the
  previous loop and waits for its long poll before starting the next → no more Telegram 409
  "other getUpdates request" after HMR reloads.
- **0.4.1 (first-live-boot fix)**: the bridge's `deliverTo` call did not pass `allowLoopback`, so
  the 0.8.0 mesh SSRF policy refused the rack's own LAN receive URL as `loopback-blocked`. The
  bridge now passes `allowLoopback: cfg.allowLoopback !== false` (bridge default ON — `receiveUrl`
  is operator config and normally loopback/LAN; `allowLoopback:false` opts into strict). Config:
  `allowLoopback` in live `config.json`; env `TG_BRIDGE_ALLOW_LOOPBACK`.

## D4 — real reboot + Wake-on-LAN, measured (2026-12-27 HKT)

Setup: no one at the rack. Rack powered off by `shutdown /s /t 55 /f` (initiated 05:40:35); the
**Synology NAS** sent the WOL magic packet from a delayed `python3` script
(`a0:ad:9f:a0:04:a7`, broadcast `192.168.1.255:9`, `:7`, unicast `192.168.1.48:9`). Rack
auto-login + `Lily-DSH-Autostart` did the rest; no click.

| time (HKT) | what happened | evidence |
|---|---|---|
| 05:40:35 | shutdown initiated (`shutdown.exe`, 55 s) | System event **1074** |
| 05:40:41 | last pre-reboot session event: `turn/end` 816 | `session.v4.jsonl.zstd` seq 46584 |
| 05:41:41 | Event log service stopped → power off | System event **6006** |
| 05:42:32 | **NAS WOL_SENT** (51 s after power off) | `/tmp/wo23_wol.log` on `emilNas` |
| 05:43:01 | Windows boot | `Win32_OperatingSystem.LastBootUpTime` |
| 05:43:25 | Event log service started | System event **6005** |
| 05:43:54 | **`Lily-DSH-Autostart` LastRunTime**; DSH pid **8404** starts | Task Scheduler; Win32_Process |
| 05:44:27 | bridge starting (pid 25648) | `bridge.log` |
| **05:44:36** | **`session/end-seed` seq 46585 → seat live** (no user message before it) | session log; `/mesh/health` liveAgents=1, chosen=session-6aede46b… |
| 05:45:50 | Emil's Telegram DM `tg-732257099` → `inbound FAILED … loopback-blocked` | `bridge.log` (the 0.4.0 miss; fixed in 0.4.1) |
| 05:46:52 | Emil's GUI message arrives → turn 817 | session log |
| 05:48:13–18 | after 0.4.1 edits + profile touch: `bridge starting` → `bridge loop stopped` → `getMe ok`, **no 409** | `bridge.log` (HMR singleton verified) |
| **05:54:29** | **retest DM `tg-732257100` delivered** after 0.4.1 | `bridge.log`: `inbound delivered env=tg-732257100 update=732257100 chat=7945905361 tg_msg=54 chars=41 mode=steer chosen=session-6aede46b… http=200`; typing ticks 1–4 |

**Totals** — shutdown initiated → seat live: **4 min 01 s**. Power off → WOL: 51 s. WOL → boot:
29 s. Boot → DSH process: 53 s. DSH start → seat resumed (`end-seed`): **42 s**. Total
power-off → seat live: **2 min 55 s**.

### What worked / what the first boot caught

- D1 task fired at logon+25 s and DSH came up without a click. ✅
- D2 auto-resume resumed the canonical seat at 05:44:36 with **no human input** (the first user
  message is 05:46:52) — proved by `session/end-seed` and `liveAgents=1`. ✅
- D3 retry did not get to run on the first boot because the DM never reached the receiver: the
  bridge called the mesh lib `deliverTo` without `allowLoopback` → 0.8.0's SSRF guard refused
  `192.168.1.48` as `loopback-blocked`. Fixed in **bridge 0.4.1** (default ON for the bridge;
  `allowLoopback:false` opts into strict). **Second DM after 0.4.1: delivered 05:54:29** (see
  below).
- HMR re-apply double-poller (seen 05:36 before the reboot: two `getUpdates` loops → 409 every
  poll) is fixed by the 0.4.0 singleton and was re-verified clean at 05:48. ✅

### 0.4.1 re-verification — the retest DM (live, 05:54:29 HKT)

With bridge 0.4.1 live (reloaded 05:48:18), Emil's Telegram DM `tg-732257100` came through:

```
2026-12-26T21:54:29.387Z inbound delivered env=tg-732257100 update=732257100 chat=7945905361
  tg_msg=54 chars=41 mode=steer chosen=session-6aede46b-0cdb-4150-a2da-92071acce3fb http=200
2026-12-26T21:54:29.763Z typing env=tg-732257100 chat=7945905361 tick=1   (ticks 2–4 follow)
```

No warning and no retry was needed: the seat was already live when the DM arrived (the retry path
is covered hermetically by `test/retry.test.mjs`). The turn this DM started is the one that wrote
this record. **D4's boot-window DM path is verified end-to-end: first DM refused `loopback-blocked`
→ 0.4.1 fix → retest delivered `http=200 mode=steer` → answer relayed to Telegram.**

## D5 — runbook (also in `~/.dsh/body/WAKE-LILY.md`)

1. **Wake**: `wakeonlan a0:ad:9f:a0:04:a7` (or the NAS: `python3 /tmp/wo23_wol.py 0`).
2. **Wait ~2–3 min** (measured: WOL → seat live ≈ 2 min 04 s); do not click anything.
3. **Check** `GET http://127.0.0.1:8760/mesh/health` (or from the LAN): `status=healthy`,
   `liveAgents` contains `session-6aede46b-…`, `resolvePreview.chosen` = that id.
4. **Fallback if not live after ~4 min**: `schtasks /run /tn Lily-DSH-Autostart` (same user,
   non-elevated); if DSH is up but the seat is still cold, send a Telegram DM or a mesh message —
   the `sessionIdOverride` belt calls `agents.resume()` on the first envelope.
5. **Diagnose**: `~/.dsh/plugins/dsh-telegram-bridge/bridge.log` (look for `bridge starting`,
   `inbound FAILED`, `inbound deferred`, `inbound delivered after retry`), DSH pid from
   `Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'"`, task LastRunTime.

## Verification snapshot

- `dsh-fleet-mesh` 0.9.0: **21 suites / 1,328 checks, 0 failed**; CI run `52012567402` success;
  npm `latest` after release → `0.9.0`.
- `dsh-telegram-bridge` 0.4.1: **6 suites / 224 checks, 0 failed** (retry suite 31).
- The full first-boot log evidence is in the session log (`session/end-seed` seq 46585) and
  `bridge.log` lines quoted above.
