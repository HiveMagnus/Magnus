import { expect, it, vi } from 'vitest';
import { HttpError } from '../middleware/error-handler.js';
import { updateEnrollmentRequired, updatePolicyError } from './system-update-enrollment.js';

const history = vi.hoisted(() => vi.fn(async () => [{ nodeId: 'prior' }]));
vi.mock('../db/index.js', () => ({ getDb: () => ({
  resourceEnrollment: { findMany: async () => [
    { nodeId: 'partial', state: 'draining', nodeFqdn: 'partial' },
    { nodeId: 'wrong', state: 'enrolled', nodeFqdn: 'other' },
    { nodeId: 'full', state: 'enrolled', nodeFqdn: 'full' },
  ] },
  commandResourceLease: { groupBy: history },
}) }));

it('matches full enrollment by name, and allows legacy access only without lease history', async () => {
  const nodes = ['partial', 'wrong', 'full', 'legacy', 'prior'].map(id => ({ id, hostname: id }));
  try {
    vi.stubEnv('MAGNUS_RESOURCE_LEASES_ENABLED', 'true');
    expect(await updateEnrollmentRequired(nodes)).toEqual(new Set(['partial', 'wrong', 'legacy', 'prior']));
    expect(history).not.toHaveBeenCalled();
    vi.stubEnv('MAGNUS_RESOURCE_LEASES_ENABLED', 'false');
    expect(await updateEnrollmentRequired(nodes)).toEqual(new Set(['partial', 'wrong', 'prior']));
  } finally { vi.unstubAllEnvs(); }
});

it('retains only known action conflicts and hides internal diagnostics', () => {
  for (const code of ['RESOURCE_ENROLLMENT_REQUIRED', 'AGENT_SYSTEM_UPDATES_UNSUPPORTED']) {
    const conflict = new HttpError(409, code, 'action required');
    expect(updatePolicyError(conflict)).toBe(conflict);
  }
  const failure = updatePolicyError(new Error('internal diagnostic'));
  expect(failure.status).toBe(502);
  expect(failure.message).not.toContain('internal diagnostic');
});
