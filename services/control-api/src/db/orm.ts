import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import type { Contract } from './contract/contract.d.js';
import { readFileSync } from 'node:fs';
import type pg from 'pg';

export const contract = contractFromJson<Contract>(JSON.parse(
  readFileSync(new URL('./contract/contract.json', import.meta.url), 'utf8'),
));

export function createOrm(pool: pg.Pool | pg.Client) {
  return postgres({ contract, pg: pool });
}

/** Read only. Missing metadata means this installation still needs adoption. */
export async function needsContract(client: pg.Client): Promise<boolean> {
  const table = await client.query("SELECT to_regclass('prisma.signatures') IS NOT NULL AS present");
  if (!table.rows[0]?.present) return true;
  const signatures = await client.query("SELECT core_hash, profile_hash FROM prisma.signatures WHERE space = 'app'");
  const active = signatures.rows[0];
  if (!active) return true;
  if (active.core_hash !== contract.storage.storageHash || active.profile_hash !== contract.profileHash) {
    throw new Error('Prisma contract differs from this server. Review schema history before running magnus-server migrate.');
  }
  return false;
}
