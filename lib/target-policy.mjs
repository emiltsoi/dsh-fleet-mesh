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

/**
 * Parse an IPv6 literal into eight 16-bit groups, or null. NUMERIC — never a text
 * pattern on the canonical spelling (Britney review F-1: the old text heuristic only
 * matched the compressed form, so `0:0:0:0:0:0:0:1` slipped through). Accepts
 * compressed `::`, a dotted-quad tail, a `%zone`, and square brackets.
 * @returns {number[] | null}
 */
export function parseIpv6(raw) {
	let s = String(raw ?? '').trim().toLowerCase();
	if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
	const zone = s.indexOf('%');
	if (zone !== -1) s = s.slice(0, zone);
	if (isIP(s) !== 6) return null;
	const segment = (part) => {
		if (part === '') return [];
		const out = [];
		for (const g of part.split(':')) {
			if (g.includes('.')) {
				const q = v4ToInt(g);
				if (q === null) return null;
				out.push((q >>> 16) & 0xffff, q & 0xffff);
			} else {
				if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
				out.push(parseInt(g, 16));
			}
		}
		return out;
	};
	const halves = s.split('::');
	if (halves.length > 2) return null;
	const left = segment(halves[0]);
	const right = halves.length === 2 ? segment(halves[1]) : [];
	if (left === null || right === null) return null;
	let groups;
	if (halves.length === 2) {
		const fill = 8 - left.length - right.length;
		if (fill < 0) return null;
		groups = [...left, ...Array(fill).fill(0), ...right];
	} else {
		groups = left;
	}
	return groups.length === 8 ? groups : null;
}

/** The dotted-quad for the last 32 bits of an 8-group IPv6 address. */
function embeddedV4(groups) {
	const hi = groups[6];
	const lo = groups[7];
	return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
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

	// ── IPv6: parse to groups, classify NUMERICALLY (never match the canonical string) ──
	const groups = parseIpv6(ip);
	if (groups === null) return null;
	const zero = (from, to) => {
		for (let i = from; i < to; i += 1) if (groups[i] !== 0) return false;
		return true;
	};

	// ::  unspecified → always blocked
	if (zero(0, 8)) return { family: 6, blockedAlways: true, conditional: false, ip };
	// ::1 loopback → conditional
	if (zero(0, 7) && groups[7] === 1) return { family: 6, blockedAlways: false, conditional: true, ip };

	// Embedded families (hook into the IPv4 classifier with the embedded address):
	//   ::ffff:0:0/96        IPv4-mapped        (first 5 groups zero, group 5 = ffff)
	//   ::ffff:0:0:0/96      IPv4-translated    (first 4 zero, group 4 = ffff, group 5 = 0)
	//   ::/96                IPv4-compatible    (deprecated; first 6 groups zero)
	//   64:ff9b::/96         NAT64 well-known   (groups 0/1 = 64:ff9b, groups 2..5 zero)
	//   2002::/16            6to4               (groups 1/2 carry the IPv4 address)
	if (zero(0, 5) && groups[5] === 0xffff) return v4(embeddedV4(groups));
	if (zero(0, 4) && groups[4] === 0xffff && groups[5] === 0) return v4(embeddedV4(groups));
	if (zero(0, 6)) return v4(embeddedV4(groups));
	if (groups[0] === 0x0064 && groups[1] === 0xff9b && zero(2, 6)) return v4(embeddedV4(groups));
	if (groups[0] === 0x2002) return v4(`${groups[1] >> 8}.${groups[1] & 255}.${groups[2] >> 8}.${groups[2] & 255}`);

	let blockedAlways = false;
	let conditional = false;
	if ((groups[0] & 0xffc0) === 0xfe80) conditional = true; // fe80::/10 link-local
	else if ((groups[0] & 0xfe00) === 0xfc00) conditional = true; // fc00::/7 ULA
	else if ((groups[0] & 0xff00) === 0xff00) blockedAlways = true; // ff00::/8 multicast
	else if (groups[0] === 0x2001 && groups[1] === 0x0db8) conditional = true; // 2001:db8::/32 documentation
	else if (groups[0] === 0x2001 && groups[1] === 0) conditional = true; // 2001::/32 Teredo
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
