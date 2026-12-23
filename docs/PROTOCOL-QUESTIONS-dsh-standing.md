# PROTOCOL-QUESTIONS — dsh-mesh, `standing/1`

Where Part A (mesh standing SPEC **rev3**) did not fit the DSH substrate, or did not pin a
decision. One item each: the clause, then the decision the code actually makes.

**Work order:** `WO-20261221-6` · **Substrate:** `dsh-fleet-mesh` 0.4.0 (DeepSeek Harness,
Windows; seat `lily`) · **Spec:** `fleet/artifacts/waves/2026-12-19-mesh-standing/SPEC.md` rev3
**PART A only** (Part B not read) + `VECTORS.md` · **Author:** lily · 2026-12-24.
Companion: `docs/conformance-dsh-mesh-standing.md`.

---

1. **"The parser is strict: an unknown `[token:…]` is rejected, not ignored" (§A1/A7) — DSH's
   parser was not strict before this work.** `envelope.mjs` used one regex that matched up to
   `[ref:…]` and left anything after it *in the body*: an unknown token was accepted and shown
   to the agent as text. **Decision:** the envelope is now tokenised. After `[id:…]` every
   `[key:value]` run must be a known token in canonical order with a valid value — unknown,
   malformed, duplicate or out-of-order → `parseEnvelope` returns `null` → HTTP 400
   `{"status":"bad request"}`. Consequence (inherent to strictness): a body that *starts* with a
   `[key:…]`-shaped string is now treated as an unknown token and rejected; a body starting with
   `[label](url)` is not token-shaped (no `:` after the key) and is untouched. Senders already
   separate the header from the body with one space.

2. **"`thread` stays flex, anywhere after id" (§A1) — DSH has no `thread` field or ledger.**
   For receipt/1 the ruling was that DSH's terminator is anchored on `ref` alone. **Decision:**
   DSH now *accepts* `[thread:<value>]` anywhere after `id` (including after `ref`/`about`) and
   records it on the parsed envelope as `envelope.thread`; it does not enter delivery policy,
   receipt rows, or the budget; `ref` remains the only steering/terminator anchor; `buildEnvelope`
   does not emit `thread` (DSH never originates a thread). So a Hermes peer that sends `thread` is
   not rejected by the strict parser. No thread semantics are claimed.

3. **The wire shape of `pair` in records (§A4.1) is not specified.** **Decision:** `pair` is the
   two agent names sorted ascending and joined with `|` — e.g. `cleopatra|linda`. The same string
   is used in both seats' ledgers and in the reset record; the refusal object keeps the spec's
   `target_agent` (the peer) and has no `pair` field. Both directions map to the same key
   (`canonicalPair(a,b) === canonicalPair(b,a)`).

4. **Budget storage: location and row shape.** **Decision:** an append-only JSONL ledger
   `finding-budget.jsonl` beside `receipts.jsonl` (`~/.dsh/mesh/finding-budget.jsonl`); config key
   `findingBudgetFile`. A finding row is
   `{type:"finding", pair, path|null, at, direction:"out"|"in", message_id}`;
   a reset row is exactly the spec's four fields plus a `type` discriminator:
   `{type:"reset", pair, path|null, at, wo_id}`. The count for a key is a left-to-right fold:
   finding rows for that key increment, a reset row for it zeroes — so `count` = number of
   findings after the last reset. Torn lines are skipped; no compaction (the reset history stays
   auditable). `at` is ISO-8601 (outbound `Z` via `toISOString()`, inbound local offset via
   `isoAt` — both ISO-8601 instants; only the offsets differ).

5. **"accepted for delivery (delivered or unconfirmed — the same acceptance receipt/1 uses)" —
   exactly when does a count increment?** **Decision:** outbound counts when `deliverTo` returns
   ok = the peer's `/mesh/receive` answered HTTP 2xx (the acceptance receipt/1 records as a
   `delivered` row). A non-2xx, a timeout, a connection failure, or a refused/blocked send never
   counts (B8). Inbound counts when the envelope was accepted and delivered to the agent
   (`result.ok`); refused/failed deliveries never reach the write. "Unconfirmed" on DSH is read as
   the 2xx-accepted delivery — there is no later state that adds a count.

6. **Who refuses the third finding?** §A4.3 says "the sender's own tool returns the named error";
   AC6 says "the peer's 3rd direction is refused at her seat". **Decision:** the refusal exists
   only in the **sender-side** gate (shared by `mesh_send` and the CLI sender). The receive route
   never refuses an inbound well-formed `finding=1` on budget grounds; it records the accepted
   inbound finding in its own ledger, so *her own* outbound gate then sees count 2 and refuses her
   third direction (B4). A sender with a reset/lost ledger could still send a third — the budget
   is a nudge, not a wall (SPEC §A7.4); the transport cannot see another seat's file.

7. **Reset timing.** Clause: "the substrate appends a reset record `{pair, path|null, at, wo_id}`,
   zeroes that key's count, and the send proceeds." **Decision:** the reset row is appended when
   the send is **attempted** with `finding_budget_reset` (before the delivery attempt); it is the
   sender's explicit recorded act, so it stays recorded even if the send then fails at the
   transport (a reset is not a count). `wo_id` must have the shape `WO-YYYYMMDD-N` (§A4.3); an
   invalid value → error `invalid_finding_budget_reset`, nothing recorded, nothing sent. The store
   does not check that the ledger row exists ("it does not validate the ledger"). The reset key is
   the path from `about` when present, else the pair key.

8. **A peer that has not implemented `standing/1` (or whose state is unknown).** §A6: tokens are
   added only when the pre-send `latest` answer advertises `standing: "standing/1"`. **Decision:**
   when the carrier is absent, `unknown`, another value, or `answer:"unknown"`, `mesh_send`
   **omits** `about`, `claim`, `finding` and ignores `finding_budget_reset`: no budget gate, no
   count, the message goes out exactly as in 0.3.x (H2b). Locally invalid `about`/`claim` args
   that were passed → `invalid_about` / `invalid_claim` with `nothing_sent:true` (checked only
   when the carrier is on; an unused malformed argument to a non-standing peer is simply omitted).

9. **Which receipt answers carry `standing` (§A5).** **Decision:** every **200 answer to a
   `latest` query** from this substrate carries `standing: "standing/1"` — whether `state`,
   `absent`, or `unknown`. `message_id` queries keep their previous §A6.4 shape (no `standing`).
   The §A6 carrier test additionally requires the answer not be `unknown` (H2b, the "unknown →
   omit" clause).

10. **Health surface name.** §A5 / VECTORS say `mesh_health` reports `standing`. DSH's health is
    the HTTP route `GET /mesh/health` (there is no `mesh_health` tool on DSH). **Decision:** that
    200 body now carries a top-level `"standing": "standing/1"` (next to `status`, `tools`,
    `agents`, `receipts`, ...). `tools`/`expected` counts are unchanged.

11. **`finding` in the tool surface.** The envelope token is the literal `[finding:1]`. **Decision:**
    `mesh_send`'s parameter `finding` is a **boolean** (true → token `[finding:1]`; string "1" and
    1 are also accepted for callers that copy the wire form). `about` and `claim` are strings with
    the §A2/§A3 grammar; anything else is rejected locally with `nothing_sent:true`.

12. **Two senders on DSH.** The `mesh_send` tool (in-plugin) and `~/.dsh/mesh/mesh-send.mjs` (CLI,
    outside the repo; it imports `lib/` so it is byte-for-byte the same sender path). **Decision:**
    both are updated identically: the gate lives in `lib/standing.mjs` (`gateFindingSend`), the
    carrier comes from the `preSendCheck` / `latest` answer both already fetch. CLI env:
    `MESH_ABOUT`, `MESH_CLAIM`, `MESH_FINDING=1`, `MESH_FINDING_BUDGET_RESET`; a refusal prints the
    named error JSON to stdout and exits **2** (same exit as the predecessor refusal); nothing is
    recorded for the refused send. No other DSH sender exists.

13. **`about` path edge cases on Windows.** §A2 forbids a leading `/`, `~`, a scheme, whitespace
    and `]`. **Decision implemented literally:** `about` is split at the **last** `@` (so an `@`
    inside the path is legal); a scheme-shaped prefix `^[A-Za-z][A-Za-z0-9+.-]*:` is rejected;
    backslash is not forbidden (the spec does not forbid it); no normalisation (`./`, `..`, case)
    and no file fetch — the path is recorded as given. `finding_budget_reset` and the budget keys
    use the `path` part only; the sha is ignored for the budget (SPEC §A4.1).
