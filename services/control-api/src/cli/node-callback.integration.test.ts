import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestOptions, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDb, getDb } from '../db/index.js';
import { generateSigningKey } from '../security/node-request-auth.js';
import { allowServerKeyCreation, serverSigningKey } from '../services/node-server-key.js';
import { commandNodeAuth } from './node-auth.js';
import { prismaCliPath } from './migrations.js';
import { callbackOptions, runCallback } from './node-callback.js';
import { probeCallback } from './node-callback-probe.js';

// Change only the socket destination and test CA. Keep real TLS name checks,
// signed requests, agent ledger responses, server verification and SQL.
const network = vi.hoisted(() => ({ port: 0, ca: '', calls: 0, redirect: false, corrupt: false, rejectCert: false }));
vi.mock('node:dns/promises', async original => ({ ...await original<object>(),
  lookup: async () => [{ address: '192.0.2.54', family: 4 }] }));
vi.mock('node:https', async original => {
  const https = await original<typeof import('node:https')>();
  return { ...https, request: (opts: RequestOptions, fn: Parameters<typeof https.request>[2]) => {
    expect(opts.hostname).toBe('192.0.2.54');
    expect(opts.rejectUnauthorized).toBe(true);
    expect(opts.method).toBe('GET');
    expect(opts.path).toMatch(/^\/api\/v1\/commands\/receipts\/callback-[a-f0-9-]+\/trace\?nonce=[a-f0-9-]+&resourceKey=node%3A/);
    for (const key of ['authorization', 'x-node-token', 'cookie', 'x-api-secret']) expect(opts.headers).not.toHaveProperty(key);
    return https.request({ ...opts, hostname: '127.0.0.1', port: network.port,
      ...(!network.rejectCert ? { ca: network.ca } : {}) }, fn);
  } };
});

describe.skipIf(!process.env['TEST_DATABASE_URL'])('Hive callback transition on migrated PostgreSQL', () => {
  const prefix = 'callback-' + randomUUID().slice(0, 8);
  const directory = 'https://identity.example.com/api/v1';
  const hostname = prefix + '.example.com';
  const origin = 'https://' + hostname + ':18444';
  const nodeId = prefix + '-node';
  const agentServerId = prefix + '-server';
  const key = generateSigningKey();
  const where = { id: nodeId };
  const args = ['--node', nodeId, '--key-id', key.keyId, '--agent-server', agentServerId, '--origin', origin];
  const forward = [...args, '--from', '4100', '--to', '18444'];
  const reverse = [...args, '--from', '18444', '--to', '4100', '--rollback'];
  const run = (input: string[]) => runCallback(callbackOptions(input));
  const record = () => getDb().node.findUniqueOrThrow({ where });
  let root: string;
  let server: Server;
  // Shared-resource reservations have no node owner and other suites deliberately
  // leave them held. Preserve those records and the production admission checks.
  const database = 'magnus_ideas_callback_' + randomUUID().replaceAll('-', '');
  let created = false;
  async function adminQuery(sql: string) {
    const client = new pg.Client({ connectionString: process.env['TEST_DATABASE_URL']! });
    await client.connect();
    try { await client.query(sql); } finally { await client.end(); }
  }

  beforeAll(async () => {
    const target = new URL(process.env['TEST_DATABASE_URL']!);
    if (!target.pathname.startsWith('/magnus_ideas_')) throw Error('Disposable database required');
    await adminQuery(`CREATE DATABASE "${database}"`);
    created = true;
    target.pathname = '/' + database;
    const url = target.href;
    vi.stubEnv('DATABASE_URL', url);
    vi.stubEnv('MAGNUS_MIGRATE_DATABASE_URL', url);
    execFileSync(process.execPath, [prismaCliPath(), 'migrate', 'deploy'], { timeout: 60_000, stdio: 'pipe' });
    root = mkdtempSync(join(tmpdir(), 'magnus-callback-'));
    const tls = join(root, 'cert.pem'), privateKey = join(root, 'key.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + hostname,
      '-addext', 'subjectAltName=DNS:' + hostname, '-keyout', privateKey, '-out', tls], { stdio: 'ignore' });
    network.ca = readFileSync(tls, 'utf8');
    for (const [name, value] of Object.entries({ AGENT_INSTALL_DIR: join(root, 'agent'),
      HOST_FQDN: hostname, ENABLE_NODE_MANAGEMENT: 'true', NODE_AUTH_MODE: 'enforce',
      TLS_CERT_PATH: tls, TLS_KEY_PATH: privateKey, MAGNUS_AGENT_PRIVILEGED: 'false',
      MAGNUS_INSTALLATION_KIND: 'ops', MAGNUS_AGENT_DIRECTORY_URL: directory,
      NODE_AUTH_SERVER_KEY_PATH: join(root, 'server/signing-key.json') })) vi.stubEnv(name, value);
    allowServerKeyCreation();
    const signing = serverSigningKey();
    const identity = await import('../../../../packages/agent/src/security/node-identity.js');
    identity.replaceNodeIdentity(key.privateKeyPem, { version: 1, nodeId, keyId: key.keyId,
      serverKeys: [{ keyId: signing.keyId, publicKey: signing.publicKey }], origin: 'enrollment-token',
      boundAt: new Date().toISOString(), serverEvidence: true });
    const app = await (await import('../../../../packages/agent/src/server.js')).createApp();
    server = createServer({ key: readFileSync(privateKey), cert: network.ca }, async (req, res) => {
      network.calls++;
      if (network.redirect) {
        res.writeHead(302, { location: 'https://other.example.com' }); res.end(); return;
      }
      const answer = await app.request('https://' + req.headers.host + req.url, { headers: req.headers as Record<string, string> });
      const body = await answer.json();
      if (network.corrupt && body.data) body.data.ledgerExists = !body.data.ledgerExists;
      res.writeHead(answer.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No fixture port');
    network.port = address.port;

    await getDb().agentServer.create({ data: { id: agentServerId, directory, status: 'active',
      origin, ca: network.ca, products: [], confirmedAt: new Date() } });
    await getDb().node.create({ data: { id: nodeId, name: nodeId, hostname, ipAddress: '192.0.2.54', port: 4100,
      token: randomUUID(), status: 'ONLINE', os: 'linux', arch: 'x64', agentServerId, lastHeartbeatAt: new Date(),
      agent: { create: { status: 'RUNNING', version: '5.0.0' } }, credentials: { create: {
        publicKey: key.publicKey, keyId: key.keyId, boundFqdn: hostname, status: 'ACTIVE',
        origin: 'ENROLLMENT_TOKEN', evidenceSigning: true, lastUsedAt: new Date(),
      } } } });
  }, 90_000);

  afterAll(async () => {
    try {
      if (server) await new Promise<void>(resolve => server.close(() => resolve()));
      await disconnectDb();
      if (created) await adminQuery(`DROP DATABASE "${database}" WITH (FORCE)`);
    } finally {
      if (root) rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it('refuses stale, foreign or in-flight identity and invalid approval before any request', async () => {
    const db = getDb();
    await expect(run([...forward, '--apply', 'a'.repeat(64)])).rejects.toThrow('PLAN_CHANGED');
    await expect(run(forward.map(x => x === agentServerId ? 'another' : x))).rejects.toThrow('NODE_BINDING_MISMATCH');
    await expect(run(forward.map(x => x === key.keyId ? 'b'.repeat(64) : x))).rejects.toThrow('NODE_KEY_MISMATCH');
    await db.agentServer.update({ where: { id: agentServerId }, data: { confirmedAt: new Date(0) } });
    await expect(run(forward)).rejects.toThrow('AGENT_LINK_MISMATCH');
    await db.agentServer.update({ where: { id: agentServerId }, data: { confirmedAt: new Date() } });
    await db.agentServer.update({ where: { id: agentServerId }, data: { status: 'suspended' } });
    await expect(run(forward)).rejects.toThrow('AGENT_LINK_MISMATCH');
    await db.agentServer.update({ where: { id: agentServerId }, data: { status: 'active' } });
    await db.nodeCredential.update({ where: { keyId: key.keyId }, data: { status: 'REVOKED' } });
    await expect(run(forward)).rejects.toThrow('NODE_KEY_MISMATCH');
    await db.nodeCredential.update({ where: { keyId: key.keyId }, data: { status: 'ACTIVE' } });
    await db.node.update({ where, data: { lastHeartbeatAt: new Date(0) } });
    await expect(run(forward)).rejects.toThrow('FRESH_SIGNED_HEARTBEAT_REQUIRED');
    await db.node.update({ where, data: { lastHeartbeatAt: new Date() } });
    await db.commandResourceLease.create({ data: { id: randomUUID(), nodeId, resourceKey: 'node:' + nodeId,
      commandId: randomUUID(), ownerActor: 'fixture', requestSha256: 'b'.repeat(64), coordinationJson: '{}',
      state: 'unknown', deadline: new Date(0) } });
    await expect(run(forward)).rejects.toThrow('NODE_WORK_UNSETTLED');
    await db.commandResourceLease.deleteMany({ where: { nodeId } });
    await db.admissionFence.create({ data: { nodeId, nodeFqdn: hostname, releaseId: randomUUID() } });
    await expect(run(forward)).rejects.toThrow('NODE_WORK_UNSETTLED');
    await db.admissionFence.delete({ where: { nodeId } });
    expect(network.calls).toBe(0);
  });

  it('refuses redirect, bad TLS and tampered signed evidence without changing the port', async () => {
    network.redirect = true;
    await expect(run(forward)).rejects.toThrow('CALLBACK_UNAVAILABLE');
    network.redirect = false;
    expect(network.calls).toBe(1);
    network.rejectCert = true;
    await expect(run(forward)).rejects.toThrow('CALLBACK_UNAVAILABLE');
    network.rejectCert = false;
    network.corrupt = true;
    await expect(run(forward)).rejects.toThrow('AGENT_SIGNATURE_INVALID');
    network.corrupt = false;
    expect((await record()).port).toBe(4100);
  });

  it('detects admission and port drift during a probe before committing', async () => {
    const db = getDb();
    const { plan } = await run(forward);
    const apply = callbackOptions([...forward, '--apply', plan]);
    await expect(runCallback(apply, async target => {
      await probeCallback(target);
      await db.admissionFence.create({ data: { nodeId, nodeFqdn: hostname, releaseId: randomUUID() } });
    })).rejects.toThrow('NODE_WORK_UNSETTLED');
    await db.admissionFence.delete({ where: { nodeId } });
    await expect(runCallback(apply, async target => {
      await probeCallback(target);
      await db.node.update({ where, data: { port: 18444 } });
    })).rejects.toThrow('PORT_CHANGED');
    await expect(run(reverse)).rejects.toThrow('ROLLBACK_NOT_OWNED');
    await db.node.update({ where, data: { port: 4100 } });
    expect(await db.hiveNodeCallbackChange.count({ where: { nodeId } })).toBe(0);
  });

  it('moves only the linked callback once, rechecks retries, and requires exact rollback provenance', async () => {
    const before = await record();
    const review = await run(forward);
    expect(review.mode).toBe('preview');
    expect(await record()).toEqual(before);
    const apply = [...forward, '--apply', review.plan];
    expect((await run(apply)).mode).toBe('applied');
    expect((await run(apply)).mode).toBe('verified');
    expect(await record()).toMatchObject({ agentServerId, hostname, ipAddress: hostname, port: 18444 });
    const output: string[] = [];
    expect(await commandNodeAuth(['callback', ...args, '--from', '18444', '--to', '18444'], line => output.push(line))).toBe(0);
    expect(JSON.parse(output[0]!)).toMatchObject({ ok: true, mode: 'verified', nodeId, keyId: key.keyId, origin,
      from: 18444, to: 18444, rollback: false, verified: true, plan: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const rollback = await run(reverse);
    await expect(run([...reverse, '--apply', review.plan])).rejects.toThrow('PLAN_CHANGED');
    expect((await run([...reverse, '--apply', rollback.plan])).mode).toBe('applied');
    expect((await record()).port).toBe(4100);
    await expect(run(apply)).rejects.toThrow('PLAN_CHANGED');
    const entries = await getDb().hiveNodeCallbackChange.findMany({ where: { nodeId }, orderBy: { sequence: 'asc' } });
    expect(entries).toMatchObject([{ plan: review.plan, previous: null }, { plan: rollback.plan, previous: review.plan }]);
  });

  it('requires the server-configured authority for a local Ops callback on 443', async () => {
    await getDb().node.update({ where, data: { agentServerId: null } });
    const ops = ['--node', nodeId, '--key-id', key.keyId, '--control-host', '--origin', 'https://' + hostname,
      '--from', '4100', '--to', '443'];
    vi.stubEnv('MAGNUS_HIVE_CONTROL_ORIGIN', 'https://different.example.com');
    await expect(run(ops)).rejects.toThrow('OPS_HOST_MISMATCH');
    vi.stubEnv('MAGNUS_HIVE_CONTROL_ORIGIN', 'https://' + hostname);
    const review = await run(ops);
    expect((await run([...ops, '--apply', review.plan])).mode).toBe('applied');
    expect((await record()).port).toBe(443);
  });

  it('allows unrelated node work but holds a switch during a global shared reservation', async () => {
    const db = getDb();
    const other = prefix + '-other';
    const actor = 'service:callback-fixture';
    await db.node.create({ data: { id: other, name: other, hostname: other + '.example.com', ipAddress: '192.0.2.55',
      token: randomUUID(), status: 'ONLINE', os: 'linux', arch: 'x64' } });
    await db.commandResourceLease.create({ data: { id: randomUUID(), nodeId: other, resourceKey: 'node:' + other,
      commandId: randomUUID(), ownerActor: actor, requestSha256: 'b'.repeat(64), coordinationJson: '{}',
      state: 'unknown', deadline: new Date(0) } });
    vi.stubEnv('MAGNUS_HIVE_CONTROL_ORIGIN', 'https://' + hostname);
    await db.node.update({ where, data: { agentServerId: null, port: 4100 } });
    const ops = ['--node', nodeId, '--key-id', key.keyId, '--control-host', '--origin', 'https://' + hostname,
      '--from', '4100', '--to', '443'];
    const review = await run(ops);
    expect(review.mode).toBe('preview');

    const { reserveSharedResources } = await import('../services/shared-resource-leases.js');
    const { sharedResourceMissionSigningPayload } = await import('../schemas/shared-resource-lease.js');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const issuedAt = Math.floor(Date.now() / 1000);
    const authority = { issuer: 'fixture', keyId: 'fixture-key', issuedAt, expiresAt: issuedAt + 60 };
    vi.stubEnv('SHARED_RESOURCE_MISSION_TRUST_JSON', JSON.stringify([{
      issuer: authority.issuer, keyId: authority.keyId, ownerActors: [actor], callerKinds: ['direct'],
      publicKeySpkiB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    }]));
    const reservation = { version: 1 as const, resourceKeys: ['repo:fixture/project'], missionRootId: prefix,
      missionRevision: 1, taskId: prefix, operationId: randomUUID(), requestSha256: 'f'.repeat(64),
      actionClass: 'observe' as const, deadline: issuedAt + 60, caller: { kind: 'direct' as const } };
    const signature = sign(null, sharedResourceMissionSigningPayload({ reservation, ownerActor: actor, authority }), privateKey);
    await reserveSharedResources({ ...reservation, missionAssertion: { ...authority, signature: signature.toString('base64') } }, actor);
    await expect(run([...ops, '--apply', review.plan])).rejects.toThrow('NODE_WORK_UNSETTLED');
    expect((await record()).port).toBe(4100);
  });
});
