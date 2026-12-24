// test/health-preset.test.mjs — /mesh/health reporting must use the EFFECTIVE agent preset.
// Regression (2026-12-25): session-e7aedb4e (cwd C:\work\dsh) was created with header.agentPreset
// "lily" (host default) and then switched at seq 9: agent-preset/selected {agentPreset:"standard"}.
// /mesh/health liveAgents[] called it preset "lily" and delivery.sessionsForPreset would count 2 lily
// sessions. The resolver (deliver.mjs effectivePresetOf) was already correct; this pins the report.
// Run: node test/health-preset.test.mjs
import { liveAgentSummary, sessionsForPreset } from '../lib/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { if (cond) { pass += 1; console.log('  ok   ' + name); } else { fail += 1; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); } };
const eq = (name, a, b, detail = '') => ok(name, JSON.stringify(a) === JSON.stringify(b), detail || JSON.stringify(a) + ' != ' + JSON.stringify(b));

function agent(id, cwd, headerPreset, selected) {
	const records = [{ type: 'permission/preset', data: { preset: 'workspace-write' } }, { type: 'session/start', data: {} }];
	if (selected !== undefined) records.push({ type: 'agent-preset/selected', data: { agentPreset: selected } });
	return { session: { header: { id, agentPreset: headerPreset, cwd, createdAt: 1 }, snapshotEvents: () => records } };
}
const ours = agent('session-ours', 'C:/seat', 'lily', undefined);          // original Lily seat: header only, no switch event
const std = agent('session-std', 'C:/work/dsh', 'lily', 'standard');      // created under lily default, switched to standard
const lily2 = agent('session-lily2', 'C:/other', 'lily', 'lily');         // explicitly selected lily

console.log('effective-preset health reporting');
const agentsReal = { list: () => [ours, std] };
const sumReal = liveAgentSummary(agentsReal);
eq('liveAgents: 2 live sessions', sumReal.length, 2);
eq('liveAgents[0].preset = lily (header fallback, no selection event)', [sumReal[0].id, sumReal[0].preset, sumReal[0].headerPreset], ['session-ours', 'lily', 'lily']);
eq('liveAgents[1].preset = standard (effective: agent-preset/selected), NOT header lily', [sumReal[1].id, sumReal[1].preset, sumReal[1].headerPreset], ['session-std', 'standard', 'lily']);
eq('sessionsForPreset(lily) counts only the effective lily seat (1, not 2)', sessionsForPreset(agentsReal, 'lily'), 1);
eq('sessionsForPreset(standard) counts the switched dsh-lead session', sessionsForPreset(agentsReal, 'standard'), 1);

const agents3 = { list: () => [ours, std, lily2] };
const sum3 = liveAgentSummary(agents3);
eq('three sessions: presets by effective selection', sum3.map((a) => a.preset), ['lily', 'standard', 'lily']);
eq('sessionsForPreset(lily) with an explicit lily switch (2)', sessionsForPreset(agents3, 'lily'), 2);
eq('sessionsForPreset(standard) with an explicit lily switch (1)', sessionsForPreset(agents3, 'standard'), 1);

eq('missing agents service: liveAgentSummary null', liveAgentSummary(null), null);
eq('missing agents service: sessionsForPreset null', sessionsForPreset(null, 'lily'), null);
const boom = { list: () => { throw new Error('boom'); } };
eq('list throws: sessionsForPreset null (no throw)', sessionsForPreset(boom, 'lily'), null);
ok('list throws: liveAgentSummary returns {error} (no throw)', liveAgentSummary(boom)?.error === 'boom');
eq('empty list: sessionsForPreset 0', sessionsForPreset({ list: () => [] }, 'lily'), 0);
eq('empty list: liveAgentSummary []', liveAgentSummary({ list: () => [] }), []);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
