import { database } from './database.js';
import type { Database } from './repository.js';
import pg from 'pg';
import { createOrm } from './orm.js';

/**
 * Development-only fallback: a local PostgreSQL database named `magnus`
 * reached as role `magnus` with no password (trust/peer auth). Production
 * (`NODE_ENV=production`) always requires DATABASE_URL.
 */
export const DEVELOPMENT_DATABASE_URL = 'postgresql://magnus@127.0.0.1:5432/magnus';

/** Resolve the PostgreSQL connection string, failing fast in production. */
export function resolveDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['DATABASE_URL']?.trim();
  if (configured) return configured;
  if (env['NODE_ENV'] === 'production') throw new Error('DATABASE_URL is required when NODE_ENV=production');
  return DEVELOPMENT_DATABASE_URL;
}

let repositories: Database | undefined;

let pool: pg.Pool | undefined;
let orm: ReturnType<typeof createOrm> | undefined;
function databasePool(): pg.Pool {
  return pool ??= new pg.Pool({
    connectionString: resolveDatabaseUrl(),
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    max: Number(process.env['DATABASE_POOL_SIZE'] ?? 20),
  });
}

export function getOrm(): ReturnType<typeof createOrm> {
  return orm ??= createOrm(databasePool());
}

export function getDb(): Database {
  return repositories ??= database(databasePool(), getOrm(), disconnectDb);
}

export async function disconnectDb(): Promise<void> {
  const active = pool;
  const current = orm;
  repositories = undefined;
  orm = undefined;
  pool = undefined;
  try {
    await current?.close();
  } finally {
    await active?.end();
  }
}
