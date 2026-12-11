import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInstallationDirectory } from '@hivemagnus/hive-common/link';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDb, getDb } from '../db/index.js';
import { linkedAgentProduct, refreshAgentServerDirectory } from './agent-server-directory.js';
import { prepareArdentHiveMem, requireNodeArdentHiveMemSettings } from './ardent-hivemem.js';
import { assertArdentProfileHost } from './control-host-reach.js';
import { nodeCredentialStore } from './node-credential-store.js';

describe.skipIf(!process.env['TEST_DATABASE_URL'])('Agent server directory on migrated PostgreSQL', () => {
  const prefix = 'agents-' + randomUUID().slice(0, 12);
  const source = 'https://identity.example.com/api/v1/' + prefix;
  const first = { id: prefix + '-a', status: 'active', origin: 'https://first.example.com', products: ['hivemem'], linkProtocol: 1 };
  const second = { id: prefix + '-b', status: 'active', origin: 'https://second.example.com', products: ['hiveskills'], linkProtocol: 1 };
  const host = { id: prefix + '-node', name: prefix + '-node', hostname: 'node.example.com', ipAddress: '192.0.2.50',
    token: randomUUID(), os: 'linux', arch: 'x64', agentServerId: first.id, metadata: '{"managedControlHost":true}' };
  const enrollHost = { ...host, id: prefix + '-enroll', name: prefix + '-enroll', hostname: 'enroll.example.com',
    ipAddress: '192.0.2.52', token: randomUUID(), agentServerId: null, metadata: '{}' };
  const targetHost = { ...enrollHost, id: prefix + '-target', name: prefix + '-target', hostname: 'target.example.com',
    ipAddress: '192.0.2.53', token: randomUUID(), agentServerId: first.id };

  beforeAll(() => {
    const url = process.env['TEST_DATABASE_URL']!;
    if (!new URL(url).pathname.startsWith('/magnus_ideas')) throw new Error('Disposable magnus_ideas database required');
    vi.stubEnv('DATABASE_URL', url);
  });

  afterAll(async () => {
    const db = getDb();
    await db.node.deleteMany({ where: { id: { in: [host.id, enrollHost.id, targetHost.id] } } });
    await db.agentServer.deleteMany({ where: { id: { in: [first.id, second.id] } } });
    await disconnectDb();
    vi.unstubAllEnvs();
  });

  it('uses a bound Agent server CA and audience for product enrollment', async () => {
    const work = mkdtempSync(join(tmpdir(), 'magnus-agent-product-'));
    const key = join(work, 'key.pem'), certificate = join(work, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', certificate], { stdio: 'ignore' });
    const ca = readFileSync(certificate, 'utf8');
    const inbound = vi.fn();
    const service = createServer({ key: readFileSync(key), cert: ca }, (req, response) => {
      inbound(req.url, req.headers.authorization);
      req.resume();
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ workspace_id: 'ardent-agents' }));
    });
    try {
      await new Promise<void>(resolve => { service.listen(0, resolve); });
      const address = service.address() as { port: number };
      const agentOrigin = `https://localhost:${address.port}`;
      vi.stubEnv('MAGNUS_INSTALLATION_KIND', 'ops');
      vi.stubEnv('MAGNUS_AGENT_DIRECTORY_URL', source);
      vi.stubEnv('MAGNUS_ARDENT_HIVEMEM_CLIENT_ID', 'fixture-magnus');
      vi.stubEnv('MAGNUS_ARDENT_HIVEMEM_CLIENT_SECRET', 'fixture-service-credential-for-enrollment');
      vi.stubEnv('MAGNUS_ARDENT_HIVEMEM_TOKEN_URL', 'https://identity.example.com/api/v1/oauth/token');
      vi.stubEnv('MAGNUS_ARDENT_HIVEMEM_URL', 'https://old.example.com/memory');
      await refreshAgentServerDirectory(source, { list: async () => [{ ...first, origin: agentOrigin, ca }, second] });
      const db = getDb();
      await db.node.create({ data: targetHost });
      const settings = await requireNodeArdentHiveMemSettings(targetHost.id);
      expect(settings).toMatchObject({ ca, agentServerId: first.id, apiUrl: agentOrigin + '/memory/',
        auth: { audience: 'hivemem@' + first.id } });
      const askOps = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
        expect(url).toEqual('https://identity.example.com/api/v1/oauth/token');
        expect(new URLSearchParams(String(init?.body)).get('audience')).toBe('hivemem@' + first.id);
        return Response.json({ access_token: 'fixture-scoped-product-token', expires_in: 900, token_type: 'Bearer' });
      });
      await prepareArdentHiveMem(settings, askOps);
      expect(inbound).toHaveBeenCalledExactlyOnceWith('/memory/v1/workspaces', 'Bearer fixture-scoped-product-token');
      await expect(linkedAgentProduct(targetHost.id, 'hiveskills')).rejects.toMatchObject({ code: 'AGENT_PRODUCT_UNAVAILABLE' });
      await refreshAgentServerDirectory(source, { list: async () => [{ ...first, origin: agentOrigin, ca, status: 'suspended' }] });
      await expect(requireNodeArdentHiveMemSettings(targetHost.id)).rejects.toMatchObject({ code: 'AGENT_SERVER_UNAVAILABLE' });
    } finally {
      await new Promise<void>(resolve => { service.close(() => resolve()); });
      rmSync(work, { recursive: true, force: true });
      vi.stubEnv('MAGNUS_INSTALLATION_KIND', undefined);
    }
  });

  it('binds the enrollment key and Agent server together, with no reassignment or use after suspension', async () => {
    const db = getDb();
    vi.stubEnv('MAGNUS_INSTALLATION_KIND', 'ops');
    vi.stubEnv('MAGNUS_AGENT_DIRECTORY_URL', source);
    await refreshAgentServerDirectory(source, { list: async () => [first, second] });
    await db.node.create({ data: enrollHost });
    const token = { nodeId: enrollHost.id, tokenSha256: '1'.repeat(64), expiresAt: new Date(Date.now() + 60_000), createdBy: 'admin' };
    const request = { tokenSha256: token.tokenSha256, keyId: '2'.repeat(64), publicKey: 'fixture-ed25519-public-key',
      boundFqdn: enrollHost.hostname, now: new Date() };

    expect(await nodeCredentialStore.createEnrollmentToken({ ...token, agentServerId: first.id })).toBe(first.id);
    expect((await db.node.findUniqueOrThrow({ where: { id: enrollHost.id } })).agentServerId).toBeNull();
    await refreshAgentServerDirectory(source, { list: async () => [{ ...first, status: 'suspended' }, second] });
    await expect(nodeCredentialStore.bindWithToken(request)).rejects.toMatchObject({ code: 'AGENT_SERVER_UNAVAILABLE' });
    expect((await db.nodeEnrollmentToken.findUniqueOrThrow({ where: { tokenSha256: token.tokenSha256 } })).usedAt).toBeNull();
    expect(await db.nodeCredential.count({ where: { nodeId: enrollHost.id } })).toBe(0);

    await refreshAgentServerDirectory(source, { list: async () => [first, second] });
    expect(await nodeCredentialStore.bindWithToken(request)).toMatchObject({ outcome: 'bound', nodeId: enrollHost.id });
    expect(await nodeCredentialStore.bindWithToken(request)).toMatchObject({ outcome: 'same' });
    expect((await db.node.findUniqueOrThrow({ where: { id: enrollHost.id } })).agentServerId).toBe(first.id);
    await expect(nodeCredentialStore.createEnrollmentToken({ ...token, tokenSha256: '3'.repeat(64), agentServerId: second.id }))
      .rejects.toMatchObject({ code: 'AGENT_SERVER_BINDING_CONFLICT' });
    expect(await nodeCredentialStore.createEnrollmentToken({ ...token, tokenSha256: '4'.repeat(64) })).toBe(first.id);

    await db.agentServer.update({ where: { id: first.id }, data: { confirmedAt: new Date(Date.now() - 4 * 60_000) } });
    await expect(nodeCredentialStore.bindWithToken({ ...request, tokenSha256: '4'.repeat(64), keyId: '5'.repeat(64), now: new Date() }))
      .rejects.toMatchObject({ code: 'AGENT_SERVER_UNAVAILABLE' });
    expect(await db.nodeCredential.findFirst({ where: { nodeId: enrollHost.id, status: 'ACTIVE' } })).toMatchObject({ keyId: request.keyId });
  });

  it('commits complete pages, preserves a bound node on omission and leaves state alone on a failed page', async () => {
    let failSecondPage = false;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-directory-token');
      const hasCursor = new URL(String(input)).searchParams.has('cursor');
      if (hasCursor && failSecondPage) return Response.json({ error: 'Directory unavailable' }, { status: 503 });
      return hasCursor
        ? Response.json({ data: [second], nextCursor: null })
        : Response.json({ data: [failSecondPage ? { ...first, status: 'suspended' } : first], nextCursor: first.id });
    });
    const directory = createInstallationDirectory({ baseUrl: source, token: 'fixture-directory-token', fetch });
    const db = getDb();
    await refreshAgentServerDirectory(source, directory);
    expect(await db.agentServer.count({ where: { directory: source, confirmedAt: { not: null } } })).toBe(2);
    await db.node.create({ data: host });
    failSecondPage = true;
    await expect(refreshAgentServerDirectory(source, directory)).rejects.toThrow();
    expect((await db.agentServer.findUniqueOrThrow({ where: { id: first.id } })).status).toBe('active');
    await refreshAgentServerDirectory(source, { list: async () => [{ ...second, status: 'suspended' }] });
    expect(await db.agentServer.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ confirmedAt: null });
    expect(await db.node.findUniqueOrThrow({ where: { id: host.id } })).toMatchObject({ agentServerId: first.id });
    await expect(db.agentServer.delete({ where: { id: first.id } })).rejects.toMatchObject({ code: 'P2003' });
    // A new directory cannot silently take over an existing server ID (and its node bindings).
    await expect(refreshAgentServerDirectory('https://other-identity.example.com/api/v1', { list: async () => [first] })).rejects.toThrow();
    expect(await db.agentServer.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ directory: source, confirmedAt: null });

    vi.stubEnv('MAGNUS_INSTALLATION_KIND', 'ops');
    await expect(assertArdentProfileHost(host.id)).rejects.toMatchObject({ code: 'OPS_PROFILE_FORBIDDEN' });
    vi.stubEnv('MAGNUS_INSTALLATION_KIND', undefined);
    await expect(assertArdentProfileHost(host.id)).resolves.toBeUndefined();
  });
});
