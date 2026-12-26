// dsh-fleet-mesh — the mesh-peer-registry client.
//
// Routes and payload shape are read from the registry's own source, not guessed:
//   mesh_peer_registry/server.py
//     POST   /register              {name,url,public_key[,role,description,ttl]} + X-Mesh-Signature
//     GET    /peers  /peers/{name}
//     POST   /peers/{name}/refresh
//     DELETE /peers/{name}
//     GET    /health  /metrics
//
// THE SIGNING CONTRACT IS NOT THE MESSAGE CONTRACT. A mesh message signs
// `"{timestamp}\n{body}"`; a REGISTRATION signs the canonical JSON of the payload:
//
//   server.py  payload = {k: body[k] for k in REGISTRY_FIELDS if k in body}
//   crypto.py  canonicalize_json = json.dumps(payload, sort_keys=True,
//                                             separators=(",", ":"), ensure_ascii=False)
//
// So the bytes signed are the COMPACT, KEY-SORTED JSON of the registry-field subset —
// which in JS is exactly `JSON.stringify(payload, Object.keys(payload).sort())`, since
// JS emits no spaces and does not escape non-ASCII.
//
// ── mesh-peer-registry PR #4 hardening (merge 04c9e73; review findings 3, 6) ─────────────
// Signed registry mutations now carry replay protection + domain separation (dual-mode):
//
//   { "_domain": "mesh-registry/v1", "_method": "POST", "_path": "/register",
//     "_ts": 1700000000, "_nonce": "<hex>", "payload": { ...registry fields... } }
//
// sent with X-Mesh-Timestamp (epoch seconds), X-Mesh-Nonce (1–128 printable non-ws
// ASCII) and X-Mesh-Signature over canonicalJson(envelope). The updated registry
// verifies this form whenever both headers are present, and falls back to the legacy
// bare-payload signature only when neither is present (unless
// MESH_REGISTRY_REQUIRE_REPLAY_HEADERS=1). `replaySigning: 'legacy'` is therefore the
// compatibility opt-out for a registry that has not yet taken PR #4; the default is the
// replay-protected domain form. This port adopts the headers so the fleet can flip the
// strict server switch once every harness plugin does.
//
// The client also refuses non-http(s) base URLs, refuses redirects (fetch redirect:
// 'manual'), caps every response body (MAX_REGISTRY_RESPONSE_BYTES, as in Python), and
// percent-encodes path segments (encodeURIComponent — `quote(name, safe="")`).
import { randomBytes } from 'node:crypto';

export const REGISTRY_FIELDS = ['name', 'url', 'public_key', 'role', 'description', 'ttl'];
export const REQUIRED_FIELDS = ['name', 'url', 'public_key'];

/** Domain string signed into registry mutations (PR #4, server.py REPLAY_DOMAIN). */
export const REGISTRY_REPLAY_DOMAIN = 'mesh-registry/v1';
/** Response byte cap, mirroring mesh_core/registry.py MAX_REGISTRY_RESPONSE_BYTES. */
export const MAX_REGISTRY_RESPONSE_BYTES = 4 * 1024 * 1024;
/** X-Mesh-Nonce grammar: 1–128 printable non-whitespace ASCII (server.py _parse_replay_headers). */
export const NONCE_RE = /^[\x21-\x7e]{1,128}$/;

/**
 * The registry's canonical JSON: compact separators, keys sorted RECURSIVELY, no ASCII
 * escaping. Exported because it is the one thing here that must match another language
 * byte for byte.
 *
 * Written as an explicit walk rather than `JSON.stringify(value, keys.sort())`: a replacer
 * ARRAY is a property allowlist applied at every level, so it silently empties nested
 * objects (`{b:{c:2}}` -> `{"b":{}}`). Python's `sort_keys=True` sorts recursively, and a
 * mismatch there is a 401 with no hint about which byte was wrong.
 */
export function canonicalJson(value) {
	// PR #4 finding 15: Python's canonicalize_json uses allow_nan=False. Reject NaN /
	// +/-Infinity rather than letting JSON.stringify silently turn them into `null`.
	if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number is not valid canonical JSON');
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
	if (value !== null && typeof value === 'object') {
		const keys = Object.keys(value).sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
	}
	const encoded = JSON.stringify(value);
	// `undefined` is not a JSON value; null is the deterministic stand-in, and
	// registryPayload already drops empty fields before this is reached.
	return encoded === undefined ? 'null' : encoded;
}

/** Keep only the fields the registry knows, so the signed bytes and the body agree. */
export function registryPayload(fields) {
	const payload = {};
	for (const key of REGISTRY_FIELDS) {
		if (fields?.[key] !== undefined && fields[key] !== null && fields[key] !== '') {
			payload[key] = fields[key];
		}
	}
	return payload;
}

/**
 * Validate the configured registry base URL. `RegistryClient("file:///etc/passwd")` was
 * accepted by urllib in the Python review case; here only http/https with no embedded
 * credentials is allowed.
 * @returns {{ ok: true, base: string } | { ok: false, code: string, detail: string }}
 */
export function checkRegistryBaseUrl(baseUrl) {
	let u;
	try {
		u = new URL(String(baseUrl ?? ''));
	} catch {
		return { ok: false, code: 'invalid-base-url', detail: 'registry base URL is not a valid URL' };
	}
	if (u.protocol !== 'http:' && u.protocol !== 'https:') {
		return { ok: false, code: 'invalid-base-url', detail: `registry URL scheme must be http or https (got ${u.protocol.replace(':', '')})` };
	}
	if (u.username || u.password) {
		return { ok: false, code: 'invalid-base-url', detail: 'registry URL must not embed credentials' };
	}
	return { ok: true, base: baseUrl };
}

/**
 * Read at most maxBytes from a fetch Response. Returns { text } or { truncated: true }.
 * Handles both a real body stream and simple test doubles that only implement text().
 */
async function readCappedText(response, maxBytes) {
	const body = response?.body;
	if (body && typeof body.getReader === 'function') {
		const reader = body.getReader();
		const chunks = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				const chunk = Buffer.from(value);
				total += chunk.length;
				if (total > maxBytes) {
					try {
						await reader.cancel();
					} catch {
						/* best effort */
					}
					return { truncated: true, text: '' };
				}
				chunks.push(chunk);
			}
		} finally {
			try {
				reader.releaseLock?.();
			} catch {
				/* nothing to release */
			}
		}
		return { truncated: false, text: Buffer.concat(chunks).toString('utf8') };
	}
	const text = await response.text().catch(() => '');
	if (Buffer.byteLength(text, 'utf8') > maxBytes) return { truncated: true, text: '' };
	return { truncated: false, text };
}

async function requestJson({ baseUrl, path, method = 'GET', body, headers = {}, fetchImpl = fetch, timeoutMs = 5000, maxBytes = MAX_REGISTRY_RESPONSE_BYTES }) {
	const baseCheck = checkRegistryBaseUrl(baseUrl);
	if (!baseCheck.ok) return { ok: false, status: 0, body: null, text: '', code: baseCheck.code, detail: baseCheck.detail };
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}${path}`, {
			method,
			headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: controller.signal,
			// PR #4 finding 6: never follow a redirect (HTTPS -> HTTP downgrade, or an
			// off-registry target). A 3xx is a refusal, not a success.
			redirect: 'manual',
		});
		if (response.status >= 300 && response.status < 400) {
			return {
				ok: false,
				status: response.status,
				body: null,
				text: '',
				code: 'redirect-blocked',
				detail: `registry answered redirect ${response.status}; redirects are refused`,
			};
		}
		const read = await readCappedText(response, maxBytes);
		if (read.truncated) {
			return {
				ok: false,
				status: response.status,
				body: null,
				text: '',
				code: 'response-too-large',
				detail: `registry response exceeded maximum size of ${maxBytes} bytes`,
			};
		}
		const text = read.text;
		let parsed = null;
		try {
			parsed = text ? JSON.parse(text) : null;
		} catch {
			/* a non-JSON body is reported as text below */
		}
		return { ok: response.ok, status: response.status, body: parsed, text };
	} catch (error) {
		return {
			ok: false,
			status: 0,
			body: null,
			text: '',
			code: error?.name === 'AbortError' ? 'timeout' : 'unreachable',
			detail: String(error?.message ?? error),
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Build the domain-separated, replay-protected signed envelope for one registry mutation.
 * Mirrors RegistryClient._request in mesh_core/registry.py after PR #4.
 * @returns {{ envelope: object, headers: Record<string,string> }}
 */
export function registrySignedEnvelope({ method, path, payload, ts, nonce }) {
	const signedPath = decodeURIComponent(String(path).split('?')[0]);
	const envelope = {
		_domain: REGISTRY_REPLAY_DOMAIN,
		_method: String(method).toUpperCase(),
		_path: signedPath,
		_ts: ts,
		_nonce: nonce,
		payload,
	};
	return {
		envelope,
		headers: {
			'x-mesh-timestamp': String(ts),
			'x-mesh-nonce': nonce,
		},
	};
}

/**
 * Build a registry client.
 *
 * `signJson` is injected rather than imported so this module stays pure and testable.
 * In the default `replaySigning: 'domain'` mode it is called with the DOMAIN ENVELOPE
 * object ({_domain,_method,_path,_ts,_nonce,payload}) and must sign its canonicalJson.
 * With `replaySigning: 'legacy'` it is called with the bare payload (old registries).
 *
 * `now` / `makeNonce` are injectable so tests are deterministic.
 */
export function createRegistry({ baseUrl, fetchImpl = fetch, timeoutMs = 5000, signJson, replaySigning = 'domain', now = () => Date.now(), makeNonce = () => randomBytes(16).toString('hex') }) {
	const sign = async (payload, method, path) => {
		if (typeof signJson !== 'function') return { error: { ok: false, status: 0, code: 'no-signer' } };
		if (replaySigning === 'legacy') {
			const signature = await signJson(payload);
			return { signature, headers: {} };
		}
		const nonce = makeNonce();
		if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) {
			return { error: { ok: false, status: 0, code: 'bad-nonce', detail: 'nonce must be 1–128 printable non-whitespace ASCII' } };
		}
		const ts = Math.floor(now() / 1000);
		const { envelope, headers } = registrySignedEnvelope({ method, path, payload, ts, nonce });
		const signature = await signJson(envelope);
		return { signature, headers };
	};

	return {
		baseUrl,

		/** Is the registry up? The one call that proves reachability. */
		health: () => requestJson({ baseUrl, path: '/health', fetchImpl, timeoutMs }),

		/** Every registered peer. */
		peers: (limit = 0) => requestJson({ baseUrl, path: `/peers${Number.isFinite(limit) && limit > 0 ? `?limit=${encodeURIComponent(String(limit))}` : ''}`, fetchImpl, timeoutMs }),

		/** One registered peer. */
		peer: (name) => requestJson({ baseUrl, path: `/peers/${encodeURIComponent(name)}`, fetchImpl, timeoutMs }),

		/**
		 * Publish or update this agent's row.
		 *
		 * The body is built from the same object that was signed. In domain mode the
		 * signature covers the replay-protected envelope, not the bare payload.
		 */
		register: async (fields) => {
			const payload = registryPayload(fields);
			const missing = REQUIRED_FIELDS.filter((key) => payload[key] === undefined);
			if (missing.length > 0) return { ok: false, status: 0, code: 'missing-fields', detail: missing.join(', ') };
			const signed = await sign(payload, 'POST', '/register');
			if (signed.error) return signed.error;
			return requestJson({
				baseUrl,
				path: '/register',
				method: 'POST',
				body: payload,
				headers: { 'x-mesh-signature': signed.signature, ...signed.headers },
				fetchImpl,
				timeoutMs,
			});
		},

		/** Withdraw this agent's row. Signed ({name, action:'deregister'}), replay-protected. */
		deregister: async (name) => {
			const path = `/peers/${encodeURIComponent(name)}`;
			const signed = await sign({ name, action: 'deregister' }, 'DELETE', path);
			if (signed.error) return signed.error;
			return requestJson({
				baseUrl,
				path,
				method: 'DELETE',
				headers: { 'x-mesh-signature': signed.signature, ...signed.headers },
				fetchImpl,
				timeoutMs,
			});
		},

		/** Ask the registry to re-read a peer's identity. Signed ({name, action:'refresh'}). */
		refresh: async (name) => {
			const path = `/peers/${encodeURIComponent(name)}/refresh`;
			const signed = await sign({ name, action: 'refresh' }, 'POST', path);
			if (signed.error) return signed.error;
			return requestJson({
				baseUrl,
				path,
				method: 'POST',
				headers: { 'x-mesh-signature': signed.signature, ...signed.headers },
				fetchImpl,
				timeoutMs,
			});
		},
	};
}
