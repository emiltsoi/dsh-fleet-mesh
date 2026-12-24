#!/usr/bin/env node
// mesh-sessions.mjs — mesh_sessions from the command line: peek at ONE peer's sessions/1 doors.
//
// Usage: node scripts/mesh-sessions.mjs <agent> [--compact]
//
// Env (defaults in parentheses):
//   MESH_SELF         this seat's agent name — REQUIRED (the asker in the signed query, e.g. lily)
//   MESH_KEY          this seat's Ed25519 private key PEM (~/.dsh/mesh/keys/<self>.pem)
//   MESH_FLEET_ROOT   local identity store (~/.dsh/mesh/fleet-store)
//   DSH_HOME          (~/.dsh)
//
// Read-only: one signed receipt/1 {"latest":true} query to the peer; sends NO message, opens no
// session, writes no receipt row. Prints {agent, answer, doors, doorless[, error]} as JSON.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readPeer } from '../lib/peers.mjs';
import { queryPredecessor } from '../lib/receipt-client.mjs';
import { loadPrivateKey } from '../lib/crypto.mjs';
import { doorlessView } from '../lib/doors.mjs';

const DSH = process.env.DSH_HOME || join(homedir(), '.dsh');
const selfName = process.env.MESH_SELF || '';
const argv = process.argv.slice(2);
const compact = argv.includes('--compact');
const agent = argv.find((a) => !a.startsWith('--')) || '';
if (!selfName || !agent) {
	console.error('usage: MESH_SELF=<self> node scripts/mesh-sessions.mjs <agent> [--compact]');
	process.exit(2);
}
const keyPath = process.env.MESH_KEY || join(DSH, 'mesh', 'keys', `${selfName}.pem`);
const fleetRoot = process.env.MESH_FLEET_ROOT || join(DSH, 'mesh', 'fleet-store');

let out;
try {
	const peer = await readPeer(fleetRoot, agent);
	if (!peer) {
		out = { agent, answer: 'unknown', doors: [], doorless: null, error: `"${agent}" is not in the identity store` };
	} else if (!peer.url) {
		out = { agent: peer.name, answer: 'unknown', doors: [], doorless: null, error: `"${peer.name}" has no receive URL` };
	} else {
		const privateKey = loadPrivateKey(keyPath);
		const answer = await queryPredecessor({ peerUrl: peer.url, targetAgent: peer.name, asker: selfName, privateKey });
		out = doorlessView(peer.name, answer);
	}
} catch (error) {
	out = { agent, answer: 'unknown', doors: [], doorless: null, error: `internal: ${error?.message ?? error}` };
}
process.stdout.write((compact ? JSON.stringify(out) : JSON.stringify(out, null, 2)) + '\n');
process.exit(0);
