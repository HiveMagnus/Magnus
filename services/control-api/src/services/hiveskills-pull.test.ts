import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ServiceTokenProvider } from '@hivemagnus/hive-common/oathweave';

const fixture = vi.hoisted(() => ({
  links: vi.fn(), binding: vi.fn(), fetch: vi.fn(), node: vi.fn(), command: vi.fn(), lease: vi.fn(),
  sync: vi.fn(), receipt: vi.fn(), audit: vi.fn(), posture: vi.fn(),
}));
vi.mock('./agent-server-directory.js', () => ({ activeLinkedProducts: fixture.links, linkedAgentProduct: fixture.binding }));
vi.mock('@hivemagnus/hive-common/registry', async (original) => ({
  ...await original<typeof import('@hivemagnus/hive-common/registry')>(),
  createCaFetch: ({ ca }: { ca: string }) => (url: URL, init: RequestInit) => fixture.fetch(ca, url, init),
}));
vi.mock('../db/index.js', () => ({ getDb: () => ({
  node: { findUnique: fixture.node }, remoteCommand: { findUnique: fixture.command },
  commandResourceLease: { findUnique: fixture.lease, count: async () => 0 },
  resourceEnrollment: { findUnique: async () => ({ state: 'enrolled', nodeFqdn: 'node.example.com' }) },
}) }));
vi.mock('../sdk/node-api-client.js', () => ({ NodeApiClient: class {
  syncHiveSkills = fixture.sync;
  getCommandReceipt = fixture.receipt;
  hiveSkillsTargetPosture = fixture.posture;
} }));
vi.mock('./audit-service.js', () => ({ logAuditEvent: fixture.audit }));

const { pollLinkedHiveSkills } = await import('./hiveskills-pull.js');
const { skillsCommandId } = await import('./hiveskills-executor.js');
const first = { id: 'agent-first', origin: 'https://first.example.com', ca: 'fixture-first-ca', audience: 'hiveskills@agent-first' };
const second = { id: 'agent-second', origin: 'https://second.example.com', ca: 'fixture-second-ca', audience: 'hiveskills@agent-second' };
const registry = (nodeId: string) => ({ targets: { 'fixture-target': { nodeId, agentTarget: 'native-target' } } });
const manifest = { schemaVersion: 1, channel: 'stable', skills: [{ slug: 'fixture-skill', name: 'Fixture Skill',
  version: '1.0.0', sha256: 'a'.repeat(64), compatibility: { minHermesVersion: null, maxHermesVersion: null },
  archiveUrl: 'https://first.example.com/v1/skills/fixture-skill/releases/1.0.0/archive' }] };
const makeOffer = () => ({ id: randomUUID(), kind: 'dispatch', leaseId: randomUUID(),
  leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(), attempt: 1, magnusJobId: null as string | null,
  manifest, target: 'fixture-target', approvedBy: 'fixture-operator',
  publicationSha256: createHash('sha256').update(JSON.stringify(manifest)).digest('hex') });
const auth = (audience: string): ServiceTokenProvider => ({
  invalidate: vi.fn(), token: async () => 'fixture-token-for-' + audience,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('MAGNUS_HIVESKILLS_DEPLOYMENTS_JSON', JSON.stringify({ [first.id]: registry('node-1'), [second.id]: registry('node-2') }));
  fixture.node.mockImplementation(async ({ where }) => ({ id: where.id, hostname: 'node.example.com', ipAddress: '192.0.2.10',
    port: 4400, status: 'ONLINE', lastHeartbeatAt: new Date() }));
  fixture.binding.mockImplementation(async (nodeId) => nodeId === 'node-1' ? first : second);
  fixture.sync.mockResolvedValue({ response: { success: true }, evidence: { commandSha256: 'b'.repeat(64) } });
  fixture.posture.mockResolvedValue({ success: false });
});
afterEach(() => vi.unstubAllEnvs());

it('runs the exact lease on the node of its linked registry and refuses a second server targeting that same node', async () => {
  const trustedOffer = makeOffer();
  const wrongOffer = makeOffer();
  const results = new Map<string, Record<string, unknown>>();
  vi.stubEnv('MAGNUS_HIVESKILLS_DEPLOYMENTS_JSON', JSON.stringify({ [first.id]: registry('node-1'), [second.id]: registry('node-1') }));
  fixture.links.mockResolvedValue([first, second]);
  fixture.fetch.mockImplementation(async (ca: string, url: URL, init: RequestInit) => {
    const link = url.origin === first.origin ? first : second;
    expect(ca).toBe(link.ca);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-token-for-' + link.audience);
    if (url.pathname.endsWith('/pending')) return Response.json(link === first ? trustedOffer : wrongOffer);
    if (url.pathname.endsWith('/result')) results.set(link.id, JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  });

  await pollLinkedHiveSkills(auth, new AbortController().signal);
  expect(fixture.links).toHaveBeenCalledWith('hiveskills', [first.id, second.id]);
  expect(fixture.sync).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ registryId: first.id, manifest,
    publicationSha256: trustedOffer.publicationSha256 }), skillsCommandId(first.id, trustedOffer.id));
  expect(results.get(first.id)).toMatchObject({ status: 'completed', leaseId: trustedOffer.leaseId });
  expect(results.get(second.id)).toMatchObject({ status: 'unknown', leaseId: wrongOffer.leaseId });
  expect(fixture.fetch.mock.calls.filter(([, url, init]) => url.origin === first.origin && init.method === 'PUT')).toHaveLength(1);
  expect(fixture.fetch.mock.calls.filter(([, url, init]) => url.origin === second.origin && init.method === 'PUT')).toHaveLength(0);
});

it('reconciles a prior admission without replay and leaves an expired lease alone', async () => {
  const offer = makeOffer();
  const jobId = skillsCommandId(first.id, offer.id);
  fixture.links.mockResolvedValue([first]);
  fixture.command.mockResolvedValue({ nodeId: 'node-1', createdBy: 'service:hiveskills:' + first.id });
  fixture.lease.mockResolvedValue({ requestSha256: 'c'.repeat(64) });
  fixture.receipt.mockResolvedValue({ state: 'completed', result: { exitCode: 0 } });
  fixture.fetch.mockImplementation(async (_ca: string, url: URL) => url.pathname.endsWith('/pending')
    ? Response.json({ ...offer, kind: 'reconcile', magnusJobId: jobId }) : new Response(null, { status: 204 }));
  await pollLinkedHiveSkills(auth, new AbortController().signal);
  expect(fixture.receipt).toHaveBeenCalledExactlyOnceWith(jobId, { nodeFqdn: 'node.example.com', requestSha256: 'c'.repeat(64) });
  expect(fixture.sync).not.toHaveBeenCalled();
  expect(fixture.fetch.mock.calls.find(([, url]) => url.pathname.endsWith('/result'))?.[2]).toMatchObject({
    method: 'POST', body: JSON.stringify({ leaseId: offer.leaseId, jobId, status: 'completed', result: 'Exact approved publication synchronized' }),
  });

  fixture.fetch.mockClear();
  fixture.fetch.mockImplementation(async (_ca: string, url: URL) => url.pathname.endsWith('/pending')
    ? Response.json({ ...offer, leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() }) : new Response(null, { status: 204 }));
  fixture.receipt.mockClear();
  await pollLinkedHiveSkills(auth, new AbortController().signal);
  expect(fixture.fetch.mock.calls.some(([, url]) => url.pathname.endsWith('/result'))).toBe(false);
  expect(fixture.sync).not.toHaveBeenCalled();
  expect(fixture.receipt).not.toHaveBeenCalled();
});

it('rejects a stale registry bearer and never dispatches using an unbound or expired lease', async () => {
  const { readSkillsExecutorSettings, dispatchSkillsJob, skillJobRequest } = await import('./hiveskills-executor.js');
  vi.stubEnv('MAGNUS_HIVESKILLS_DEPLOYMENTS_JSON', JSON.stringify({ [first.id]: { tokenSha256: 'a'.repeat(64), targets: {} } }));
  expect(() => readSkillsExecutorSettings()).toThrow(/Invalid/);
  const { id, target, approvedBy, publicationSha256, manifest: publication } = makeOffer();
  const body = { target, approvedBy, publicationSha256, manifest: publication };
  const registry = { registryId: first.id, authentication: { method: 'linked-pull' as const, origin: first.origin, ca: first.ca },
    targets: { [target]: { nodeId: 'node-1', agentTarget: 'native' } } };
  expect(skillJobRequest.safeParse({ ...body, command: 'unexpected' }).success).toBe(false);
  await expect(dispatchSkillsJob(registry, id, { ...body, target: 'other' }, Date.now()+10000)).rejects.toThrow();
  await expect(dispatchSkillsJob(registry, id, { ...body, publicationSha256: 'b'.repeat(64) }, Date.now()+10000)).rejects.toThrow();
  await expect(dispatchSkillsJob(registry, id, body, Date.now()-1)).rejects.toThrow(/expired/);
  expect(fixture.sync).not.toHaveBeenCalled();
});
