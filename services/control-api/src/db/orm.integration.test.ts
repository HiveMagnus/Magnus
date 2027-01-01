import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { expect, it } from 'vitest';
import { applySql } from './deploy.js';
import { createOrm, needsContract } from './orm.js';
import { signContract } from './sign.js';

it.skipIf(!process.env['TEST_DATABASE_URL'])('adopts existing SQL exactly once and refuses changed migration history', async () => {
  const url = new URL(process.env['TEST_DATABASE_URL']!);
  if (!url.pathname.startsWith('/magnus_ideas_')) throw new Error('Disposable database required');
  const name = 'magnus_ideas_adopt_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  await admin.query('CREATE DATABASE ' + name);
  url.pathname = '/' + name;
  const client = new pg.Client({ connectionString: url.href });
  const pool = new pg.Pool({ connectionString: url.href });
  const db = createOrm(pool);
  const migrations = join(import.meta.dirname, '../../prisma/migrations');
  try {
    await Promise.all([applySql(url.href, migrations), applySql(url.href, migrations)]);
    await client.connect();
    const history = async () => (await client.query('SELECT migration_name, checksum, finished_at FROM _prisma_migrations ORDER BY 1')).rows;
    const before = await history();
    expect(await needsContract(client)).toBe(true);
    await signContract(url.href, migrations);
    expect(await needsContract(client)).toBe(false);
    await signContract(url.href, migrations);
    expect(await history()).toEqual(before);
    await client.query(`INSERT INTO nodes (id, name, hostname, "ipAddress", os, arch, token, "updatedAt")
      VALUES ('sample', 'demo', 'node.example.com', '192.0.2.4', 'linux', 'x64', 'fixture', now())`);
    expect(await db.orm.public.Nodes.select('id').all()).toEqual([{ id: 'sample' }]);
    await client.query("UPDATE _prisma_migrations SET checksum = repeat('0', 64)");
    await expect(applySql(url.href, migrations)).rejects.toThrow(/checksum/);
    await expect(signContract(url.href, migrations)).rejects.toThrow(/checksum/);
  } finally {
    await db.close();
    await pool.end();
    await client.end();
    await admin.query('DROP DATABASE ' + name + ' WITH (FORCE)');
    await admin.end();
  }
}, 90_000);

it.skipIf(!process.env['TEST_DATABASE_URL'])('rolls back a failed SQL file, retains its receipt and blocks retries', async () => {
  const url = new URL(process.env['TEST_DATABASE_URL']!);
  if (!url.pathname.startsWith('/magnus_ideas_')) throw new Error('Disposable database required');
  const name = 'magnus_ideas_fail_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  await admin.query('CREATE DATABASE ' + name);
  url.pathname = '/' + name;
  const client = new pg.Client({ connectionString: url.href });
  const directory = mkdtempSync(join(tmpdir(), 'magnus-migrations-'));
  try {
    await client.connect();
    mkdirSync(join(directory, '001_broken'));
    writeFileSync(join(directory, '001_broken', 'migration.sql'), 'CREATE TABLE incomplete(id integer); SELECT 1/0;');
    await client.query('CREATE TABLE existing(id integer)');
    await expect(applySql(url.href, directory)).rejects.toThrow(/migration history is absent/);
    await client.query('DROP TABLE existing');
    await expect(applySql(url.href, directory)).rejects.toThrow(/001_broken failed/);
    expect((await client.query("SELECT to_regclass('public.incomplete') AS partial, finished_at FROM _prisma_migrations")).rows)
      .toEqual([{ partial: null, finished_at: null }]);
    await expect(applySql(url.href, directory)).rejects.toThrow(/Unfinished/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await client.end();
    await admin.query('DROP DATABASE ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});
