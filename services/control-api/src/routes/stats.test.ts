import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SENTINEL_NODE_IDS } from '../utils/sentinel-nodes.js';

const notIn = vi.fn();
function groups(rows: {status: string; total: number}[]) {
  return { groupBy: () => ({ aggregate: async () => rows }) };
}
const recent = { include: () => ({ orderBy: () => ({ limit: () => ({ all: async () => [] }) }) }) };
vi.mock('../db/index.js', () => ({
  getOrm: () => ({
    orm: { public: {
      Nodes: { where: (condition: (row: unknown) => unknown) => {
        condition({ id: { notIn } });
        return groups([{ status: 'ONLINE', total: 2 }, { status: 'MAINTENANCE', total: 1 }]);
      } },
      RemoteCommands: { ...groups([{ status: 'RUNNING', total: 4 }]), select: () => recent },
      CronJobs: groups([]),
    } },
    raw: { sql: () => ({ returnsRow: () => ({ build: () => ({}) }) }) },
    query: () => ({ toArray: async () => [] }),
  }),
}));
vi.mock('../middleware/auth.js', () => ({ authMiddleware: async (_c: unknown, next: () => Promise<void>) => next() }));
vi.mock('../services/audit-service.js', () => ({ queryAuditEvents: vi.fn().mockResolvedValue({ events: [], total: 0 }) }));
vi.mock('../services/codex-service.js', () => ({ getCodexFleetPosture: vi.fn().mockResolvedValue({}) }));

const { statsRouter } = await import('./stats.js');

describe('GET /stats/overview', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does not count sentinel records as fleet nodes', async () => {
    const response = await statsRouter.request('/overview');
    expect(response.status).toBe(200);
    expect(notIn).toHaveBeenCalledWith(SENTINEL_NODE_IDS);
    expect(await response.json()).toMatchObject({ data: {
      nodes: { total: 3, online: 2, offline: 0, degraded: 0, provisioning: 0 },
      commands: { total: 4, running: 4, pending: 0 },
      cron: { total: 0, active: 0 },
    } });
  });
});
