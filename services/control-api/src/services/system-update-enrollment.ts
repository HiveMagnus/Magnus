import { getDb } from '../db/index.js';
import { legacyAdmissionPossible, resourceLeasesRequested } from './command-resource-leases.js';
import { enrollmentIsComplete } from './resource-enrollment.js';
import { HttpError } from '../middleware/error-handler.js';

// Display hint only. Admission rechecks the binding under the resource lock at dispatch.
export async function updateEnrollmentRequired(nodes: { id: string; hostname: string }[]) {
  const result = new Set<string>();
  if (!nodes.length) return result;
  const db = getDb();
  const managed = resourceLeasesRequested();
  const rows = await db.resourceEnrollment.findMany({
    where: { nodeId: { in: nodes.map(node => node.id) } },
    select: { nodeId: true, state: true, nodeFqdn: true },
  });
  const enrollments = new Map(rows.map(row => [row.nodeId, row]));
  const legacy: string[] = [];
  for (const node of nodes) {
    const row = enrollments.get(node.id);
    if (enrollmentIsComplete(row, node.hostname)) continue;
    if (legacyAdmissionPossible(row, managed)) legacy.push(node.id);
    else result.add(node.id);
  }
  // Even a completed lease permanently rules out legacy admission.
  if (legacy.length) {
    const history = await db.commandResourceLease.groupBy({ by: ['nodeId'], where: { nodeId: { in: legacy } }, _count: { _all: true } });
    for (const row of history) result.add(row.nodeId);
  }
  return result;
}

export function updatePolicyError(error: unknown): HttpError {
  if (error instanceof HttpError && error.status === 409 &&
      ['RESOURCE_ENROLLMENT_REQUIRED', 'AGENT_SYSTEM_UPDATES_UNSUPPORTED'].includes(error.code)) return error;
  return new HttpError(502, 'NODE_UPDATE_POLICY_FAILED', 'The node update policy could not be applied. Check the node and its audit events.');
}
