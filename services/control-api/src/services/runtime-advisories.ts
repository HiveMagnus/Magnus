import { nodeBulletins, zstdAdvisories } from './runtime-catalog.js';
import { compareVersions } from '@hivemagnus/magnus-contracts';
import type { AgentRuntimeAssessment } from '@hivemagnus/magnus-contracts/browser';
import { runtimeObservationSchema } from '../schemas/node-responses.js';

type Finding = AgentRuntimeAssessment['findings'][number];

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
  for (const { first, last, ...finding } of zstdAdvisories) {
    const version = versions[finding.component];
    if (version && compareVersions(version, first) >= 0 && compareVersions(version, last) <= 0) {
      findings.push(finding);
    }
  }
  for (const { first, fixed, source: _source, ...finding } of nodeBulletins) {
    if (node && compareVersions(node, first) >= 0 && compareVersions(node, fixed) < 0) {
      findings.push(finding);
    }
  }
  const age = now - (observedAt?.getTime() ?? NaN);
  const current = status === 'ONLINE' && age >= 0 && age <= MAX_AGE_MS;
  const freshness = !node || !zstd ? 'unknown' : current ? 'current' : 'stale';
  return { ...versions, freshness, findings };
}
