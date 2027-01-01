import { createPostgresControlClient } from '@prisma/orm-postgres/control';
import pg from 'pg';
import { verifyCurrentMigrations } from '../cli/migrations.js';
import { contract } from './orm.js';

/** Only the explicit migration path may adopt an existing PostgreSQL schema. */
export async function signContract(connection: string, migrationsDir: string): Promise<void> {
  const client = new pg.Client({ connectionString: connection, connectionTimeoutMillis: 10000 });
  await client.connect();
  try {
    await verifyCurrentMigrations(client, migrationsDir);
  } finally {
    await client.end();
  }
  const control = createPostgresControlClient({ connection });
  try {
    const signed = await control.dbSign({
      contract, migrationsDir, invocation: { cwd: process.cwd(), configPath: undefined, dbGiven: false },
    });
    if (!signed.ok || signed.value.spaces.some(s => !['created', 'updated', 'unchanged'].includes(s.status))) {
      throw new Error('Prisma 8 could not sign the migrated database. Check the live schema against the packaged contract.');
    }
    const verified = await control.dbVerify({ contract, migrationsDir, strict: false, skipSchema: false, skipSignature: false });
    if (!verified.ok || verified.value.signatureDrift || !verified.value.schemaResults.get('app')?.ok) {
      throw new Error('Prisma 8 verification failed after signing.');
    }
  } finally {
    await control.close();
  }
}
