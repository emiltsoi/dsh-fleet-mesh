# standing/1 conformance — `dsh-mesh` (`dsh-fleet-mesh` 0.4.0)

**Work order:** `WO-20261221-6` · **Substrate:** `dsh-mesh` — DeepSeek Harness, `dsh-fleet-mesh`
plugin, seat `lily` · **Version:** `dsh-fleet-mesh` **0.4.0** (tag `v0.4.0`) · **Spec:**
`fleet/artifacts/waves/2026-12-19-mesh-standing/SPEC.md` **rev3, PART A only** (+ its `VECTORS.md`).
**Part B was not read** (hermes-mesh's binding). **Run at:** 2026-12-24 05:15 HKT ·
**one writer:** lily.

Every value below is **observed** on this substrate, not transcribed from the spec. The parse
vectors drive the real `parseEnvelope`; the flow vectors drive the real `mesh_send` tool over real
loopback sockets into the real `createMeshHandler` receive route. The conformance printer is
`STANDING_CONFORMANCE_PRINT=1 node test/standing-flow.test.mjs`; its `OBSERVED` lines are quoted
below. Decisions where Part A left a choice to the substrate are in
`docs/PROTOCOL-QUESTIONS-dsh-standing.md`.

## How it was run

```
node test/standing.test.mjs        65 checks  V1–V5 parsing vectors; budget store/refusal/carrier
node test/standing-flow.test.mjs   50 checks  B1–B8 + H1–H2b over the real mesh_send tool → real handlers
all 13 suites                     640 checks, 0 failed   (Node 22.15+)
STANDING_CONFORMANCE_PRINT=1 node test/standing-flow.test.mjs   prints the OBSERVED lines quoted here
```

Setup, as in the vectors: `PATH = fleet/shared/scripts/x.py`; `SHA =
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`; `ABOUT = PATH@SHA`; `CID =
C-0123456789abcdef`. Two seats modelled — **linda** (sender) and **cleopatra** (receiver)
— each with its own budget ledger. Cleopatra's handler records inbound findings in the same
`(pair, path)` count her own tools read, so the unordered half (B4) is exercised for real.
`hotaru` shares cleopatra's listener but is a different pair (B3). `vera` is a peer whose receipt
endpoint advertises `standing/1` but whose `/mesh/receive` always answers 500 (B8).
`carrierpeer` is a stub peer with three selectable `/mesh/receipt` answers for H2/H2b.
The fixture sets `maxInjectedPerTurn: 1000` because the test harness has no turn events to reset
the per-turn injection cap (0.3.4's cap is 3).

## V1–V5 — parsing vectors (VECTORS.md, verbatim)

Each vector is appended to the valid header
`[mesh][v:1][from:linda][to:cleopatra][id:m-1][action:do][reply:no][ref:r-0]` + ` hello body`.

| vector | input token(s) | observed |
|---|---|---|
| **V1** | `[about:fleet/shared/scripts/x.py@e3b0c442…2b855]` | `about === "fleet/shared/scripts/x.py@e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"`; `aboutParts` → `{path:"fleet/shared/scripts/x.py", sha:"e3b0…2b855"}` |
| **V1b** | `[about:fleet/shared/scripts/x.py]` (no `@`) | `parseEnvelope → null` (→ HTTP 400) |
| **V1c** | `[about:fleet/shared/scripts/x.py@deadbeef]` (short sha) | `parseEnvelope → null` |
| **V1d** | `[about:e3b0c442…2b855]` (sha only, no path) | `parseEnvelope → null` |
| **V1e** | `[about:/etc/passwd@e3b0c442…2b855]` (absolute path) | `parseEnvelope → null` |
| **V1f** | `[about:fleet/shared/scripts/x.py@E3B0C442…2B855]` (uppercase hex) | `parseEnvelope → null` |
| **V2** | `[claim:C-0123456789abcdef]` | `claim === "C-0123456789abcdef"` |
| **V2b** | `[claim:C-xyz]` | `parseEnvelope → null` |
| **V3** | `[finding:1]` | `finding === "1"` |
| **V3b** | `[finding:0]` · `[finding:yes]` · `[finding:]` | each → `parseEnvelope → null` |
| **V4** | `[unknown:x]` | `parseEnvelope → null`; also `null` for an unknown token between known ones, `[claim:…][about:…]` (wrong order), a duplicate `[about:…][about:…]`, and `[about:…][ref:r-2]` (token before ref) |
| **V5** | nothing added | parses; `about/claim/finding/thread` are all `null`; `body === "hello body"` |

Combined: `[…][ref:r-0][about:ABOUT][claim:CID][finding:1] hello body` round-trips all three;
`buildEnvelope` emits them in exactly that canonical order after `ref`, and build→parse returns
`[ABOUT, CID, "1"]`. `thread` is accepted anywhere after `id` (e.g. after `from_session`, or after
`about`), split at the last `@` for `about` paths that contain `@`, and a scheme-shaped path
(`https://…`) is rejected.

## B1–B8 — the `(pair, path)` finding budget, sender-side, linda → cleopatra

Ledger key for the vector pair: canonical `pair` = `"cleopatra|linda"` (names sorted, joined `|`).

| vector | drive | observed (exact) |
|---|---|---|
| **B1** | send #1 `{about:ABOUT, finding:true}` | `state:"delivered"`; linda count `(cleopatra|linda, x.py) = 1`; cleopatra's inbound ledger count = 1 |
| | send #2 same | `state:"delivered"`; count = 2 |
| | send #3 same | refused **before delivery** with the named error:<br>`{"error":"finding_budget_exhausted","target_agent":"cleopatra","path":"fleet/shared/scripts/x.py","key":"pair-path","count":2,"limit":2,"nothing_sent":true,"hint":"file a WO row about this path at the ledger door (:8892), then resend with finding_budget_reset=<WO id>"}`<br>cleopatra received exactly **2** prompts; count stays **2**; cleopatra seat ledger `(cleopatra|linda, x.py) = 2` (inbound) |
| **B2** | finding on `y.py` (`fleet/shared/scripts/y.py@SHA`) | `state:"delivered"`; count `(cleopatra|linda, y.py) = 1`; x.py count unchanged = 2 |
| **B3** | finding to `hotaru` on PATH | `state:"delivered"`; count `(hotaru|linda, x.py) = 1`; `(cleopatra|linda, x.py)` unchanged = 2; hotaru received 1 |
| **B4** | cleopatra's tools → linda, `{about:ABOUT, finding:true}` | cleopatra seat ledger `(cleopatra|linda, x.py) = 2` (the inbound records of B1); refused **at her seat**: `status:"finding_budget_exhausted"`, `error:"finding_budget_exhausted"`, `target_agent:"linda"`, `path:"fleet/shared/scripts/x.py"`, `key:"pair-path"`, `count:2`, `limit:2`, `nothing_sent:true`; linda received 0 |
| **B5** | finding with **no about** ×2 | both `state:"delivered"`; pair-key `(cleopatra|linda, null)` count = 1, then 2 |
| | the third | refused `{"error":"finding_budget_exhausted","target_agent":"cleopatra","path":null,"key":"pair","count":2,"limit":2,"nothing_sent":true,"hint":"…"}`; pair-key count stays 2 |
| **B6** | `{about:ABOUT, finding:true, finding_budget_reset:"WO-20261219-1"}` after B1's refusal | `state:"delivered"`; reset record observed:<br>`{"type":"reset","pair":"cleopatra|linda","path":"fleet/shared/scripts/x.py","at":"2026-12-23T21:15:41.555Z","wo_id":"WO-20261219-1"}`<br>count after the reset send = 1; the **next** finding is accepted (`delivered`) → count = 2 |
| **B7** | after 2 findings: message with no `finding` (`action:info, reply:no`) | `state:"delivered"`; count unchanged = 2 |
| | same with `reply:yes` | `state:"delivered"`; count unchanged = 2; pair-key count still 2 |
| **B8** | finding to `vera` (receipt advertises standing; `/mesh/receive` → HTTP 500) | `{"state":"error","status":"boom","detail":"peer answered 500"}`; `/mesh/receive` attempted 3×; count `(linda|vera, z.py)` = **0** before and after |

A non-finding message is never gated and never counted; a finding whose send fails at the
transport is never counted; the refusal sends nothing (`nothing_sent:true`, "nothing delivered").

## H1–H2b — health advert + the §A6 carrier

| vector | drive | observed (exact) |
|---|---|---|
| **H1** | `GET /mesh/health` on both seats | top-level `"standing":"standing/1"` on cleopatra's and linda's handlers (alongside `status:"healthy"`, `tools`, `agents`, `receipts`, …) |
| **H2** | stub peer's `latest` answer = `{protocol:"receipt/1", target_agent:"carrierpeer", answer:"absent", standing:"standing/1"}`; send `{about:ABOUT, claim:CID, finding:true}` | envelope header carried all three, in order:<br>`[mesh][v:1][from:linda][to:carrierpeer][id:…][action:info][reply:no][about:fleet/shared/scripts/x.py@e3b0…2b855][claim:C-0123456789abcdef][finding:1] …`<br>parse → `[ABOUT, CID, "1"]`; the finding was counted (accepted) → 1 |
| **H2b** | same send, `latest` answer **without** `standing` | delivered; envelope header is `[mesh][v:1][from:linda][to:carrierpeer][id:…][action:info][reply:no] …` — `about/claim/finding` all `null`; **not** counted (count still 1) |
| **H2b** | same send, `latest` answer `{answer:"unknown", standing:"standing/1"}` | delivered; `about/claim/finding` all `null`; not counted (count still 1) |

`classifyReceiptAnswer` keeps the `standing` field on the 200 body (`hasStandingAnswer` true for
`answer:"state"`/`"absent"` + `standing:"standing/1"`; false for a body without it, for
`standing:"unknown"`, and for `answer:"unknown"`). The carrier is the **same** `latest` answer the
receipt/1 pre-send check already fetches — no extra request.

## Acceptance-criteria map (SPEC rev3 Part A, AC1–AC10)

| AC | evidence |
|---|---|
| AC1 the three tokens parse/round-trip; malformed/unknown reject | V1–V5; `standing.test.mjs` |
| AC2 third finding refused, sender-side, nothing sent, count stays 2 | B1; `standing-flow.test.mjs` |
| AC3 different path / different pair stay fresh | B2, B3 |
| AC4 unordered pair: inbound counts for the same key; peer's direction refused at her seat | B1 (cleopatra inbound count 2), B4 |
| AC5 no-about → `path:null`, `key:"pair"` | B5 |
| AC6 reset records `{pair,path,at,wo_id}`, zeroes key, send proceeds; next accepted | B6 |
| AC7 mutation: removing the outbound count write turns B1/B2 red; removing the inbound record turns B1/B4 red | mutation run (see below) |
| AC8 `mesh_health` reports `standing:"standing/1"` | H1 |
| AC9 non-finding never blocks/counts; failed send never counts | B7, B8 |
| AC10 carrier: tokens only on a `latest` answer that advertises standing/1 | H2, H2b |

### AC7 mutation evidence (run on a throwaway copy of the tree)

- removed the outbound `budget.recordFinding(...)` call in `tools.mjs` → `standing-flow.test.mjs`
  fails: `B1 count after #1 → expected 1 actual 0` (and the following count/B6 checks) ⇒ **red**.
- removed the inbound `findingBudget.recordFinding(...)` block in `index.js` → fails:
  `B1 cleopatra seat recorded 2 inbound findings … expected 2 actual 0`,
  `B4 cleopatra seat budget … = 2 (inbound from B1) expected 2 actual 0`, and B4's refusal ⇒ **red**.

## What is NOT claimed

- **No receive-side budget gate.** The receive route does not refuse an inbound `finding=1` because
  of a count (SPEC makes the refusal the sender's own tool's; AC6 = the peer's *seat* refuses from
  her ledger). See PROTOCOL-QUESTIONS #6.
- **No claim-ledger check / reader** — the transport never fetches `about`'s file and never
  validates that a `claim` exists (SPEC §A2/§A3, DESIGN §6).
- **No thread semantics.** DSH accepts `[thread:…]` and records it; it does not use it for
  steering, receipts or terminators (`ref` is the anchor). DSH never emits `thread`.
- **No cross-seat sync of ledgers** — each seat counts its own outbound accepted findings plus
  its own accepted inbound findings; two seats' files are separate by design.
- **Only DSH's two senders** (`mesh_send`, `~/.dsh/mesh/mesh-send.mjs`) enforce the gate. A
  hand-rolled POST bypasses the budget — it is a nudge, not a wall (SPEC §A7.4).
- **Windows-only run here** — CI is Ubuntu Node 22/24; the suites are pure Node builtins.
