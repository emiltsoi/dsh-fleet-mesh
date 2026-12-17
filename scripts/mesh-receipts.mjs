// mesh-receipts.mjs — the explicit receipt/1 admin action for the DSH seat (A5.2 / Q5).
//
// Usage:  node scripts/mesh-receipts.mjs clear-failures
//
// Clearing is an EXPLICIT action. This calls the running plugin's loopback-only admin route
// (POST /mesh/receipt-failures/clear); the plugin clears the durable marker FIRST — a durable clear
// that errors returns an error, not success — and then zeroes the in-memory floor.
// If the plugin is not reachable (not running), the durable marker is cleared directly: a dead
// process has no in-memory floor to stand on. Hand-deleting the marker is still only a hand delete
// (the in-memory floor stands) — this script is the supported action.
//
// Env: MESH_ADMIN_URL (default http://127.0.0.1:8760)
//      MESH_RECEIPT_FAILURES_FILE (default C:\Users\tsoiy\.dsh\mesh\receipts-failures.json)

import { readFileSync, writeFileSync } from 'node:fs';

const BASE = process.env.MESH_ADMIN_URL || 'http://127.0.0.1:8760';
const FAILURES_FILE = process.env.MESH_RECEIPT_FAILURES_FILE || 'C:\\Users\\tsoiy\\.dsh\\mesh\\receipts-failures.json';
const cmd = process.argv[2];

if (cmd !== 'clear-failures') {
	console.error('usage: node scripts/mesh-receipts.mjs clear-failures');
	process.exit(2);
}

try {
	const res = await fetch(`${BASE}/mesh/receipt-failures/clear`, { method: 'POST', signal: AbortSignal.timeout(5000) });
	const body = await res.json().catch(() => null);
	if (res.status === 200 && body?.status === 'ok') {
		console.log(JSON.stringify({ ok: true, via: 'plugin-admin', cleared: 'durable-then-memory', receipt_write_failures: body.receipt_write_failures ?? 0 }));
		process.exit(0);
	}
	// the plugin answered with an error (e.g. the durable marker could not be cleared): report it.
	console.error(JSON.stringify({ ok: false, via: 'plugin-admin', status: res.status, body }));
	process.exit(1);
} catch (error) {
	// the plugin is not reachable. A dead process has no in-memory floor; clear the durable marker.
	try {
		const previous = JSON.parse(readFileSync(FAILURES_FILE, 'utf8'));
		writeFileSync(FAILURES_FILE, `${JSON.stringify({ count: 0, last_at: null })}\n`, 'utf8');
		console.log(JSON.stringify({ ok: true, via: 'durable-file', cleared: 'durable-only', previous: previous?.count ?? 0, note: 'plugin not reachable: no in-memory floor exists in a dead process' }));
		process.exit(0);
	} catch (fileError) {
		console.error(JSON.stringify({ ok: false, via: 'durable-file', detail: String(error?.message ?? error), fileError: String(fileError?.message ?? fileError) }));
		process.exit(1);
	}
}
