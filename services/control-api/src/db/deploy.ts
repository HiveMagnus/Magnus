import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { packagedMigrations, verifyCurrentMigrations } from '../cli/migrations.js';
import { signContract } from './sign.js';

// Preserve the historical ledger for both forward upgrades and older installers.
// Publish intent before DDL, then commit the SQL and its receipt atomically.
export async function applySql(connectionString: string, directory: string): Promise<void> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  const names = packagedMigrations(directory);
  if (!names.length) throw new Error('No packaged SQL migrations');
  await client.connect();
  try {
    // Coordinate with older versions still running the PostgreSQL migration CLI.
    await client.query("SET lock_timeout = '60s'");
    await client.query('SELECT pg_advisory_lock(72707369)');
    await client.query('SET search_path = public');
    const existing = await client.query(`SELECT to_regclass('public._prisma_migrations') AS ledger,
      EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public') AS populated`);
    if (!existing.rows[0].ledger && existing.rows[0].populated)
      throw new Error('Database is populated but migration history is absent. Restore a verified backup.');
    await client.query(`CREATE TABLE IF NOT EXISTS public._prisma_migrations (
      id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz,
      migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz,
      started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)`);
    const { rows } = await client.query<{ migration_name: string; checksum: string; finished_at: Date | null }>(
      'SELECT migration_name, checksum, finished_at FROM public._prisma_migrations WHERE rolled_back_at IS NULL ORDER BY migration_name COLLATE "C"');
    const migrations = names.map(name => {
      const sql = readFileSync(join(directory, name, 'migration.sql'), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    });
    for (const [i, row] of rows.entries()) {
      if (!row.finished_at) throw new Error('Unfinished migration requires explicit recovery');
      if (row.migration_name !== migrations[i]?.name || row.checksum !== migrations[i]?.checksum)
        throw new Error('Migration history or checksum differs from the packaged SQL');
    }
    for (const { name, sql, checksum } of migrations.slice(rows.length)) {
      const id = randomUUID();
      await client.query('INSERT INTO public._prisma_migrations (id, migration_name, checksum) VALUES ($1,$2,$3)', [id, name, checksum]);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('UPDATE public._prisma_migrations SET finished_at = clock_timestamp(), applied_steps_count = 1 WHERE id = $1', [id]);
        await client.query('COMMIT');
      } catch (cause) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${name} failed. Restore the pre-migration backup before retrying.`, { cause });
      }
    }
    await verifyCurrentMigrations(client, directory);
  } finally {
    await client.end();
  }
}

export async function deploy(connection: string, directory: string): Promise<void> {
  await applySql(connection, directory);
  await signContract(connection, directory);
}
