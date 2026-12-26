# WO-20261226-14 — hardening parity: mesh-peer-registry PR #4 → dsh-fleet-mesh

**WO:** `WO-20261226-14` (OPEN by Britney, req=Emil, holder=lily, 2026-12-26 10:30 HKT)
**Upstream:** `mesh-peer-registry` PR #4 = merge `04c9e73` (branch `fix/hardening-review-20261226`,
base `1fe35f7` v0.1.13). 30 files, +3667/−357. `C:\work\mesh-peer-registry`.
**Review:** `mesh_peer_registry_review.md` (Antigravity brain
`f6917128-bc45-4b51-9d52-00c64a6c7deb/`; 2026-12-26 09:35) — 17 findings: 2 Critical, 4 High,
8 Medium, 3 Low.
**Port target:** `dsh-fleet-mesh` (Node/ESM, Windows DSH host, plugin on the rack), branch
`fix/wo-20261226-14-hardening` off `77f6e49` (0.7.0).
**Baseline:** 19 suites green at `77f6e49` (`npm test`, 9.4 s).

`dsh-fleet-mesh` is **not** a second copy of the Python package: it is a DSH relay — an
Ed25519-signed inbound listener, outbound webhook sender, peer directory, receipt/1, standing/1,
coalescing, and a **registry client** (no registry server, no SQLite store, no identity vault, no
thread ledger, no outbound spool). "Parity port" therefore means: port every finding that has a
counterpart here; state plainly where the Python surface has no counterpart. No finding is
silently dropped.

| # | Sev | Finding (upstream) | In dsh-fleet-mesh | Decision / where |
|---|-----|--------------------|-------------------|------------------|
| 1 | Critical | Default SSRF auto-allows literal loopback / RFC1918 / IMDS; `allow_loopback=True` sets TLS `CERT_NONE` globally | **Applies (client half).** `lib/outbound.mjs deliverTo()` POSTed to any URL, followed redirects by default, and had no target policy at all. No custom TLS context exists in the JS port, so the `CERT_NONE` coupling has no counterpart — and the fix keeps it that way: `allowLoopback` only admits SSRF targets, while Node `fetch` always verifies TLS (no `verifyTls` bypass is offered). Target policy is in `lib/target-policy.mjs` + `outbound.mjs`. | **PORTED** |
| 2 | Critical | Both Python TLS paths crash (`HTTPSConnection(server_hostname=)`, `_PinningSSLContext.__init__` vs `__new__`) | **N/A** — no Python `http.client` / `ssl.SSLContext` pinning code; Node `fetch` handles HTTPS. No SPKI pinning feature exists here. | N/A (no counterpart) |
| 3 | High | Zero replay protection / domain separation on signed registry mutations (`/register`, `/refresh`, `DELETE /peers`) | **Applies.** `lib/registry.mjs` now builds the PR #4 domain envelope `{_domain:'mesh-registry/v1',_method,_path,_ts,_nonce,payload}` for all three mutations and sends `X-Mesh-Timestamp` + `X-Mesh-Nonce`; `deregister`/`refresh` are now signed at all (they previously sent no `X-Mesh-Signature`). `replaySigning:'domain'` default; `'legacy'` opt-out for an un-updated registry. Server-side `_parse_replay_headers` is the registry repo's own (merged). | **PORTED** |
| 4 | High | Admin-token timing oracle on `/health` + `/metrics` | **N/A** — no admin token / `/health` auth / `/metrics` endpoint in this relay (its `/mesh/health` is unauthenticated by design; the admin surface lives in the registry server). | N/A (server-side) |
| 5 | High | Permissive `peers.url`, missing JSON/type/length validation, SQLite `ttl` poisoning, unbounded `GET /peers` | **N/A** (store/server-side). Client-side keeps only known registry fields (`registryPayload`) and now caps response sizes (finding 6). | N/A (registry server/store) |
| 6 | High | Unbounded HTTP response reads; unsafe redirects/schemes; unencoded URL path/query | **Applies.** `lib/registry.mjs`: 4 MiB response cap (`MAX_REGISTRY_RESPONSE_BYTES`, streamed), `redirect:'manual'` + 3xx refused, http/https base URL only, no credentialed URLs, `encodeURIComponent` path segments, no refresh inside register. `lib/outbound.mjs`: 64 KiB response cap + redirect refusal + scheme guard — **PORT pending**. | **PORTED** |
| 7 | Medium | `validate_about()` `..`/UNC/NUL/ANSI; empty tokens & `[thread:]` bypass; `build()` skips validation; strip/is-envelope divergence | **Applies.** `aboutParts()` rejects leading `/`/`~`, `\`, `://`, scheme, `..`/empty segments, whitespace/control, `[`/`]`. `parseEnvelope()` rejects empty token values, validates `thread`/`session`/`from_session` token grammar. `buildEnvelope()` validates core + optional tokens before emitting (loud throw). `envelopeProblems()` also flags malformed session/from_session/thread. No `strip_envelope()` exists in JS (wire helpers derive from the same parse) → N/A. | **PORTED** |
| 8 | Medium | Multi-header `X-Forwarded-Proto` bypass | **N/A** — no reverse-proxy / forwarded-header middleware; the door is the socket-address allow list (`lib/access.mjs`) and no handler reads `X-Forwarded-*`. | N/A (no counterpart) |
| 9 | Medium | `ReplayWindow`: wall clock, not thread-safe, O(N) expiry, max_size+1, no atomic check-and-add | **Applies.** New `lib/replay.mjs`: `performance.now()` monotonic clock (injectable), bounded TTL + maxSize eviction after insert, `checkAndAdd()` (single-thread event loop = atomic, no await between test/insert), `discard`, `clear`, `maxSize<=0` records nothing. Tested 11 ways. Note: inbound message dedupe is a separate bounded `Set` (≤512) in `policy.mjs`, not this window. | **PORTED** |
| 10 | Medium | `threads.py` cache leaks across vaults; no Windows locking; `_hydrate()` crash | **N/A** — README: "No thread ledger yet." No thread cache / closed-thread file exists here. | N/A (feature absent) |
| 11 | Medium | `outbox.py` drops `session`/standing tokens; unbounded reads; no locking/fsync | **N/A** — README: "No outbound spool." This relay has `pending-reply` JSON markers + coalescing spool, which are different stores; no `outbox.append_send_failure` counterpart. | N/A (feature absent) |
| 12 | Medium | `IdentityVault` leaks literal `${ENV_VAR}`; `transports: null`; non-atomic save | **N/A** — no Python `IdentityVault`/YAML writer; peer identities are read-only `identity.yaml` via `peers.mjs` (`parseIdentity`). | N/A (no counterpart) |
| 13 | Medium | IPv6 `::1` blocked on Py 3.10–3.11; unbracketed IPv6 Host; `dsn.py` bugs | **N/A / already covered** — `lib/access.mjs` normalizes IPv4-mapped addresses and admits `127.0.0.1` + `::1`; no URL/DSN parser (DSN is an inbound header only). | N/A (covered), no change |
| 14 | Medium | Spec / schema / test-vector drift | **Applies (docs/spec).** No JSON-schema/test-vector tree exists here; the counterpart is `README.md` security section + this matrix + CHANGELOG: document the domain envelope, replay headers, SSRF policy, caps, strict `about`. | **PORTED** |
| 15 | Low | Crypto hygiene: key-file TOCTOU; PEM junk; `canonicalize_json` allows NaN/Infinity | **Partial.** `canonicalJson()` now throws on `NaN`/`Infinity` (Python `allow_nan=False` parity). Key files are pre-provisioned PEM (no key creation code here) → no TOCTOU counterpart; PEM parsing is Node's. | **Partial — NaN guard PORTED** |
| 16 | Low | SQLite WAL / BEGIN IMMEDIATE / CLI flags / admin-token-file | **N/A** — no SQLite store or registry CLI in this package. | N/A (server/CLI) |
| 17 | Low | CI/packaging/tests: no Windows CI, publish skips tests, stale version, no hardening tests | **Applies (tests/packaging).** New `test/hardening.test.mjs` (77 assertions at time of writing) wired into `npm test`; version bump + CHANGELOG entry. CI/publish workflow changes are repo-specific and not in this WO's requested surface. | **PORTED (tests)** |

## Changed files (this port)

- `lib/replay.mjs` — new `ReplayWindow` (finding 9).
- `lib/registry.mjs` — domain-separated replay signing for register/refresh/deregister,
  `checkRegistryBaseUrl`, `redirect:'manual'`, 4 MiB capped reads, path encoding, NaN guard.
- `lib/envelope.mjs` — `aboutParts` hardening, empty-token rejection, thread/session token
  validation, `buildEnvelope` validation, `envelopeProblems` extra tokens.
- `lib/index.js` — `registryReplaySigning` setting (default `domain`).
- `lib/tools.mjs` — registry signer now signs the domain envelope; passes `replaySigning`.
- `test/hardening.test.mjs` — new adversarial regression suite; `test/roundtrip.test.mjs`
  updated so its stub registry verifies the domain envelope + replay headers.
- `package.json` — test script includes the hardening suite.

## Status — implemented on the branch (2026-12-26 ~11:25 HKT)

- **Outbound SSRF**: `lib/target-policy.mjs` + `lib/outbound.mjs` — strict by default
  (`loopback-blocked`), DNS all-address check, `allowLoopback` explicit opt-in (config), no
  TLS-verification coupling; `redirect:'manual'` (`redirect-blocked`), 64 KiB response cap
  (`response-too-large`), invalid schemes refused (`invalid-target`). Deployment opts in:
  `allowLoopback: true` in the live profile (LAN peers + the Mac registry).
- **Docs**: README security/config/testing sections, CHANGELOG 0.8.0, package.json 0.8.0, this
  matrix.
- **Tests**: 20 suites, **1,290 assertions** green (`hardening` 149 after Britney F-1). Pending:
  final commit/push, ledger PROGRESS, then CLOSE with evidence.

### Files changed in the outbound/doc tranche

- `lib/target-policy.mjs` (new) — address classification (`isBlockedAddress`),
  `resolveTargetUrl` (DNS all-address check, `allowLoopback`).
- `lib/response-body.mjs` (new) — bounded `readCappedText` shared by registry + outbound.
- `lib/outbound.mjs` — target validation, `redirect:'manual'`, 64 KiB cap,
  `MAX_RESPONSE_BYTES`.
- `lib/index.js` — `allowLoopback` setting; `lib/tools.mjs` passes it to `deliverTo`.
- `test/hardening.test.mjs` — SSRF/DNS/redirect/cap assertions (now 149 total);
  `test/outbound.test.mjs` uses a public target; `doors`/`pending-reply`/`roundtrip`/
  `standing-flow` opt in `allowLoopback: true` for their loopback roundtrips.
- `README.md`, `CHANGELOG.md`, `package.json` (0.8.0), this doc.

---

## Britney review — 2026-12-26 (mesh message `a004e727-8f04-47b7-b786-afd2d0a70807`)

**Verdict: PASS**, one LOW-MED finding (F-1) to fold in before merge, two noted residuals. She
re-ran the suite at review time (**20 suites, 1,260 passed, 0 failed**; 1,260 was before the F-1
tests below) and matched the diff stat (18 files, +1065/−49). Parity matrix read honest; the
N/A calls (2, 4, 5, 8, 10, 11, 12, 13, 16) and finding-15 partial were accepted. She
independently verified canonical JSON parity with Python on a nested unicode/newline envelope
(594 hex chars, match), the envelope `_domain/_method/_path/_ts/_nonce/payload` shape, the
nonce grammar, and the allowLoopback semantics against merged Python `_is_ip_blocked`.

### F-1 — FIXED (this branch)

**Finding:** the IPv6 classifier was a canonical-string heuristic. Measured with the exported
module: `classifyAddress('0:0:0:0:0:0:0:1')` → allowed (should be loopback),
`classifyAddress('0:0:0:0:0:ffff:127.0.0.1')` → allowed, `classifyAddress('64:ff9b::127.0.0.1')`
(NAT64) → allowed. Root: the IPv6 branch inspected `ip.replace(/:/g,'')` first byte/word, which
only matches the *compressed* spelling. `resolveTargetUrl` was safe because WHATWG URL
canonicalises first — but `classifyAddress`/`isBlockedAddress` are exported and DNS answers are
strings the module did not canonicalise itself.

**Fix (`lib/target-policy.mjs`):** `parseIpv6()` parses the literal into eight 16-bit groups
(accepts compressed `::`, a dotted-quad tail, a `%zone`, square brackets); classification is
numeric. Loopback `::1` and unspecified `::` are checked on the groups; the embedded families
are classified through the IPv4 rules with the embedded address:

- `::ffff:0:0/96` — IPv4-mapped
- `::ffff:0:0:0/96` — IPv4-translated
- `::/96` — IPv4-compatible (deprecated)
- `64:ff9b::/96` — NAT64 well-known prefix
- `2002::/16` — 6to4

Then link-local fe80::/10, ULA fc00::/7, multicast ff00::/8, documentation 2001:db8::/32 and
Teredo 2001::/32 are checked on the numeric groups.

**Regression tests:** +30 hardening assertions (`test/hardening.test.mjs` 119 → **149**; total
**1,290**). They cover uncompressed loopback, uncompressed mapped loopback, NAT64/6to4/compatible
embeddings, uncompressed ULA/link-local/documentation, `parseIpv6('::1') === parseIpv6('0:0:0:0:0:0:0:1')`,
public IPv4 inside NAT64/6to4 left allowed, and `http://[0:0:0:0:0:0:0:1]/` etc. refused by
`deliverTo`.

### F-2 — accepted residual (recorded here, as requested)

DNS resolve-then-fetch is a TOCTOU: `resolveTargetUrl` checks **every** A/AAAA answer before the
request, but `fetch` re-resolves. Closing it needs pinning the connection to the checked address
(e.g. an undici `Agent` with a fixed `lookup`, or a custom https request to the pinned IP with SNI).
Not done in this port — **accepted residual**, recorded here and in the README. The pre-check
still stops a registry row / identity file that names a private host.

### QA / deployment note (Britney)

Do not read `/mesh/health` 200 as proof of the hardened code. A hot-reload of this branch was
**not confirmed**: host pid 37724 has been up since 10:58 HKT; live `/mesh/health` was 200 on the
previously loaded plugin. The hardened branch loads at the next DSH reload/restart (the live
profile edit `allowLoopback: true` is already written). One live proof point for the new outbound
code: `mesh-send.mjs` (patched for the opt-in) built and delivered `lily-my3und6u` to Britney at
11:17 HKT with the 0.8.0 library → **202 accepted**.

### Rollout note (Britney)

PR #4's registry server is dual-mode: both headers present → domain verification; neither →
legacy fallback unless `MESH_REGISTRY_REQUIRE_REPLAY_HEADERS=1`. So `registryReplaySigning:
'domain'` is right against the new registry; `'legacy'` is only for a pre-PR #4 registry.
Sequence: registry deployed first → clients send headers (dsh-fleet-mesh and kore) → only then
flip the `REQUIRE` env.
