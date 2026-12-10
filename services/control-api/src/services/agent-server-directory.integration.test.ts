import { randomUUID } from 'node:crypto';
import { createInstallationDirectory } from '@hivemagnus/hive-common/link';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDb, getDb } from '../db/index.js';
import { refreshAgentServerDirectory } from './agent-server-directory.js';
import { assertArdentProfileHost } from './control-host-reach.js';

describe.skipIf(!process.env['TEST_DATABASE_URL'])('Agent server directory on migrated PostgreSQL', () => {
  const prefix = 'agents-' + randomUUID().slice(0, 12);
  const source = 'https://identity.example.com/api/v1/' + prefix;
  const first = { id: prefix + '-a', status: 'active', origin: 'https://first.example.com', products: ['hivemem'], linkProtocol: 1 };
  const second = { id: prefix + '-b', status: 'active', origin: 'https://second.example.com', products: ['hiveskills'], linkProtocol: 1 };
  const host = { id: prefix + '-node', name: prefix + '-node', hostname: 'node.example.com', ipAddress: '192.0.2.50',
    token: randomUUID(), os: 'linux', arch: 'x64', agentServerId: first.id, metadata: '{"managedControlHost":true}' };

  beforeAll(() => {
    const url = process.env['TEST_DATABASE_URL']!;
    if (!new URL(url).pathname.startsWith('/magnus_ideas')) throw new Error('Disposable magnus_ideas database required');
    vi.stubEnv('DATABASE_URL', url);
  });

  afterAll(async () => {
    const db = getDb();
    await db.node.deleteMany({ where: { id: host.id } });
    await db.agentServer.deleteMany({ where: { id: { in: [first.id, second.id] } } });
    await disconnectDb();
    vi.unstubAllEnvs();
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
