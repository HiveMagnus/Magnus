import { Hono } from 'hono';
import type { AppVariables } from '../types/index.js';
import { getOrm } from '../db/index.js';
import { authMiddleware } from '../middleware/auth.js';
import { queryAuditEvents } from '../services/audit-service.js';
import { getCodexFleetPosture } from '../services/codex-service.js';
import { SENTINEL_NODE_IDS } from '../utils/sentinel-nodes.js';

export const statsRouter = new Hono<AppVariables>();

statsRouter.use('*', authMiddleware);

/**
 * GET /stats/overview
 * Aggregated fleet statistics for the dashboard overview page.
 */
statsRouter.get('/overview', async (c) => {
  const db = getOrm();
  const models = db.orm.public;
  const [nodes, commands, jobs, recentCommands, auditResult] = await Promise.all([
    models.Nodes.where(row => row.id.notIn(SENTINEL_NODE_IDS))
      .groupBy('status').aggregate(a => ({ total: a.count() })),
    models.RemoteCommands.groupBy('status').aggregate(a => ({ total: a.count() })),
    models.CronJobs.groupBy('status').aggregate(a => ({ total: a.count() })),
    models.RemoteCommands.select('id', 'command', 'status', 'createdAt')
      .include('node', node => node.select('name'))
      .orderBy(command => command.createdAt.desc()).limit(5).all(),
    queryAuditEvents({ pageSize: 5 }),
  ]);

  const recentAudit = auditResult.events.map((e) => ({
    id: e.id,
    action: e.action,
    timestamp: e.timestamp,
    targetType: e.targetType,
    targetId: e.targetId,
  }));

  const total = (rows: readonly { status: string; total: number }[], status?: string) =>
    rows.reduce((sum, row) => sum + (!status || row.status === status ? row.total : 0), 0);

  // One statement with an indexed latest-row lookup per online node keeps API
  // query count constant without scanning the full retained snapshot history.
  const latestHealth = await db.query(db.raw.sql`
    SELECT hs."cpuUsagePercent", hs."memoryPercent"
    FROM "nodes" n
    INNER JOIN "health_snapshots" hs ON hs."id" = (
      SELECT latest."id"
      FROM "health_snapshots" latest
      WHERE latest."nodeId" = n."id"
      ORDER BY latest."timestamp" DESC
      LIMIT 1
    )
    WHERE n."status" = 'ONLINE'
  `.returnsRow({ cpuUsagePercent: 'pg/float8@1', memoryPercent: 'pg/float8@1' }).build()).toArray();

  const avgCpu =
    latestHealth.length > 0
      ? latestHealth.reduce((sum, h) => sum + h.cpuUsagePercent, 0) / latestHealth.length
      : null;
  const avgMemory =
    latestHealth.length > 0
      ? latestHealth.reduce((sum, h) => sum + h.memoryPercent, 0) / latestHealth.length
      : null;

  return c.json({
    success: true,
    data: {
      nodes: {
        total: total(nodes),
        online: total(nodes, 'ONLINE'),
        offline: total(nodes, 'OFFLINE'),
        degraded: total(nodes, 'DEGRADED'),
        provisioning: total(nodes, 'PROVISIONING'),
      },
      commands: {
        total: total(commands),
        running: total(commands, 'RUNNING'),
        pending: total(commands, 'PENDING'),
      },
      cron: {
        total: total(jobs),
        active: total(jobs, 'ACTIVE'),
      },
      health: {
        avgCpuPercent: avgCpu !== null ? Math.round(avgCpu * 10) / 10 : null,
        avgMemoryPercent: avgMemory !== null ? Math.round(avgMemory * 10) / 10 : null,
        reportingNodes: latestHealth.length,
      },
      codex: getCodexFleetPosture(),
      recentCommands,
      recentAudit,
    },
  });
});
