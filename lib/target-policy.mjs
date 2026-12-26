// dsh-fleet-mesh — outbound target policy (SSRF guard), ported from
// mesh_peer_registry PR #4 (merge 04c9e73; review finding 1, mesh_core/delivery.py
// `_is_ip_blocked` / `_resolve_target_url`).
//
// The old Python policy auto-allowed literal loopback / RFC1918 / link-local targets
// ("maybe local, so let it through"). That made `http://169.254.169.254/...` and
// `http://127.0.0.1:8646/metrics` reachable from any peer URL the registry/identity
// store carried. The PR removes the auto-allow: a non-public target is refused unless
// the operator explicitly opts in with allowLoopback (the LAN mesh needs this).
//
// Ranges mirror the merged Python policy:
//   * ALWAYS blocked        — CGNAT 100.64/10, benchmark 198.18/15, multicast 224/4,
//                             reserved 240/4, unspecified 0/8 (and IPv6 multicast /
//                             unspecified / documentation 2001:db8::/32)
//   * blocked unless allowLoopback — loopback, RFC1918 private, link-local (incl.
//                             cloud IMDS 169.254.169.254 / fe80::/10), documentation
//                             ranges (TEST-NET), IPv6 ULA fc00::/7
//   * allowed               — globally routable unicast
//
// Hostnames are resolved (all addresses, DNS) and EVERY returned address is checked
// before the request is made. (A resolve-then-connect TOCTOU remains in any
// fetch-based client; the check stops a registry row / identity file naming a private
// host, not a DNS server that lies mid-flight. Documented in README.)
import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';

export class TargetBlockedError extends Error {
	constructor(message, code = 'target-blocked') {
		super(message);
		this.name = 'TargetBlockedError';
		this.code = code;
	}
}

function v4ToInt(ip) {
	const parts = String(ip).split('.');
	if (parts.length !== 4) return null;
	let value = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const n = Number(part);
		if (n > 255) return null;
		value = value * 256 + n;
	}
	return value >>> 0;
}

function inCidr4(ipInt, cidr, bits) {
	const base = v4ToInt(cidr);
	if (base === null) return false;
	if (bits === 0) return true;
	const mask = (0xffffffff << (32 - bits)) >>> 0;
	return (ipInt & mask) === (base & mask);
}

// Python's is_private/docs ranges etc. Blocked unconditionally.
const V4_ALWAYS = [
	['0.0.0.0', 8], // "this network" / unspecified
	['100.64.0.0', 10], // CGNAT
	['198.18.0.0', 15], // benchmark
	['224.0.0.0', 4], // multicast
	['240.0.0.0', 4], // reserved (incl. broadcast)
];
// Blocked unless the operator opts in with allowLoopback (the LAN mesh needs this).
const V4_CONDITIONAL = [
	['127.0.0.0', 8], // loopback
	['10.0.0.0', 8], // RFC1918
	['172.16.0.0', 12], // RFC1918
	['192.168.0.0', 16], // RFC1918
	['169.254.0.0', 16], // link-local — cloud IMDS lives here
	['192.0.0.0', 24], // IETF protocol assignments
	['192.0.2.0', 24], // TEST-NET-1
	['198.51.100.0', 24], // TEST-NET-2
	['203.0.113.0', 24], // TEST-NET-3
	['192.88.99.0', 24], // 6to4 relay (deprecated)
];

/** Unmap IPv4-mapped IPv6 literals (`::ffff:127.0.0.1`, `::ffff:7f00:1`) to dotted quad. */
function unmapV6(ip) {
	const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
	if (m) return m[1];
	const h = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
	if (h) {
		const hi = parseInt(h[1], 16);
		const lo = parseInt(h[2], 16);
		return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
	}
	return null;
}

/**
 * Classify one IP address literal.
 * @returns {{ family: 4|6, blockedAlways: boolean, conditional: boolean, ip: string } | null}
 */
export function classifyAddress(raw) {
	let ip = String(raw ?? '').trim().toLowerCase();
	if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
	const zone = ip.indexOf('%');
	if (zone !== -1) ip = ip.slice(0, zone);
	const family = isIP(ip);
	if (family === 0) return null;

	const v4 = (addr) => {
		const n = v4ToInt(addr);
		if (n === null) return null;
		const always = V4_ALWAYS.some(([b, bits]) => inCidr4(n, b, bits));
		const conditional = !always && V4_CONDITIONAL.some(([b, bits]) => inCidr4(n, b, bits));
		return { family: 4, blockedAlways: always, conditional, ip: addr };
	};
	if (family === 4) return v4(ip);

	const mapped = unmapV6(ip);
	if (mapped !== null && isIP(mapped) === 4) return v4(mapped);

	// IPv6. Keep the rules that matter for SSRF: loopback, link-local, ULA,
	// multicast, unspecified, documentation.
	const h = ip.replace(/:/g, '');
	const firstByte = parseInt(h.slice(0, 2), 16);
	const firstWord = parseInt(h.slice(0, 4), 16);
	let blockedAlways = false;
	let conditional = false;
	if (ip === '::' || ip === '::0') blockedAlways = true; // unspecified
	else if (ip === '::1') conditional = true; // loopback
	else if ((firstWord & 0xffc0) === 0xfe80) conditional = true; // fe80::/10 link-local
	else if ((firstByte & 0xfe) === 0xfc) conditional = true; // fc00::/7 ULA
	else if ((firstByte & 0xff) === 0xff) blockedAlways = true; // ff00::/8 multicast
	else if (/^2001:db8:/.test(ip)) conditional = true; // documentation
	else if (/^2001:0:/.test(ip)) conditional = true; // Teredo
	return { family: 6, blockedAlways, conditional, ip };
}

/**
 * Whether an address literal is blocked under the given policy.
 * Unknown/unparseable addresses fail closed (blocked).
 */
export function isBlockedAddress(address, { allowLoopback = false } = {}) {
	const info = classifyAddress(address);
	if (info === null) return true; // fail closed
	if (info.blockedAlways) return true;
	if (info.conditional) return !allowLoopback;
	return false;
}

/**
 * Resolve + validate one outbound target URL.
 *
 * @param {string} url
 * @param {object} [options]
 * @param {boolean} [options.allowLoopback=false]  permit loopback / RFC1918 / link-local /
 *   documentation targets (required for the LAN mesh, and the JS twin of the Python
 *   `allow_loopback` opt-in). Never permits CGNAT/benchmark/multicast/reserved.
 * @param {(host:string, opts:object)=>Promise<Array<{address:string}|string>>} [options.lookup]
 *   injectable DNS lookup (tests); default dns.promises.lookup(..., {all:true, verbatim:true})
 * @returns {Promise<{url:string, host:string, addresses:string[]}>}
 * @throws {TargetBlockedError}
 */
export async function resolveTargetUrl(url, { allowLoopback = false, lookup = dnsLookup } = {}) {
	const raw = String(url ?? '').trim();
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		throw new TargetBlockedError(`target URL is not a valid URL: ${JSON.stringify(raw)}`, 'invalid-target');
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new TargetBlockedError(`target URL must use http/https (got ${parsed.protocol.replace(':', '')})`, 'invalid-target');
	}
	const host = parsed.hostname.replace(/^\[|\]$/g, '');
	if (!host) throw new TargetBlockedError('target URL has no host', 'invalid-target');

	let addresses;
	if (isIP(host)) {
		addresses = [host];
	} else {
		let found;
		try {
			found = await lookup(host, { all: true, verbatim: true });
		} catch (error) {
			throw new TargetBlockedError(`Unable to resolve target host ${host}: ${error?.message ?? error}`, 'resolve-failed');
		}
		addresses = (Array.isArray(found) ? found : [found]).map((x) => (typeof x === 'string' ? x : x?.address)).filter(Boolean);
		if (addresses.length === 0) throw new TargetBlockedError(`No addresses for target host ${host}`, 'resolve-failed');
	}

	const allowed = [];
	for (const address of addresses) {
		if (isBlockedAddress(address, { allowLoopback })) {
			if (allowLoopback) continue;
			const info = classifyAddress(address);
			const kind = info?.conditional ? (info.family === 4 && /^(127\.|169\.254\.)/.test(address) ? 'loopback/link-local' : 'private/link-local/reserved') : 'reserved';
			throw new TargetBlockedError(
				`${kind} address blocked: ${address} (host ${host}). This is the SSRF guard: set allowLoopback: true in the dsh-fleet-mesh config to permit LAN/loopback targets.`,
				'target-blocked'
			);
		}
		allowed.push(address);
	}
	if (allowed.length === 0) {
		throw new TargetBlockedError(`No allowed addresses for host ${host} (every resolved address is blocked)`, 'target-blocked');
	}
	return { url: raw, host, addresses: allowed };
}

export default resolveTargetUrl;
