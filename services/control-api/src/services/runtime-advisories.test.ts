import { expect, it } from 'vitest';
import { agentRuntimeAssessmentSchema } from '@hivemagnus/magnus-contracts/browser';
import { heartbeatHealthSchema } from '../schemas/node-responses.js';
import { assessAgentRuntime } from './runtime-advisories.js';

const now = Date.now();
function report(zstd: unknown, node: unknown = '24.24.0') {
  const { systemUpdates } = heartbeatHealthSchema.parse({ systemUpdates: {
    supported: false, platform: 'other', automaticUpdates: 'unsupported',
    unattendedUpgradesInstalled: false, periodicUpdateListsEnabled: false,
    periodicUnattendedUpgradeEnabled: false, fullUpgradePolicyEnabled: false,
    timers: [], rebootRequired: false, rebootRequiredPackages: [],
    agentRuntime: { node, zstd, findings: ['forged'], path: 'private' },
  } });
  expect(Object.keys(systemUpdates?.agentRuntime ?? {}).sort()).toEqual(['node', 'zstd']);
  return JSON.stringify(systemUpdates);
}

it.each(['1.5.1', '1.5.4', '1.5.7'])('flags affected Zstandard %s even without OS update support', (version) => {
  const result = assessAgentRuntime(report(version), new Date(now), 'ONLINE', now);
  expect(agentRuntimeAssessmentSchema.parse(result)).toMatchObject({
    freshness: 'current', node: '24.24.0', zstd: version,
    findings: [{ advisory: 'CVE-2026-124851', component: 'zstd', severity: 'high' }],
  });
});
it.each(['1.5.0', '1.5.8', '1.5.10', '1.6.0'])('does not expand the reviewed range to %s', (version) => {
  expect(assessAgentRuntime(report(version), new Date(now), 'ONLINE', now))
    .toMatchObject({ freshness: 'current', findings: [] });
});
it('keeps stale findings and refuses to count missing or malformed evidence as current', () => {
  for (const raw of [undefined, '{}', '{', report(null), report('01.5.1'), report('1.5.7-beta'), report({})]) {
    expect(assessAgentRuntime(raw, new Date(now), 'ONLINE', now).freshness).toBe('unknown');
  }
  expect(assessAgentRuntime(report('1.5.7', 'bad'), new Date(now), 'ONLINE', now))
    .toMatchObject({ freshness: 'unknown', node: null, findings: [{ severity: 'high' }] });
  for (const date of [new Date(now - 300001), new Date(now + 1)]) {
    expect(assessAgentRuntime(report('1.5.7'), date, 'ONLINE', now))
      .toMatchObject({ freshness: 'stale', findings: [{ severity: 'high' }] });
  }
  expect(assessAgentRuntime(report('1.6.0'), new Date(now), 'OFFLINE', now).freshness).toBe('stale');
});

it.each([
  ['24.22.3', '24.24.0'], ['24.23.1', '24.24.0'],
  ['26.13.1', '26.15.0'], ['26.14.0', '26.15.0'],
])('checks Node.js %s independently of missing or affected Zstandard', (node, fixed) => {
  const assessment = assessAgentRuntime(report(null, node), new Date(now), 'ONLINE', now);
  expect(assessment.freshness).toBe('unknown');
  expect(assessment.findings).toContainEqual(expect.objectContaining({
    component: 'node', severity: 'high', remediation: expect.stringContaining(fixed),
  }));
  const withZstd = assessAgentRuntime(report('1.5.7', node), new Date(now), 'ONLINE', now);
  expect(withZstd.findings).toEqual([
    expect.objectContaining({ component: 'zstd' }),
    ...assessment.findings,
  ]);
});

it.each(['26.0.0', '26.13.0', '26.15.0'])('flags the JSON.parse advisory for Node.js %s', (node) => {
  expect(assessAgentRuntime(report('1.6.0', node), new Date(now), 'ONLINE', now).findings).toEqual([{
    component: 'node', severity: 'critical', advisory: 'CVE-2026-143945',
    remediation: expect.stringContaining('26.15.1'),
  }]);
});

it('retains both Node.js findings for agents affected by both advisories', () => {
  const { findings } = assessAgentRuntime(report('1.6.0', '26.14.0'), new Date(now), 'ONLINE', now);
  expect(findings.map(({ severity }) => severity)).toEqual(['high', 'critical']);
});

it.each(['22.24.0', '24.24.0', '24.24.1', '25.0.0', '26.15.1', '26.16.0'])('does not extend the Node bulletins to %s', (node) => {
  expect(assessAgentRuntime(report('1.6.0', node), new Date(now), 'ONLINE', now).findings).toEqual([]);
});
