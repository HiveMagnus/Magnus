import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import { commandAbsenceSigningPayload } from '../security/command-result-signature.js';
import { readEvidenceSignature, verifyNodeEvidence } from '../security/node-evidence.js';
import { agentAuthHeaders } from '../services/node-agent-auth.js';
import { nodeEvidencePolicy } from '../services/node-evidence-policy.js';
import { verifyAgentCertificateHostname } from '../utils/node-url.js';

export class CallbackRefusal extends Error {}
export function requireCallback(condition: unknown, code: string): asserts condition {
  if (!condition) throw new CallbackRefusal(code);
}

export interface Target {
  nodeId: string;
  keyId: string;
  hostname: string;
  address: string;
  port: number;
  publicKey: string;
}

const denied = new BlockList();
for (const [net, prefix] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 3]] as const)
  denied.addSubnet(net, prefix);
for (const [net, prefix] of [['::', 96], ['fe80::', 10], ['ff00::', 8]] as const)
  denied.addSubnet(net, prefix, 'ipv6');

/** Check every answer, then connect only to the checked addresses. Never follow a redirect. */
export function callbackAddresses(target: Target, records: readonly string[]): string[] {
  const addresses = [...new Set(records)].sort();
  requireCallback(addresses.length && addresses.length <= 8, 'DNS_UNAVAILABLE');
  for (const address of addresses) {
    requireCallback(isIP(address) && !address.includes('%') && !address.toLowerCase().startsWith('::ffff:') && !denied.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6'),
      'UNSAFE_ADDRESS');
  }
  if (target.address !== target.hostname) {
    requireCallback(isIP(target.address) && verifyAgentCertificateHostname(target.hostname, target.address, addresses), 'ADDRESS_CHANGED');
  }
  return addresses;
}

const challengeAnswer = z.object({
  success: z.literal(true),
  data: z.object({
    commandId: z.string(), nodeFqdn: z.string(), nonce: z.string(), ledgerExists: z.boolean(),
    receipt: z.literal(false), activeLock: z.literal(false), resourceKey: z.string(),
    fenceHighWater: z.string().nullable(), markerState: z.enum(['absent', 'present']),
    markerNodeId: z.string().nullable(), admissionFailedFence: z.null(), nodeSignature: z.unknown(),
  }),
});

/** The agent signs this read-only response even when no command has ever run. */
export async function verifyCallbackProof(target: Target, id: string, nonce: string, body: unknown): Promise<void> {
  const parsed = challengeAnswer.safeParse(body);
  requireCallback(parsed.success, 'INVALID_AGENT_RESPONSE');
  const answer = parsed.data.data;
  const signature = readEvidenceSignature(answer.nodeSignature);
  requireCallback(signature && signature !== 'MALFORMED' && signature.keyId === target.keyId &&
    answer.commandId === id && answer.nonce === nonce && answer.nodeFqdn === target.hostname &&
    answer.resourceKey === 'node:' + target.nodeId &&
    answer.markerNodeId === (answer.markerState === 'present' ? target.nodeId : null), 'AGENT_IDENTITY_MISMATCH');
  const payload = commandAbsenceSigningPayload(answer);
  // A preview must not append a refusal to a running server's audit file. Reject
  // malformed evidence locally before applying the normal current-key policy.
  requireCallback(verifyNodeEvidence('command-absence', {
    signature, publicKey: target.publicKey, expectedNodeId: target.nodeId, payload,
  }).ok && (await nodeEvidencePolicy(target.nodeId)).verify('command-absence', payload, signature, () => false),
  'AGENT_SIGNATURE_INVALID');
}

async function probeAddress(target: Target, address: string): Promise<void> {
  const id = 'callback-' + randomUUID();
  const nonce = randomUUID();
  const url = new URL(`https://${target.hostname}:${target.port}/api/v1/commands/receipts/${id}/trace`);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('resourceKey', 'node:' + target.nodeId);
  const headers = agentAuthHeaders({ nodeId: target.nodeId }, 'GET', url);
  requireCallback(headers['x-magnus-signature'] && !headers['x-node-token'], 'NODE_SIGNATURE_REQUIRED');
  const body = await new Promise<unknown>((resolve, reject) => {
    // As with normal callbacks, require the server's configured TLS trust. The
    // TLS name and Host header are the approved DNS identity, never an IP alias.
    const req = request({
      method: 'GET', hostname: address, port: target.port, servername: target.hostname,
      path: url.pathname + url.search, agent: false, rejectUnauthorized: true,
      headers: { ...headers, host: url.host, accept: 'application/json' }, signal: AbortSignal.timeout(5000),
    }, res => {
      const fail = () => { res.destroy(); reject(new CallbackRefusal('CALLBACK_UNAVAILABLE')); };
      if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('application/json')) return fail();
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16_384) return fail();
        chunks.push(chunk);
      });
      res.once('error', fail);
      res.once('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { fail(); }
      });
    });
    req.once('error', () => reject(new CallbackRefusal('CALLBACK_UNAVAILABLE')));
    req.end();
  });
  await verifyCallbackProof(target, id, nonce, body);
}

export async function probeCallback(target: Target): Promise<void> {
  const records = await lookup(target.hostname, { all: true });
  const addresses = callbackAddresses(target, records.map(record => record.address));
  await Promise.all(addresses.map(address => probeAddress(target, address)));
}
