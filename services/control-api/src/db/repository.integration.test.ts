import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { database } from './database.js';
import { createOrm } from './orm.js';

describe.skipIf(!process.env['TEST_DATABASE_URL'])('Prisma 8 PostgreSQL repositories', () => {
  const pool = new pg.Pool({ connectionString: process.env['TEST_DATABASE_URL']!, max: 2 });
  const orm = createOrm(pool);
  const db = database(pool, orm, async () => { await orm.close(); await pool.end(); });
  const id = randomUUID();
  const node = { id, name: id, hostname: 'demo.example.com', ipAddress: '192.0.2.1', os: 'linux', arch: 'x64', token: id };

  beforeAll(() => {
    if (!new URL(process.env['TEST_DATABASE_URL']!).pathname.startsWith('/magnus_ideas_')) throw Error('Disposable database required');
  });
  afterAll(() => db.$disconnect());

  it('keeps ordered distinct, relation filters, nested pagination and counts on the same snapshot', async () => {
    await expect(db.$transaction(async tx => {
      await tx.node.create({ data: { ...node, agent: { create: { version: '1.0.0' } } } });
      const messages = ["' OR true --", 'latest'];
      await tx.logEntry.createMany({ data: messages.map((message, i) => ({
        nodeId: id, timestamp: new Date(1000 + i), level: 'INFO', message, source: 'fixture',
      })) });
      const where = { nodeId: id };
      expect(await tx.logEntry.findMany({ where, distinct: ['nodeId'], select: { message: true },
        orderBy: { timestamp: 'desc' } })).toEqual([{ message: 'latest' }]);
      expect(await tx.logEntry.count({ where: { ...where, message: messages[0]! } })).toBe(1);
      expect(await tx.node.findFirst({ where: { id, agent: { isNot: null } }, select: {
        logs: { select: { timestamp: true }, orderBy: { timestamp: 'asc' }, take: 1 },
        _count: { select: { logs: true } },
      } })).toEqual({ logs: [{ timestamp: new Date(1000) }], _count: { logs: 2 } });
      throw new Error('discard fixture');
    }, { isolationLevel: 'RepeatableRead' })).rejects.toThrow('discard fixture');
    expect(await db.node.findUnique({ where: { id } })).toBeNull();
  });

  it('preserves int8 precision and rolls back tagged SQL and model writes on conflict', async () => {
    const generation = 9007199254740993n;
    await expect(db.$transaction(async tx => {
      await tx.$executeRaw`INSERT INTO command_resource_fences ("resourceKey",generation) VALUES (${id},${generation})`;
      expect(await tx.commandResourceFence.update({ where: { resourceKey: id }, data: { generation: { increment: 1n } } }))
        .toEqual({ resourceKey: id, generation: generation + 1n });
      await tx.commandResourceFence.create({ data: { resourceKey: id, generation } });
    })).rejects.toMatchObject({ code: 'P2002' });
    expect(await db.commandResourceFence.count({ where: { resourceKey: id } })).toBe(0);
  });

  it('rejects invalid identifiers and missing unique filters before mutation', async () => {
    await expect(db.node.findMany({ orderBy: { ['unknown"']: 'asc' } as never })).rejects.toThrow('unknown column');
    await expect(db.node.delete({ where: { id: undefined } as never })).rejects.toThrow('unique key');
  });
});
