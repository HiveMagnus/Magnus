import { compareVersions } from '@hivemagnus/magnus-contracts';
import type { AgentRuntimeAssessment } from '@hivemagnus/magnus-contracts/browser';
import { runtimeObservationSchema } from '../schemas/node-responses.js';

type Finding = AgentRuntimeAssessment['findings'][number];

// Inclusive ranges. Review upstream evidence and test both endpoints for each addition.
// https://github.com/advisories/GHSA-8hpw-86q9-rgx9
const advisories: Array<Finding & { first: string; last: string }> = [{
  component: 'zstd', first: '1.5.1', last: '1.5.7',
  advisory: 'CVE-2026-124851', severity: 'high',
  remediation: 'Update the Node.js runtime or agent image to use Zstandard 1.6.0 or later. Restart the agent and verify its next report.',
}];

const MAX_AGE_MS = 5 * 60_000;

/** Reassess on read, including reports stored before an advisory was added. */
export function assessAgentRuntime(
  raw: string | undefined, observedAt: Date | undefined, status: string, now = Date.now(),
): AgentRuntimeAssessment {
  let observation: unknown;
  try {
    observation = raw ? JSON.parse(raw)?.agentRuntime : null;
  } catch {
    observation = null;
  }
  const { node = null, zstd = null } = runtimeObservationSchema.parse(observation) ?? {};
  const versions = { node, zstd };
  const findings: Finding[] = [];
  for (const { first, last, ...finding } of advisories) {
    const version = versions[finding.component];
    if (version && compareVersions(version, first) >= 0 && compareVersions(version, last) <= 0) {
      findings.push(finding);
    }
  }
  const age = now - (observedAt?.getTime() ?? NaN);
  const current = status === 'ONLINE' && age >= 0 && age <= MAX_AGE_MS;
  const freshness = !node || !zstd ? 'unknown' : current ? 'current' : 'stale';
  return { ...versions, freshness, findings };
}
