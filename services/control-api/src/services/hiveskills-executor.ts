import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HiveSkillsTargetPostureSchema, HiveSkillsPublicationSchema } from '@hivemagnus/magnus-contracts';
import { getDb } from '../db/index.js';
import { HttpError } from '../middleware/error-handler.js';
import { NodeApiClient } from '../sdk/node-api-client.js';
import { httpIdentity } from '../security/managed-http.js';
import { getNodeManagerSecret } from '../utils/env.js';
import { getNodeBaseUrl } from '../utils/node-url.js';
import { linkedAgentProduct } from './agent-server-directory.js';
import { logAuditEvent } from './audit-service.js';

export const skillsTargetSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const executorSettings = z.record(skillsTargetSlug, z.strictObject({
  tokenSha256: digest.optional(),
  targets: z.record(skillsTargetSlug, z.strictObject({ nodeId: z.string().min(1).max(128), agentTarget: skillsTargetSlug })),
}));
export const skillJobRequest = z.strictObject({
  target: skillsTargetSlug, publicationSha256: digest, manifest: HiveSkillsPublicationSchema,
  approvedBy: z.string().min(1).max(200),
});

export type SkillsExecutionRegistry = z.infer<typeof executorSettings>[string] & {
  registryId: string;
  authentication: { method: 'oathweave'; clientId: string } | { method: 'static' }
    | { method: 'linked-pull'; origin: string; ca: string };
};
type JobOutcome = {
  jobId: string;
  status: 'running' | 'completed' | 'failed' | 'unknown' | 'not_admitted';
  result: string;
};

export function readSkillsExecutorSettings() {
  try {
    return executorSettings.parse(JSON.parse(process.env['MAGNUS_HIVESKILLS_DEPLOYMENTS_JSON'] ?? '{}'));
  } catch {
    throw new HttpError(503, 'HIVESKILLS_UNCONFIGURED', 'Invalid Skills executor configuration');
  }
}

export function skillsCommandId(registryId: string, id: string): string {
  if (!z.uuid().safeParse(id).success) throw new HttpError(400, 'VALIDATION_ERROR', 'Job UUID required');
  return 'hiveskills-' + createHash('sha256').update(registryId + ':' + id).digest('hex');
}

async function targetClient(registry: SkillsExecutionRegistry, target: string) {
  const binding = Object.hasOwn(registry.targets, target) ? registry.targets[target] : undefined;
  if (!binding) throw new HttpError(403, 'FORBIDDEN', 'Target is outside this registry executor grant');
  const node = await getDb().node.findUnique({ where: { id: binding.nodeId } });
  if (!node || node.status === 'DECOMMISSIONED') throw new HttpError(409, 'TARGET_UNAVAILABLE', 'Configured target is unavailable');
  if (registry.authentication.method === 'linked-pull') {
    const link = await linkedAgentProduct(node.id, 'hiveskills');
    if (!link || link.id !== registry.registryId || link.origin !== registry.authentication.origin || link.ca !== registry.authentication.ca) {
      throw new HttpError(403, 'FORBIDDEN', 'Target is outside this Agent server installation');
    }
  }
  const client = new NodeApiClient({
    baseUrl: getNodeBaseUrl(node.ipAddress, node.port), resourceNodeId: node.id,
    resourceActorId: 'service:hiveskills:' + registry.registryId, nodeToken: getNodeManagerSecret(),
  });
  return { binding, node, client };
}

export async function observeSkillsJob(registry: SkillsExecutionRegistry, target: string, id: string): Promise<JobOutcome> {
  const { node, client } = await targetClient(registry, target);
  const jobId = skillsCommandId(registry.registryId, id);
  const row = await getDb().remoteCommand.findUnique({ where: { id: jobId } });
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'Job has not been admitted');
  if (row.nodeId !== node.id || row.createdBy !== 'service:hiveskills:' + registry.registryId)
    throw new HttpError(409, 'JOB_BINDING_CONFLICT', 'Job belongs to another target');
  const lease = await getDb().commandResourceLease.findUnique({ where: { commandId: jobId } });
  if (!lease) return { jobId, status: 'unknown', result: 'Missing durable ownership; review required' };
  try {
    const receipt = await client.getCommandReceipt(jobId, { nodeFqdn: node.hostname, requestSha256: lease.requestSha256 });
    if (receipt.state === 'completed') {
      const success = receipt.result.exitCode === 0;
      return { jobId, status: success ? 'completed' : 'failed',
        result: success ? 'Exact approved publication synchronized' : 'Node completed with a bounded failure' };
    }
    return { jobId, status: receipt.state === 'running' ? 'running' : 'unknown', result: 'Original operation retained; never replayed' };
  } catch {
    return { jobId, status: 'unknown', result: 'Receipt unavailable; original operation retained' };
  }
}

export async function readSkillsTargetPosture(registry: SkillsExecutionRegistry, target: string) {
  const { binding, node, client } = await targetClient(registry, target);
  const enrollment = await getDb().resourceEnrollment.findUnique({ where: { nodeId: node.id } });
  const base = { registryId: registry.registryId, target, nodeId: node.id, agentTarget: binding.agentTarget };
  if (enrollment?.state !== 'enrolled' || enrollment.nodeFqdn !== node.hostname || node.status !== 'ONLINE' ||
      !node.lastHeartbeatAt || Date.now() - node.lastHeartbeatAt.getTime() > 120_000 ||
      await getDb().commandResourceLease.count({ where: { nodeId: node.id, state: { in: ['reserved', 'running', 'unknown'] } } })) {
    return { ...base, ready: false, reason: 'Node enrollment, health or retained ownership requires operator review' };
  }
  try {
    const reply = await client.hiveSkillsTargetPosture(binding.agentTarget, registry.registryId);
    const posture = HiveSkillsTargetPostureSchema.parse(reply.data);
    if (!reply.success || posture.registryId !== registry.registryId || posture.target !== binding.agentTarget)
      throw new Error('Native target binding differs');
    return { ...base, ready: posture.ready, reason: posture.reason,
      configurationSha256: posture.configurationSha256, clientSha256: posture.clientSha256 };
  } catch {
    return { ...base, ready: false, reason: 'Native target posture unavailable' };
  }
}

export async function dispatchSkillsJob(registry: SkillsExecutionRegistry, id: string, body: z.infer<typeof skillJobRequest>,
  leaseExpiresAt?: number): Promise<JobOutcome> {
  const jobId = skillsCommandId(registry.registryId, id);
  if (createHash('sha256').update(JSON.stringify(body.manifest)).digest('hex') !== body.publicationSha256)
    throw new HttpError(409, 'PUBLICATION_CONFLICT', 'Publication digest differs');
  const { binding, node, client } = await targetClient(registry, body.target);
  const actorId = 'service:hiveskills:' + registry.registryId;
  const request = { target: binding.agentTarget, registryId: registry.registryId, publicationSha256: body.publicationSha256, manifest: body.manifest };
  const prior = await getDb().remoteCommand.findUnique({ where: { id: jobId } });
  if (prior) {
    const identity = httpIdentity(jobId, 'POST', '/hiveskills/sync', JSON.stringify(request), 120);
    if (prior.nodeId !== node.id || prior.createdBy !== actorId || prior.command !== identity.command || prior.args !== JSON.stringify(identity.args))
      throw new HttpError(409, 'JOB_BINDING_CONFLICT', 'Existing job has another target or publication');
    return observeSkillsJob(registry, body.target, id);
  }
  // A lease that ran out during preflight can be offered again by the registry.
  if (leaseExpiresAt !== undefined && Date.now() >= leaseExpiresAt)
    throw new HttpError(409, 'SKILLS_LEASE_EXPIRED', 'The approval lease expired before admission');
  const context = { action: registry.authentication.method === 'linked-pull' ? 'skill.pull' : 'skill.push',
    actorId, targetType: 'node', targetId: node.id } as const;
  const details = { jobId, target: body.target, publicationSha256: body.publicationSha256, approvedBy: body.approvedBy,
    authentication: registry.authentication.method,
    ...(registry.authentication.method === 'oathweave' ? { clientId: registry.authentication.clientId } : {}) };
  await logAuditEvent({ ...context, details: { ...details, outcome: 'requested' } });
  if (leaseExpiresAt !== undefined && Date.now() >= leaseExpiresAt)
    throw new HttpError(409, 'SKILLS_LEASE_EXPIRED', 'The approval lease expired before admission');
  try {
    const result = await client.syncHiveSkills(request, jobId);
    await logAuditEvent({ ...context, details: { ...details, commandSha256: result.evidence.commandSha256 } });
    return { jobId, status: result.response.success ? 'completed' : 'failed',
      result: result.response.success ? 'Exact approved publication synchronized' : 'Node completed with a bounded failure' };
  } catch {
    const row = await getDb().remoteCommand.findUnique({ where: { id: jobId } });
    if (!row) return { jobId, status: 'not_admitted', result: 'No operation was admitted; resolve target readiness and prepare a new preview' };
    return observeSkillsJob(registry, body.target, id);
  }
}
