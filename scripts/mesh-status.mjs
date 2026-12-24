#!/usr/bin/env node
// mesh-status.mjs — mesh_status from the command line (the same verb the mesh_status tool exposes).
//
// Usage: node scripts/mesh-status.mjs [--names ada,lily] [--compact]
//
// Env (defaults in parentheses):
//   MESH_SELF         this seat's agent name — REQUIRED (the asker in the signed query, e.g. lily)
//   MESH_KEY          this seat's Ed25519 private key PEM (~/.dsh/mesh/keys/<self>.pem)
//   MESH_REGISTRY     mesh registry base URL (http://127.0.0.1:8646)
//   MESH_FLEET_ROOT   local identity store (~/.dsh/mesh/fleet-store; platform/role enrichment)
//   DSH_HOME          (~/.dsh)
//
// Read-only: one signed receipt/1 {"latest":true} query per registered peer; sends no message.
// Prints the mesh_status JSON (checked_at, ttl_s, cached, summary, peers[]).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createMeshStatus } from '../lib/status.mjs';

const DSH = process.env.DSH_HOME || join(homedir(), '.dsh');
const selfName = process.env.MESH_SELF || '';
if (!selfName) {
	console.error('mesh-status: set MESH_SELF to this seat name (e.g. lily)');
	process.exit(2);
}
const argv = process.argv.slice(2);
const namesEq = argv.find((a) => a.startsWith('--names='));
const names = namesEq
	? namesEq.slice('--names='.length).split(',').map((s) => s.trim()).filter(Boolean)
	: undefined;
const compact = argv.includes('--compact');
const keyPath = process.env.MESH_KEY || join(DSH, 'mesh', 'keys', `${selfName}.pem`);
const settings = {
	registryUrl: process.env.MESH_REGISTRY || 'http://127.0.0.1:8646',
	fleetRoot: process.env.MESH_FLEET_ROOT || join(DSH, 'mesh', 'fleet-store'),
	registryTimeoutMs: Number(process.env.MESH_REGISTRY_TIMEOUT_MS || 5000),
	agents: { [selfName]: { keyPath } },
};
const svc = createMeshStatus({ settings, self: { name: selfName, keyPath } });
const out = await svc.buildStatus(names ? { names } : {});
process.stdout.write((compact ? JSON.stringify(out) : JSON.stringify(out, null, 2)) + '\n');
process.exit(0);
