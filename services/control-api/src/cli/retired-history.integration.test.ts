import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandRetiredHistory, HISTORY } from './retired-history.js';
import { backupDatabase } from './migrations.js';

async function connect<T>(url: URL, task: (db: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try { return await task(client); } finally { await client.end(); }
}

const migrationRoot = join(import.meta.dirname, '../../prisma/migrations');
const adminUrl = process.env['TEST_DATABASE_URL'];
const secondUrl = process.env['TEST_HISTORY_RESTORE_URL'];
describe.skipIf(!adminUrl || !secondUrl)('isolated PostgreSQL retirement rehearsal', () => {
  const scale = process.env['TEST_HISTORY_SCALE'] === 'true';
  const eventRows = scale ? 320_000 : 1000;
  const linkRows = scale ? 380_000 : 1000;
  const suffix = randomUUID().replaceAll('-', '');
  const source = new URL(adminUrl ?? 'postgresql://127.0.0.1');
  const target = new URL(secondUrl ?? 'postgresql://127.0.0.1');
  source.pathname = '/magnus_ideas_history_' + suffix;
  target.pathname = '/magnus_history_rehearsal_' + suffix;
  const created: [URL, string][] = [];
  const dir = mkdtempSync(join(tmpdir(), 'history-rehearsal-'));
  const query = (sql: string) => connect(source, db => db.query(sql));
  const invoke = async (...args: string[]) => {
    const output: string[] = [];
    expect(await commandRetiredHistory(args, migrationRoot, line => output.push(line))).toBe(0);
    return JSON.parse(output[0]!);
  };

  beforeAll(async () => {
    for (const [address, project] of [[adminUrl!, source], [secondUrl!, target]] as const) {
      const admin = new URL(address);
      if (admin.hostname !== '127.0.0.1' || !admin.pathname.startsWith('/magnus_ideas_')) throw new Error('Disposable PostgreSQL required');
      const name = project.pathname.slice(1);
      await connect(admin, db => db.query(`CREATE DATABASE "${name}"`));
      created.push([admin, name]);
    }
    vi.stubEnv('DATABASE_URL', source.href);
    vi.stubEnv('MAGNUS_MIGRATE_DATABASE_URL', source.href);
    vi.stubEnv('SECURITY_FUSION_MODE', 'remote');
    vi.stubEnv('MAGNUS_HISTORY_REHEARSAL_URL', target.href);
    vi.stubEnv('HIVE_REHEARSAL', 'false');
    execFileSync(process.execPath, ['dist/cli.js', 'migrate'], { timeout: 60_000, stdio: 'pipe' });
    await query(`
      INSERT INTO security_fusion_events
      (id,"eventId",source,"sourceEventId",kind,"observedAt",severity,confidence,summary,"integritySha256","collectorId")
      SELECT i::text, i::text, 'fixture', i::text,'event',NOW(),'low',1,'synthetic-only-content',repeat('a',64),'fixture'
      FROM generate_series(1,${eventRows}) i;
      INSERT INTO security_fusion_event_entities(id,"eventId","entityId")
        SELECT i::text, (1 + (i-1) % ${eventRows})::text, i::text FROM generate_series(1,${linkRows}) i;
      INSERT INTO security_fusion_deletion_receipts
        (id,"resourceType","resourceIdHash",reason,outcome,"receiptSha256","chainSequence","deletedAt")
        VALUES ('receipt','event',repeat('1',64),'retention','deleted',
          'b64da7a8ba860570c6151ec2fefde2ed499f0b8a6bb8d2e5d5336b8af1d7964f',1,'2026-01-01 00:00:00');
      UPDATE security_fusion_receipt_chain_heads SET "chainSequence"=1,
        "headSha256"='b64da7a8ba860570c6151ec2fefde2ed499f0b8a6bb8d2e5d5336b8af1d7964f';
      INSERT INTO security_export_outbox(id, payload) VALUES ('export-1','{}');
      INSERT INTO cindertrace_responses(id,"actionOperation","nodeId","requestSha256","requestJson")
      VALUES ('response-1','op-1','example',repeat('a',64),'{}');
      INSERT INTO nodes(id, name, hostname, "ipAddress", os, arch, token, "updatedAt")
      VALUES ('real-node','example','node.example.com','192.0.2.1','linux','x64','fixture-only',NOW());
      INSERT INTO node_legacy_credential_use("nodeId",channel,count) VALUES ('real-node','request',1);
    `);
  }, scale ? 180_000 : 75_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    for (const [admin, name] of created)
      await connect(admin, db => db.query(`DROP DATABASE "${name}" WITH (FORCE)`));
    rmSync(dir, { recursive: true, force: true });
  });

  it('stops on scope drift, dependencies, work and broken receipt state', async () => {
    for (const [add, remove, message] of [
      ['CREATE TABLE security_fusion_extra(id text)', 'DROP TABLE security_fusion_extra', 'inventory'],
      ['CREATE TABLE external_ref(id text REFERENCES security_fusion_events(id) ON DELETE CASCADE)', 'DROP TABLE external_ref', 'inventory'],
      [`UPDATE security_fusion_receipt_chain_heads SET "chainSequence"=7`, `UPDATE security_fusion_receipt_chain_heads SET "chainSequence"=1`, 'receipt'],
      [`UPDATE security_fusion_deletion_receipts SET reason='changed'`, `UPDATE security_fusion_deletion_receipts SET reason='retention'`, 'receipt'],
      [`INSERT INTO security_fusion_actions(id,"caseId","nodeId",kind,rationale,"rollbackPlan","previewJson","previewSha256",status,"requestedBy","updatedAt")
         VALUES ('action','case','example','host_isolation','','','{}','','succeeded','operator',NOW())`, 'DELETE FROM security_fusion_actions', 'Unsettled'],
      [`INSERT INTO security_fusion_command_outbox(id,"actionId",operation,"actorId",status,"updatedAt")
         VALUES ('job','action','dispatch','operator','unknown',NOW())`, 'DELETE FROM security_fusion_command_outbox', 'Unsettled'],
    ] as const) {
      await query(add);
      try { await expect(invoke()).rejects.toThrow(message); } finally { await query(remove); }
    }
  });

  it('compares restored rows, rolls back in isolation and removes only the reviewed source rows', async () => {
    const preview = await invoke();
    expect(preview.mode).toBe('preview');
    expect(Object.keys(preview.counts)).toEqual(HISTORY);
    expect(preview.counts.security_fusion_events).toBe(eventRows);
    expect(preview.counts.security_fusion_event_entities).toBe(linkRows);
    expect(preview.credentialInventory).toEqual({ total: 1, stale: 1, missing_signer: 1, recent_legacy_use: 1 });
    expect(JSON.stringify(preview)).not.toMatch(/synthetic-only-content|real-node|fixture-only|postgresql:/);
    const { file } = await connect(source, client => backupDatabase({ client, databaseUrl: source.href,
      backupDir: dir, label: 'fixture', pgDump: process.env['MAGNUS_PG_DUMP'] ?? 'pg_dump' }));
    const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
    const rehearsal = ['--rehearse', file, '--sha256', digest, '--plan', preview.plan];
    await expect(invoke(...rehearsal.with(3, '0'.repeat(64)))).rejects.toThrow('Backup digest mismatch');
    await connect(source, () => expect(invoke(...rehearsal)).rejects.toThrow('Other clients'));
    const sameCluster = new URL(source);
    sameCluster.pathname = target.pathname;
    await connect(new URL(adminUrl!), db => db.query(`CREATE DATABASE "${target.pathname.slice(1)}"`));
    created.push([new URL(adminUrl!), target.pathname.slice(1)]);
    vi.stubEnv('MAGNUS_HISTORY_REHEARSAL_URL', sameCluster.href);
    await expect(invoke(...rehearsal)).rejects.toThrow('another PostgreSQL cluster');
    vi.stubEnv('MAGNUS_HISTORY_REHEARSAL_URL', target.href);
    const checked = await invoke(...rehearsal);
    expect(checked.rollbackVerified).toBe(true);
    expect((await invoke()).plan).toBe(preview.plan);
    await expect(invoke(...rehearsal)).rejects.toThrow('must be empty');
    const apply = ['--apply', file, '--sha256', digest, '--confirm', checked.confirmation];
    await expect(invoke(...apply.with(5, '0'.repeat(64)))).rejects.toThrow('Confirmation');
    await query("UPDATE security_fusion_events SET summary='changed' WHERE id='1'");
    await expect(invoke(...apply)).rejects.toThrow('Confirmation');
    await query("UPDATE security_fusion_events SET summary='synthetic-only-content' WHERE id='1'");
    await connect(target, db => db.query("UPDATE security_export_outbox SET payload='drifted'"));
    await expect(invoke(...apply)).rejects.toThrow('protected records changed');
    await connect(target, db => db.query("UPDATE security_export_outbox SET payload='{}'"));
    const applied = await invoke(...apply);
    expect(applied.deleted).toEqual(preview.counts);
    expect(applied.protectedRecordsUnchanged).toBe(true);
    expect(Object.values((await invoke()).counts).every(n => n === 0)).toBe(true);
    expect((await query('SELECT id FROM cindertrace_responses')).rows).toEqual([{ id: 'response-1' }]);
    expect((await query('SELECT id FROM security_export_outbox')).rows).toEqual([{ id: 'export-1' }]);
    expect((await connect(target, db => db.query('SELECT count(*)::integer AS n FROM security_fusion_events'))).rows[0].n).toBe(eventRows);
    await expect(invoke(...apply)).rejects.toThrow('already empty');
  }, scale ? 420_000 : 90_000);
});
