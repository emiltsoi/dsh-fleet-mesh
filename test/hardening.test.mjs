// dsh-fleet-mesh — WO-20261226-14 hardening regression suite.
//
// Ported from mesh-peer-registry PR #4 (merge 04c9e73; mesh_peer_registry_review.md,
// 17 findings). Each group follows the finding it closes:
//   finding 3  — registry replay protection + domain separation (X-Mesh-Timestamp/-Nonce)
//   finding 6  — scheme enforcement, redirect refusal, response caps, path encoding
//   finding 7  — validate_about traversal/control chars; empty-token & thread strictness;
//                build() validates before emitting
//   finding 9  — monotonic, bounded ReplayWindow with atomic checkAndAdd
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { ReplayWindow } from '../lib/replay.mjs';
import { aboutParts, isValidAbout, parseEnvelope, buildEnvelope } from '../lib/envelope.mjs';
import { checkRegistryBaseUrl, createRegistry, canonicalJson, REGISTRY_REPLAY_DOMAIN } from '../lib/registry.mjs';
import { deliverTo } from '../lib/outbound.mjs';
import { isBlockedAddress, classifyAddress, resolveTargetUrl, parseIpv6 } from '../lib/target-policy.mjs';

let pass = 0;
let fail = 0;
const eq = (name, actual, expected) => {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) {
		pass += 1;
		console.log(`  ok   ${name}`);
	} else {
		fail += 1;
		console.log(`  FAIL ${name}\n         expected ${e}\n         actual   ${a}`);
	}
};
const ok = (name, value) => {
	if (value) {
		pass += 1;
		console.log(`  ok   ${name}`);
	} else {
		fail += 1;
		console.log(`  FAIL ${name}`);
	}
};
const throws = (name, fn, re) => {
	try {
		fn();
		fail += 1;
		console.log(`  FAIL ${name} (did not throw)`);
	} catch (error) {
		if (re && !re.test(String(error?.message ?? error))) {
			fail += 1;
			console.log(`  FAIL ${name} (threw ${error?.message})`);
		} else {
			pass += 1;
			console.log(`  ok   ${name}`);
		}
	}
};
const group = (title) => console.log(`\n${title}`);

const SHA = 'a'.repeat(64);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
const signEnvelope = (obj) => sign(null, Buffer.from(canonicalJson(obj), 'utf8'), privateKey).toString('base64');

// ── finding 9: ReplayWindow ────────────────────────────────────────────────────────────────
group('ReplayWindow — monotonic, bounded, atomic (finding 9)');
let clock = 1000;
const w = new ReplayWindow({ ttlMs: 100, maxSize: 10, now: () => clock });
eq('a new id is not a replay (checkAndAdd false)', w.checkAndAdd('a'), false);
eq('the same id again IS a replay (checkAndAdd true)', w.checkAndAdd('a'), true);
clock = 1100; // exactly ttl after the record
eq('still inside the window at exactly ttl', w.has('a'), true);
clock += 1;
eq('expired just after ttl', w.has('a'), false);
eq('after expiry the id can be recorded again', w.checkAndAdd('a'), false);
eq('empty ids are never replays', [w.checkAndAdd(''), w.has('')], [false, false]);

const w2 = new ReplayWindow({ ttlMs: 100000, maxSize: 3, now: () => clock });
w2.add('1');
w2.add('2');
w2.add('3');
w2.add('4');
eq('maxSize is enforced after insert — no maxSize+1 window', w2.size, 3);
eq('oldest was evicted, newest kept', [w2.has('1'), w2.has('2'), w2.has('4')], [false, true, true]);
w2.add('3'); // refresh / move to newest end
w2.add('5');
eq('a refreshed id survives eviction; the real oldest is evicted', [w2.has('2'), w2.has('3'), w2.has('5')], [false, true, true]);
w2.discard('5');
eq('discard un-records an id', w2.has('5'), false);
const w3 = new ReplayWindow({ ttlMs: 1000, maxSize: 0, now: () => clock });
w3.add('x');
eq('maxSize 0 records nothing (bounded at zero)', w3.size, 0);

// ── finding 7: validate_about ──────────────────────────────────────────────────────────────
group('about — traversal / UNC / control chars rejected (finding 7)');
ok('a normal repo-relative about still parses', isValidAbout(`fleet/shared/scripts/x.py@${SHA}`));
eq('aboutParts keeps path@sha split', aboutParts(`fleet/shared/scripts/x.py@${SHA}`).path, 'fleet/shared/scripts/x.py');
const BAD_PATHS = [
	'../etc/passwd',
	'a/../../b',
	'a//b',
	'/etc/passwd',
	'~/x',
	'a\\b',
	'\\\\server\\share\\x',
	'https://x/y',
	'C:/x',
	'a/b\x00c',
	'a/b\x1b[31m',
	'a[b',
	'a]b',
	'a b',
];
for (const p of BAD_PATHS) eq(`about rejects ${JSON.stringify(p)}`, aboutParts(`${p}@${SHA}`), null);
eq('[about:...] traversal rejected by the parser too', parseEnvelope(`[mesh][from:a][to:b][id:c][action:do][reply:no][about:../etc/passwd@${SHA}] x`), null);
ok('a valid about survives the parser', parseEnvelope(`[mesh][from:a][to:b][id:c][action:do][reply:no][about:fleet/x.py@${SHA}] x`) !== null);

// ── finding 7: empty tokens, thread grammar, build validation ─────────────────────────────
group('envelope parser — empty tokens & thread grammar (finding 7)');
for (const [name, s] of [
	['empty action', '[mesh][from:a][to:b][id:c][action:][reply:no] x'],
	['empty ref', '[mesh][from:a][to:b][id:c][action:do][reply:no][ref:] x'],
	['empty thread', '[mesh][from:a][to:b][id:c][thread:][action:do][reply:no] x'],
	['empty session', '[mesh][from:a][to:b][id:c][session:][action:do][reply:no] x'],
	['empty v', '[mesh][v:][from:a][to:b][id:c] x'],
]) eq(`${name} token → reject`, parseEnvelope(s), null);
eq('newline inside thread → reject', parseEnvelope('[mesh][from:a][to:b][id:c][thread:t\n1][action:do][reply:no] x'), null);
eq('thread value with a space → reject', parseEnvelope('[mesh][from:a][to:b][id:c][thread:t 1][action:do][reply:no] x'), null);
ok('valid thread token still parses', parseEnvelope('[mesh][from:a][to:b][id:c][thread:t-1][action:do][reply:no] x')?.thread === 't-1');

group('buildEnvelope — refuses to emit what the parser would reject (finding 7)');
throws('bad sender', () => buildEnvelope({ from: 'a b', to: 'b', id: 'c' }), /from/);
throws('bad recipient', () => buildEnvelope({ from: 'a', to: 'b]', id: 'c' }), /to/);
throws('bad id', () => buildEnvelope({ from: 'a', to: 'b', id: 'c d' }), /id/);
throws('bad action', () => buildEnvelope({ from: 'a', to: 'b', id: 'c', action: 'shout' }), /action/);
throws('bad reply', () => buildEnvelope({ from: 'a', to: 'b', id: 'c', reply: 'maybe' }), /reply/);
throws('traversal about', () => buildEnvelope({ from: 'a', to: 'b', id: 'c', about: `../x@${SHA}` }), /about/);
throws('bad thread', () => buildEnvelope({ from: 'a', to: 'b', id: 'c', thread: 't\n1' }), /thread/);
throws('bad finding', () => buildEnvelope({ from: 'a', to: 'b', id: 'c', finding: '0' }), /finding/);
ok('a broadcast recipient and finding:true still build', buildEnvelope({ from: 'a', to: '*', id: 'c', action: 'info', reply: 'no', finding: true }) === `[mesh][v:1][from:a][to:*][id:c][action:info][reply:no][finding:1]`);

// ── finding 6: registry scheme guard / redirect / response cap ────────────────────────────
group('registry — scheme, redirects, response caps (finding 6)');
eq('file:// base URL refused', checkRegistryBaseUrl('file:///etc/passwd').ok, false);
eq('ftp:// base URL refused', checkRegistryBaseUrl('ftp://example.com').ok, false);
eq('credentials in base URL refused', checkRegistryBaseUrl('http://user:pw@example.com').ok, false);
eq('garbage base URL refused', checkRegistryBaseUrl('not a url').ok, false);
eq('http base URL accepted', checkRegistryBaseUrl('http://203.0.113.10:8646').ok, true);
eq('https base URL accepted', checkRegistryBaseUrl('https://registry.example').ok, true);
throws('canonicalJson refuses NaN (allow_nan=False parity)', () => canonicalJson({ ttl: NaN }), /non-finite/);
throws('…and Infinity', () => canonicalJson({ ttl: Infinity }), /non-finite/);

const huge = 'x'.repeat(5 * 1024 * 1024);
const oversize = createRegistry({ baseUrl: 'http://203.0.113.10:8646', fetchImpl: async () => new Response(huge, { status: 200 }), signJson: async (o) => signEnvelope(o) });
eq('a >4MiB response is refused, not read into memory', (await oversize.health()).code, 'response-too-large');

const redirecting = createRegistry({ baseUrl: 'http://203.0.113.10:8646', fetchImpl: async () => new Response('', { status: 302, headers: { location: 'http://evil.example/' } }), signJson: async (o) => signEnvelope(o) });
eq('a 3xx is refused, not followed', (await redirecting.health()).code, 'redirect-blocked');
let seenInit = null;
const redirectProbe = createRegistry({ baseUrl: 'http://203.0.113.10:8646', fetchImpl: async (_u, init) => ((seenInit = init), new Response('{}', { status: 200 })) });
await redirectProbe.health();
eq('the request asked for redirect: manual', seenInit.redirect, 'manual');

// ── finding 3: domain-separated, replay-protected registry mutations ──────────────────────
group('registry — domain separation + replay headers (finding 3)');
let captured = null;
let signedObj = null;
let seq = 0;
const captureFetch = async (url, init) => {
	captured = { url, init };
	return new Response(JSON.stringify({ ok: true, peer: { name: 'lily' } }), { status: 200 });
};
const reg = createRegistry({
	baseUrl: 'http://203.0.113.10:8646',
	fetchImpl: captureFetch,
	now: () => 1_700_000_000_123,
	makeNonce: () => String(++seq).padStart(32, '0'),
	signJson: async (obj) => ((signedObj = obj), signEnvelope(obj)),
});
const generated = await reg.register({ name: 'lily', url: 'http://203.0.113.10:8760/mesh/receive', public_key: pubPem, role: 'Architect of Presence', junk: 'ignore' });
eq('register succeeded', generated.ok, true);
eq('signed object is the PR #4 domain envelope', signedObj._domain, REGISTRY_REPLAY_DOMAIN);
eq('…with method/path/ts/nonce', [signedObj._method, signedObj._path, signedObj._ts, /^[0-9a-f]{32}$|^0+1$/.test(signedObj._nonce)], ['POST', '/register', 1700000000, true]);
eq('payload is still the registry-field subset', signedObj.payload, { name: 'lily', url: 'http://203.0.113.10:8760/mesh/receive', public_key: pubPem, role: 'Architect of Presence' });
eq('X-Mesh-Timestamp header is the unix seconds', captured.init.headers['x-mesh-timestamp'], '1700000000');
eq('X-Mesh-Nonce header matches the signed nonce', captured.init.headers['x-mesh-nonce'], signedObj._nonce);
ok(
	'the Ed25519 signature verifies over canonicalJson(envelope)',
	verify(null, Buffer.from(canonicalJson(signedObj), 'utf8'), publicKey, Buffer.from(captured.init.headers['x-mesh-signature'], 'base64'))
);

captured = null; signedObj = null;
await reg.refresh('a b/c');
eq('refresh signs {name, action:"refresh"}', signedObj.payload, { name: 'a b/c', action: 'refresh' });
eq('…method POST', signedObj._method, 'POST');
eq('…path is unquoted for signing', signedObj._path, '/peers/a b/c/refresh');
eq('…while the URL segment is percent-encoded', captured.url.endsWith('/peers/a%20b%2Fc/refresh'), true);
ok('refresh also carries the replay headers', Boolean(captured.init.headers['x-mesh-timestamp'] && captured.init.headers['x-mesh-nonce']));

captured = null; signedObj = null;
await reg.deregister('lily');
eq('deregister signs {name, action:"deregister"}', signedObj.payload, { name: 'lily', action: 'deregister' });
eq('…method DELETE', signedObj._method, 'DELETE');
eq('…path /peers/lily', signedObj._path, '/peers/lily');
ok('deregister carries the replay headers', Boolean(captured.init.headers['x-mesh-timestamp'] && captured.init.headers['x-mesh-nonce']));

group('registry — legacy opt-out and bad-nonce fail closed');
let legacySigned = null;
let legacyCaptured = null;
const legacy = createRegistry({
	baseUrl: 'http://203.0.113.10:8646',
	fetchImpl: async (url, init) => ((legacyCaptured = { url, init }), new Response('{"ok":true}', { status: 200 })),
	signJson: async (payload) => ((legacySigned = payload), 'legacy-sig'),
	replaySigning: 'legacy',
});
await legacy.register({ name: 'lily', url: 'http://x', public_key: pubPem });
eq('legacy mode still signs the bare payload', legacySigned, { name: 'lily', url: 'http://x', public_key: pubPem });
eq('legacy mode sends no replay headers', [legacyCaptured.init.headers['x-mesh-timestamp'], legacyCaptured.init.headers['x-mesh-nonce']], [undefined, undefined]);
eq('legacy mode sends the bare signature', legacyCaptured.init.headers['x-mesh-signature'], 'legacy-sig');

const badNonce = createRegistry({ baseUrl: 'http://203.0.113.10:8646', fetchImpl: captureFetch, makeNonce: () => 'bad nonce', signJson: async (o) => signEnvelope(o) });
eq('an invalid nonce fails closed before the request', (await badNonce.register({ name: 'lily', url: 'http://x', public_key: pubPem })).code, 'bad-nonce');

const noSigner = createRegistry({ baseUrl: 'http://203.0.113.10:8646' });
eq('refresh/document ops refuse with no signer rather than sending unsigned', (await noSigner.refresh('lily')).code, 'no-signer');
eq('deregister refuses with no signer too', (await noSigner.deregister('lily')).code, 'no-signer');

// ── findings 1 & 6: outbound SSRF policy, redirects, response caps ─────────────────────────
group('outbound SSRF — strict by default; explicit allowLoopback opt-in (findings 1, 6)');
const BLOCKED_BY_DEFAULT = ['127.0.0.1', '127.8.8.8', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.48', '169.254.169.254', '::1', 'fe80::1', 'fd00::1', '100.64.0.1', '198.18.0.1', '224.0.0.1', '240.0.0.1', '0.0.0.0', '::', '::ffff:127.0.0.1'];
for (const ip of BLOCKED_BY_DEFAULT) eq(`blocked by default: ${ip}`, isBlockedAddress(ip), true);

// F-1 (Britney review 2026-12-26): the classifier must parse IPv6 numerically — the
// same address in an UNCOMPRESSED or embedded spelling must get the same verdict.
for (const ip of ['0:0:0:0:0:0:0:1', '0:0:0:0:0:ffff:127.0.0.1', '0:0:0:0:0:0:7f00:1', '::ffff:0:127.0.0.1', '64:ff9b::127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', '::127.0.0.1', 'fe80:0:0:0:0:0:0:1', 'fd00:0:0:0:0:0:0:1', '2001:0db8:0:0:0:0:0:1']) {
	eq(`uncompressed / embedded spelling blocked by default: ${ip}`, isBlockedAddress(ip), true);
	eq(`…and admitted once allowLoopback opts in: ${ip}`, isBlockedAddress(ip, { allowLoopback: true }), false);
}
eq('NAT64/6to4 with a public embedded IPv4 is allowed', [isBlockedAddress('64:ff9b::8.8.8.8'), isBlockedAddress('2002:0808:0808::1'), isBlockedAddress('::ffff:8.8.8.8')], [false, false, false]);
eq('parseIpv6: ::1 → 8 groups', [parseIpv6('::1').length, parseIpv6('::1')[7], parseIpv6('nope')], [8, 1, null]);
eq('parseIpv6: uncompressed loopback equals compressed', parseIpv6('0:0:0:0:0:0:0:1'), parseIpv6('::1'));
for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2606:4700:4700:0:0:0:0:1111']) eq(`allowed by default: ${ip}`, isBlockedAddress(ip), false);
eq('allowLoopback admits loopback / RFC1918 / link-local', [isBlockedAddress('127.0.0.1', { allowLoopback: true }), isBlockedAddress('192.168.1.48', { allowLoopback: true }), isBlockedAddress('169.254.169.254', { allowLoopback: true })], [false, false, false]);
eq('…but never CGNAT / benchmark / multicast / reserved', [isBlockedAddress('100.64.0.1', { allowLoopback: true }), isBlockedAddress('224.0.0.1', { allowLoopback: true }), isBlockedAddress('240.0.0.1', { allowLoopback: true })], [true, true, true]);
eq('IPv4-mapped IPv6 is unmapped before classification', classifyAddress('::ffff:7f00:1')?.family, 4);

const noFetch = async () => {
	throw new Error('fetch must not be called for a blocked target');
};
const req = { headers: {}, body: Buffer.from('') };
const noSleep = async () => {};
for (const u of ['http://127.0.0.1:9/mesh/receive', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/', 'http://192.168.1.1/admin', 'http://[::1]:9/', 'http://[fe80::1]/', 'http://0.0.0.0/', 'http://[0:0:0:0:0:0:0:1]/', 'http://[0:0:0:0:0:ffff:127.0.0.1]/', 'http://[64:ff9b::127.0.0.1]/', 'http://[2002:7f00:1::]/']) {
	const r = await deliverTo({ url: u, request: req, fetchImpl: noFetch, sleep: noSleep });
	eq(`deliverTo refuses ${u}`, r.code, 'loopback-blocked');
}
const detail = (await deliverTo({ url: 'http://127.0.0.1:9/', request: req, fetchImpl: noFetch, sleep: noSleep })).detail ?? '';
ok('refusal detail names the admitting knob (allowLoopback)', /allowLoopback/.test(detail));
eq('a non-http(s) scheme is refused', (await deliverTo({ url: 'file:///etc/passwd', request: req, fetchImpl: noFetch, sleep: noSleep })).code, 'invalid-target');
eq('allowLoopback:true permits a loopback target', (await deliverTo({ url: 'http://127.0.0.1:9/', request: req, allowLoopback: true, fetchImpl: async () => new Response('{"status":"ok"}', { status: 200 }), sleep: noSleep })).ok, true);

let looked = null;
const publicLookup = async (host, opts) => ((looked = { host, opts }), [{ address: '93.184.216.34', family: 4 }]);
const resolved = await resolveTargetUrl('http://example.test/mesh/receive', { lookup: publicLookup });
eq('a hostname resolving to a public IP is allowed', resolved.addresses, ['93.184.216.34']);
ok('DNS is asked for ALL addresses (verbatim)', looked?.opts?.all === true && looked?.opts?.verbatim === true);
const mixedLookup = async () => [
	{ address: '8.8.8.8', family: 4 },
	{ address: '10.0.0.7', family: 4 },
];
eq('a hostname with ANY private address is refused by default', (await deliverTo({ url: 'http://mixed.test/', request: req, lookup: mixedLookup, fetchImpl: noFetch, sleep: noSleep })).code, 'loopback-blocked');

const redirectRes = await deliverTo({ url: 'http://8.8.8.8/', request: req, fetchImpl: async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1/' } }), sleep: noSleep });
eq('a 3xx from a peer is refused, not followed', redirectRes.code, 'redirect-blocked');
let seenOutboundInit = null;
await deliverTo({ url: 'http://8.8.8.8/', request: req, fetchImpl: async (_u, init) => ((seenOutboundInit = init), new Response('{}', { status: 200 })), sleep: noSleep });
eq('deliverTo asks fetch for redirect: manual', seenOutboundInit?.redirect, 'manual');
const bigRes = await deliverTo({ url: 'http://8.8.8.8/', request: req, maxResponseBytes: 16, fetchImpl: async () => new Response('x'.repeat(100), { status: 200 }), sleep: noSleep });
eq('a peer response over the cap is refused', bigRes.code, 'response-too-large');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
