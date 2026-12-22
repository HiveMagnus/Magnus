/** A single Hive server callback, never an address supplied by a heartbeat or an operator URL override. */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { isLinkCa, isLinkOrigin } from '@hivemagnus/hive-common/link';
import { z } from 'zod';
import { assertLiveExecution } from '../config/rehearsal.js';
import { disconnectDb, getDb, type Prisma } from '../db/index.js';
import { lockSharedAdmission } from '../services/admission-fence.js';
import { AGENT_SERVER_SNAPSHOT_MAX_AGE_MS, opsAgentDirectoryUrl } from '../services/agent-server-directory.js';
import { isControlHostRecord } from '../services/control-host-reach.js';
import { nodeAuthMode } from '../services/node-auth-config.js';
import { serverSigningKey } from '../services/node-server-key.js';
import { hasFreshOnlineHealth } from '../services/resource-node-health.js';
import { lockResourceNode } from '../services/resource-node-lock.js';
import { SENTINEL_NODE_IDS } from '../utils/sentinel-nodes.js';
import { CallbackRefusal, probeCallback, requireCallback as check, type Target } from './node-callback-probe.js';

const usage = `Usage: magnus-server node-auth callback --node ID --key-id KEY_ID
       (--agent-server SERVER_ID | --control-host) --origin HTTPS_ORIGIN
       --from PORT --to PORT [--rollback] [--dry-run | --apply PLAN_SHA256]

Preview by default. Use equal origin ports to verify an existing callback.
Roll back only the last recorded switch, with the ports reversed and a new review.
Never pass a token or private key. KEY_ID is the public key identifier from identity show.`;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const port = z.string().regex(/^[1-9][0-9]{0,4}$/).transform(Number).pipe(z.number().max(65535));
const options = z.object({
  node: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  'key-id': digest,
  'agent-server': z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/).optional(),
  'control-host': z.literal(true).optional(),
  origin: z.string().max(262),
  from: port, to: port,
  rollback: z.literal(true).optional(), 'dry-run': z.literal(true).optional(), apply: digest.optional(),
}).strict();

export function callbackOrigin(input: string): URL {
  check(/^https:\/\/[a-z0-9.-]+(?::[1-9][0-9]{0,4})?$/.test(input), 'INVALID_ORIGIN');
  let url: URL;
  try { url = new URL(input); } catch { throw new CallbackRefusal('INVALID_ORIGIN'); }
  const host = url.hostname;
  check((url.origin === input || (input === url.origin + ':443' && !url.port)) &&
    host.includes('.') && !host.endsWith('.localhost') && !isIP(host) && host.length <= 253 &&
    host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)), 'INVALID_ORIGIN');
  return url;
}

export function callbackOptions(args: readonly string[]) {
  const raw: Record<string, unknown> = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const name = arg.slice(2);
    check(arg.startsWith('--') && !Object.hasOwn(raw, name), 'INVALID_ARGUMENTS');
    if (['control-host', 'rollback', 'dry-run'].includes(name)) raw[name] = true;
    else {
      const value = args[++i];
      check(value && !value.startsWith('--'), 'INVALID_ARGUMENTS');
      raw[name] = value;
    }
  }
  const parsed = options.safeParse(raw);
  check(parsed.success, 'INVALID_ARGUMENTS');
  const input = parsed.data;
  const { from, to, origin, apply } = input;
  const url = callbackOrigin(origin);
  const relay = Number(url.port || 443);
  const rollback = input.rollback === true;
  const verify = from === to;
  check(Boolean(input['agent-server']) !== Boolean(input['control-host']) &&
    !(apply && input['dry-run']) && !SENTINEL_NODE_IDS.includes(input.node), 'INVALID_ARGUMENTS');
  check(verify ? !apply && !rollback && to === relay
    : relay !== 4100 && (rollback ? from === relay && to === 4100 : from === 4100 && to === relay), 'PORT_NOT_APPROVED');
  return { nodeId: input.node, keyId: input['key-id'], agentServerId: input['agent-server'] ?? null,
    hostname: url.hostname, origin, from, to, rollback, verify, apply };
}

type Change = ReturnType<typeof callbackOptions>;
type Tx = Prisma.TransactionClient;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function quiescent(tx: Tx, nodeId: string): Promise<void> {
  const held = { in: ['reserved', 'running', 'unknown'] };
  const counts = await Promise.all([
    tx.admissionFence.count({ where: { nodeId } }),
    tx.commandResourceLease.count({ where: { nodeId, state: held } }),
    tx.resourceParticipantWork.count({ where: { nodeId, state: held } }),
    tx.sharedResourceLease.count({ where: { state: held } }),
    tx.managedCronOccurrence.count({ where: { nodeId, state: { not: 'completed' } } }),
    tx.remoteCommand.count({ where: { nodeId, status: { in: ['PENDING', 'QUEUED', 'RUNNING'] } } }),
    tx.rolloutTarget.count({ where: { nodeId, status: { in: ['pending', 'queued', 'verifying', 'running'] } } }),
    tx.nodePendingBinding.count({ where: { nodeId, status: 'PENDING' } }),
    tx.nodeEnrollmentToken.count({ where: { nodeId, usedAt: null, expiresAt: { gt: new Date() } } }),
    tx.ardentAgentOperation.count({ where: { nodeId, status: 'running' } }),
  ]);
  check(counts.every(n => n === 0), 'NODE_WORK_UNSETTLED');
}

async function authority(tx: Tx, change: Change) {
  const { nodeId, keyId, agentServerId, hostname, origin, from, to, rollback, verify, apply } = change;
  const node = await tx.node.findUnique({ where: { id: nodeId }, select: {
    id: true, hostname: true, ipAddress: true, name: true, metadata: true, port: true,
    status: true, lastHeartbeatAt: true, agentServerId: true,
    agent: { select: { status: true } },
    resourceEnrollment: { select: { nodeFqdn: true, state: true } },
    ardentScopeEnrollment: { select: { nodeFqdn: true } },
    agentServer: { select: { directory: true, origin: true, status: true, ca: true, confirmedAt: true } },
    credentials: { where: { status: 'ACTIVE', revokedAt: null }, select: {
      keyId: true, publicKey: true, boundFqdn: true, evidenceSigning: true, lastUsedAt: true,
    } },
  } });
  check(node && node.hostname === hostname && node.agentServerId === agentServerId &&
    (node.ipAddress === hostname || isIP(node.ipAddress)), 'NODE_BINDING_MISMATCH');
  const credential = node.credentials[0];
  check(node.credentials.length === 1 && credential?.keyId === keyId && credential.boundFqdn === hostname &&
    credential.evidenceSigning, 'NODE_KEY_MISMATCH');
  const now = Date.now();
  check(hasFreshOnlineHealth(node, now) && node.lastHeartbeatAt!.getTime() <= now && node.agent?.status === 'RUNNING' &&
    credential.lastUsedAt && credential.lastUsedAt.getTime() <= now && now - credential.lastUsedAt.getTime() <= 600_000,
  'FRESH_SIGNED_HEARTBEAT_REQUIRED');
  check(!node.resourceEnrollment || (node.resourceEnrollment.nodeFqdn === hostname &&
    ['legacy', 'enrolled'].includes(node.resourceEnrollment.state)), 'ENROLLMENT_UNSETTLED');
  check(!node.ardentScopeEnrollment || node.ardentScopeEnrollment.nodeFqdn === hostname, 'ENROLLMENT_UNSETTLED');
  check(await tx.node.count({ where: { hostname: { equals: hostname, mode: 'insensitive' }, status: { not: 'DECOMMISSIONED' } } }) === 1,
    'AMBIGUOUS_HOST');
  const server = node.agentServer;
  if (agentServerId !== null) {
    check(!isControlHostRecord(node) && server?.status === 'active' && server.directory === opsAgentDirectoryUrl() &&
      server.confirmedAt && server.confirmedAt.getTime() <= now &&
      now - server.confirmedAt.getTime() <= AGENT_SERVER_SNAPSHOT_MAX_AGE_MS &&
      isLinkOrigin(server.origin) && isLinkCa(server.ca) &&
      callbackOrigin(server.origin).origin === callbackOrigin(origin).origin, 'AGENT_LINK_MISMATCH');
  } else {
    const control = process.env['MAGNUS_HIVE_CONTROL_ORIGIN'];
    check(control && callbackOrigin(control).origin === callbackOrigin(origin).origin && isControlHostRecord(node),
      'OPS_HOST_MISMATCH');
  }
  await quiescent(tx, nodeId);
  const head = await tx.hiveNodeCallbackChange.findFirst({ where: { nodeId }, orderBy: { sequence: 'desc' } });
  const binding = hash([nodeId, keyId, agentServerId, hostname, origin, server?.directory, server?.ca]);
  const repeated = !!apply && head?.plan === apply && head.binding === binding && head.fromPort === from &&
    head.toPort === to && head.rollback === rollback && node.port === to && node.ipAddress === hostname;
  check(node.port === from || repeated, 'PORT_CHANGED');
  if (rollback && !repeated) check(head && !head.rollback && head.binding === binding &&
    head.fromPort === to && head.toPort === from, 'ROLLBACK_NOT_OWNED');
  const previous = head?.plan ?? null;
  const plan = repeated ? apply : hash(['hive-node-callback-v1', binding, node.ipAddress, from, to,
    rollback, previous, serverSigningKey().keyId]);
  check(!apply || plan === apply, 'PLAN_CHANGED');
  return { plan, previous, binding, verify: verify || repeated, target: {
    nodeId, keyId, hostname, address: node.ipAddress, port: to, publicKey: credential.publicKey,
  } satisfies Target };
}

export async function runCallback(change: Change, probe = probeCallback) {
  assertLiveExecution();
  check(process.env['MAGNUS_INSTALLATION_KIND'] === 'ops' && process.env['DATABASE_URL'] &&
    process.env['TLS_CERT_PATH'] && process.env['TLS_KEY_PATH'] && nodeAuthMode() === 'enforce', 'HIVE_OPS_REQUIRED');
  const { nodeId, keyId, origin, from, to, rollback, apply } = change;
  const db = getDb();
  const review = await db.$transaction(tx => authority(tx, change));
  await probe(review.target);
  // No network request under an inventory lock. Recheck every authority and
  // the audit head under the same locks as admission, key binding and linking.
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
    await lockSharedAdmission(tx);
    await lockResourceNode(tx, nodeId);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'node-credential:' + nodeId}, 0))`;
    await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${nodeId} FOR UPDATE`;
    if (change.agentServerId) await tx.$queryRaw`SELECT id FROM agent_servers WHERE id = ${change.agentServerId} FOR SHARE`;
    const locked = await authority(tx, change);
    check(locked.plan === review.plan, 'PLAN_CHANGED');
    const { plan, previous, binding } = locked;
    if (apply && !locked.verify) {
      const updated = await tx.node.updateMany({
        where: { id: nodeId, port: from, hostname: change.hostname, ipAddress: locked.target.address, agentServerId: change.agentServerId },
        data: { port: to, ipAddress: change.hostname },
      });
      check(updated.count === 1, 'PORT_CHANGED');
      await tx.hiveNodeCallbackChange.create({ data: { nodeId, actor: 'system:magnus-server-cli',
        plan, previous, binding, origin, fromPort: from, toPort: to, rollback } });
    }
    return { ok: true, mode: locked.verify ? 'verified' : apply ? 'applied' : 'preview',
      nodeId, keyId, from, to, origin, rollback, plan, verified: true };
  });
}

export async function commandCallback(args: readonly string[], out: (line: string) => void): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { out(usage); return 0; }
  try {
    out(JSON.stringify(await runCallback(callbackOptions(args))));
    return 0;
  } catch (error) {
    out(JSON.stringify({ ok: false, error: error instanceof CallbackRefusal ? error.message : 'CALLBACK_VERIFICATION_FAILED' }));
    return 1;
  } finally {
    await disconnectDb();
  }
}
