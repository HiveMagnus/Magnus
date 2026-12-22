/** Explicit, offline retirement of the former embedded Security Fusion store.
 * Never called from server startup, upgrades, migration or retention workers. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import pg from 'pg';
import { localeOrderedCanonicalJson } from '../utils/canonical-json.js';
import { SENTINEL_NODE_IDS } from '../utils/sentinel-nodes.js';
import { pgRestoreFor, verifyCurrentMigrations } from './migrations.js';
import { verifyInitialization } from './verify-initialization.js';
import { poolerWarning } from './auto-migrate.js';
import { UsageError } from './args.js';

// Explicit, child-first allowlist. No schema discovery may expand it.
export const HISTORY = [
  'security_fusion_command_outbox', 'security_fusion_action_approvals', 'security_fusion_actions',
  'security_fusion_deliveries', 'security_fusion_investigations', 'security_fusion_evidence',
  'security_fusion_case_activity', 'security_fusion_case_relationships', 'security_fusion_case_events',
  'security_fusion_case_entities', 'security_fusion_event_entities', 'security_fusion_entity_aliases',
  'security_fusion_cases', 'security_fusion_events', 'security_fusion_entities',
  'security_fusion_nonces', 'security_fusion_collectors', 'security_fusion_source_state',
  'security_fusion_rule_versions', 'security_fusion_deletion_receipts', 'security_fusion_receipt_chain_heads',
] as const;

const PROTECTED = [
  '_prisma_migrations', 'product_initializations', 'users', 'nodes', 'agent_servers',
  'node_auth_state', 'node_credentials', 'node_enrollment_tokens', 'node_pending_bindings',
  'node_legacy_credential_use', 'security_service_states', 'security_export_outbox', 'cindertrace_responses',
] as const;

type Table = typeof HISTORY[number] | typeof PROTECTED[number];
type Operation = { mode: 'preview' } | { mode: 'rehearse' | 'apply'; file: string; digest: string; approval: string };
class Refusal extends Error {}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Refusal(message);
}
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const HISTORY_USAGE = `Usage: magnus-server retired-history [--env-file FILE] [--dry-run]
       magnus-server retired-history --rehearse DUMP --sha256 SHA256 --plan PLAN
       magnus-server retired-history --apply DUMP --sha256 SHA256 --confirm CONFIRMATION

Default is a read-only preview. Stop all Magnus writers before the final preview and backup.
Rehearse restores a reviewed custom-format PostgreSQL dump on an empty, isolated cluster.
Apply checks the restored copy again. Keep the source backup and rehearsal until verified.
See docs/CINDERTRACE_MIGRATION.md before proceeding.`;

export function historyOptions(args: readonly string[]): Operation {
  if (!args.length || (args.length === 1 && args[0] === '--dry-run')) return { mode: 'preview' };
  const [action, file, hashFlag, digest, flag, approval] = args;
  const valid = (value?: string): value is string => !!value && /^[a-f0-9]{64}$/.test(value);
  if (args.length !== 6 || !file || !isAbsolute(file) || hashFlag !== '--sha256' || !valid(digest)
    || !valid(approval) || !(action === '--rehearse' && flag === '--plan' || action === '--apply' && flag === '--confirm'))
    throw new UsageError('invalid retirement arguments. Run magnus-server retired-history --help');
  return { mode: action === '--rehearse' ? 'rehearse' : 'apply', file, digest, approval };
}

export function rehearsalTarget(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Refusal('A separate rehearsal connection is required'); }
  check(['postgresql:', 'postgres:'].includes(url.protocol) && ['127.0.0.1', '[::1]'].includes(url.hostname)
    && url.port && url.username && !url.hash && !url.search && /^\/magnus_history_rehearsal_[a-z0-9_]+$/.test(url.pathname),
    'Rehearsal needs a loopback PostgreSQL URL with an explicit port, user and disposable magnus_history_rehearsal_ database');
  return url;
}

async function checkBackup(file: string, expected: string, consume?: (fd: number) => Promise<void>): Promise<void> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    check(info.isFile() && info.size > 0 && (info.mode & 0o077) === 0, 'Use an owner-only, nonempty dump file');
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk as Buffer);
    check(hash.digest('hex') === expected, 'Backup digest mismatch');
    // The child consumes the same descriptor, never a path reopened after review.
    if (consume) await consume(handle.fd);
  } finally {
    await handle.close();
  }
}

async function identity(db: pg.Client) {
  const { rows: [id] } = await db.query<{ system: string; oid: string; name: string }>(
    `SELECT system_identifier::text AS system, d.oid::text, d.datname AS name
     FROM pg_catalog.pg_control_system(), pg_catalog.pg_database d WHERE d.datname = current_database()`);
  check(id?.system && id.oid && id.name, 'Cannot establish database identity');
  return { cluster: id.system, database: id.name, fingerprint: sha(id) };
}

async function assertOffline(db: pg.Client): Promise<void> {
  const { rowCount } = await db.query(`SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datname = current_database()
    AND pid <> pg_backend_pid() AND (backend_type IS NULL OR backend_type = 'client backend') LIMIT 1`);
  check(rowCount === 0, 'Other clients are connected. Stop writers and inspect the database before continuing');
}

async function assertScope(db: pg.Client): Promise<void> {
  const tables = await db.query<{ name: string; safe: boolean }>(`
    SELECT c.relname AS name,
      c.relkind = 'r' AND NOT c.relispartition AND NOT c.relrowsecurity AND NOT c.relhasrules
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits WHERE inhparent=c.oid OR inhrelid=c.oid)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE confrelid=c.oid AND contype='f') AS safe
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace=n.oid
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f') AND starts_with(c.relname,'security_fusion_')`);
  check(tables.rowCount === HISTORY.length && HISTORY.every(name => tables.rows.some(t => t.name === name && t.safe)),
    'Unexpected history inventory, foreign key, inheritance, trigger, rule or row policy. No purge permitted');
}

async function checkWork(db: pg.Client): Promise<void> {
  const { rows: [result] } = await db.query<{ unsafe: boolean; evidence: boolean }>(`
    SELECT EXISTS (SELECT FROM public.security_fusion_actions
      WHERE status IS NULL OR status NOT IN ('succeeded','failed','rejected','released','cancelled')
        OR (kind='host_isolation' AND status NOT IN ('released','cancelled','rejected')))
      OR EXISTS (SELECT FROM public.security_fusion_action_approvals WHERE status IS NULL OR status NOT IN ('approved','rejected','expired','cancelled'))
      OR EXISTS (SELECT FROM public.security_fusion_command_outbox WHERE status IS NULL OR status NOT IN ('dispatched','failed'))
      OR EXISTS (SELECT FROM public.security_fusion_deliveries WHERE status IS NULL OR status NOT IN ('delivered','failed'))
      AS unsafe, EXISTS (SELECT FROM public.security_fusion_evidence) AS evidence`);
  check(result && !result.unsafe, 'Unsettled action, isolation, approval, command or delivery. Resolve it before retirement');
  check(!result.evidence, 'External evidence exists. Keep the history until evidence custody is separately reconciled');
  await verifyReceipts(db);
}

// Historical receipts used locale-sorted canonical JSON, as Cindertrace still does.
// Recompute the bytes as well as checking linkage and the independent chain head.
async function verifyReceipts(db: pg.Client): Promise<void> {
  type Receipt = {
    resourceType: string; resourceIdHash: string; reason: string; outcome: string; bytesDeleted: number;
    detailJson: string; deletedAt: string; previousReceiptSha256: string | null; chainSequence: number;
    chainVersion: number; receiptSha256: string;
  };
  let prior: string | null = null;
  let position = 0;
  for (;;) {
    const page = await db.query<Receipt>(`SELECT "resourceType", "resourceIdHash", reason, outcome, "bytesDeleted",
      "detailJson", to_char("deletedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "deletedAt",
      "previousReceiptSha256", "chainSequence", "chainVersion", "receiptSha256"
      FROM public.security_fusion_deletion_receipts WHERE "chainSequence" > $1 ORDER BY "chainSequence" LIMIT 256`, [position]);
    for (const { detailJson, receiptSha256, ...fields } of page.rows) {
      const bytes = localeOrderedCanonicalJson({ ...fields, detail: JSON.parse(detailJson) });
      check(fields.chainVersion === 2 && fields.chainSequence === position + 1 && fields.previousReceiptSha256 === prior
        && createHash('sha256').update(bytes).digest('hex') === receiptSha256, 'Deletion receipt verification failed');
      position++;
      prior = receiptSha256;
    }
    if (page.rows.length < 256) break;
  }
  const invalid = await db.query(`SELECT 1 WHERE (SELECT count(*) FROM public.security_fusion_deletion_receipts) <> $1
    OR EXISTS (SELECT FROM public.security_fusion_receipt_chain_heads WHERE id <> 'security-fusion'
      OR "chainSequence" <> $1 OR "headSha256" IS DISTINCT FROM $2)
    OR ($1 > 0 AND NOT EXISTS (SELECT FROM public.security_fusion_receipt_chain_heads))`, [position, prior]);
  check(invalid.rowCount === 0, 'Deletion receipt chain or head differs. Resolve before retirement');
}

/** Hash rows on the database. Return aggregate counts and ordered digests, never row contents. */
async function inventory(db: pg.Client, names: readonly Table[]) {
  const state: Record<string, { rows: number; digest: string }> = {};
  for (const table of names) {
    const { rows: [result] } = await db.query<{ rows: number; digest: string }>(`
      SELECT count(*)::integer AS rows,
        encode(sha256(convert_to(coalesce(string_agg(digest, '' ORDER BY digest COLLATE "C"), ''), 'UTF8')), 'hex') AS digest
      FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') AS digest FROM ONLY public."${table}" t) s`);
    check(result, 'History inventory could not be read');
    state[table] = result;
  }
  return state;
}

async function snapshot(db: pg.Client, migrations: string) {
  await verifyCurrentMigrations(db, migrations);
  await verifyInitialization(db);
  await assertScope(db);
  await checkWork(db);
  const target = await inventory(db, HISTORY);
  // Detect partial archives that omitted an unrelated product table, while
  // never using a discovered relation name as a deletion target.
  const catalog = await db.query(`SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='public'
    ORDER BY tablename COLLATE "C"`);
  const protectedDigest = sha({ catalog: catalog.rows, rows: await inventory(db, PROTECTED) });
  const counts = Object.fromEntries(Object.entries(target).map(([table, item]) => [table, item.rows]));
  return { counts, protectedDigest, digest: sha({ target, protectedDigest }) };
}

async function fleet(db: pg.Client) {
  const { rows: [stats] } = await db.query(`
    WITH fleet AS (SELECT id, "lastHeartbeatAt" FROM public.nodes
      WHERE status <> 'DECOMMISSIONED' AND NOT (id=ANY($1::text[])))
    SELECT count(*)::integer AS total,
      count(*) FILTER (WHERE "lastHeartbeatAt" IS NULL OR "lastHeartbeatAt" < NOW() - interval '10 minutes')::integer AS stale,
      count(*) FILTER (WHERE NOT EXISTS (SELECT FROM public.node_credentials c WHERE c."nodeId"=f.id
        AND c.status='ACTIVE' AND c."evidenceSigning" AND c."revokedAt" IS NULL))::integer AS missing_signer,
      count(*) FILTER (WHERE EXISTS (SELECT FROM public.node_legacy_credential_use u WHERE u."nodeId"=f.id
        AND u."lastUsedAt" >= NOW() - interval '24 hours'))::integer AS recent_legacy_use
    FROM fleet f`, [SENTINEL_NODE_IDS]);
  return stats;
}

async function begin(db: pg.Client, write = false): Promise<void> {
  await db.query(`BEGIN ISOLATION LEVEL REPEATABLE READ ${write ? 'READ WRITE' : 'READ ONLY'}`);
  await db.query("SET LOCAL search_path = pg_catalog, public; SET LOCAL TIME ZONE 'UTC'; SET LOCAL statement_timeout = '120s'; SET LOCAL lock_timeout = '5s'");
  if (write) {
    const locked = [...HISTORY, ...PROTECTED].map(table => `ONLY public."${table}"`).join(', ');
    await db.query(`LOCK TABLE ${locked} IN ACCESS EXCLUSIVE MODE NOWAIT`);
    await assertOffline(db);
  }
}

async function purge(db: pg.Client, migrations: string, expected: string, commit: boolean) {
  await begin(db, true);
  const before = await snapshot(db, migrations);
  check(before.digest === expected, 'Reviewed rows or protected records changed');
  for (const table of HISTORY) {
    const result = await db.query(`DELETE FROM ONLY public."${table}"`);
    check(result.rowCount === before.counts[table], 'Unexpected deletion count');
  }
  const after = await snapshot(db, migrations);
  check(Object.values(after.counts).every(value => value === 0) && after.protectedDigest === before.protectedDigest,
    'Postcondition failed. Check history and protected records');
  await db.query(commit ? 'COMMIT' : 'ROLLBACK');
  if (!commit) {
    await begin(db);
    check((await snapshot(db, migrations)).digest === before.digest, 'Rollback verification failed');
    await db.query('ROLLBACK');
  }
  return before.counts;
}

async function restoreIsolated(db: pg.Client, url: URL, input: number): Promise<void> {
  await assertOffline(db);
  const present = await db.query(`SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname NOT LIKE 'pg_%'
    AND n.nspname <> 'information_schema' AND (n.nspname <> 'public'
      OR EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace=n.oid)
      OR EXISTS (SELECT FROM pg_catalog.pg_proc WHERE pronamespace=n.oid)) LIMIT 1`);
  check(present.rowCount === 0, 'Rehearsal database must be empty');
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(pgRestoreFor(process.env['MAGNUS_PG_DUMP']), [
      '--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', '--format=custom',
      '--dbname', url.pathname.slice(1),
    ], {
      stdio: [input, 'ignore', 'ignore'],
      env: {
        PATH: process.env['PATH'], PGHOST: url.hostname.replace(/[\[\]]/g, ''), PGPORT: url.port,
        PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGCONNECT_TIMEOUT: '10',
      },
    });
    child.once('error', reject);
    child.once('close', resolve);
  });
  check(code === 0, 'Isolated pg_restore failed. Do not reuse a partial rehearsal');
}

async function connected<T>(connectionString: string, task: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  try {
    await db.connect();
    return await task(db);
  } finally {
    // Disconnect also rolls back an in-progress transaction after an error.
    await db.end().catch(() => undefined);
  }
}

async function retire(options: Operation, migrations: string) {
  const source = process.env['MAGNUS_MIGRATE_DATABASE_URL']?.trim() || process.env['DATABASE_URL']?.trim();
  check(source && /^postgres(ql)?:\/\//.test(source) && !poolerWarning(source), 'Set a direct PostgreSQL connection for Magnus');
  check(process.env['SECURITY_FUSION_MODE'] === 'remote', 'Retirement requires explicit remote Cindertrace mode');
  check(!process.env['HIVE_REHEARSAL'] || process.env['HIVE_REHEARSAL'] === 'false', 'Disabled during a Hive rehearsal');
  return connected(source, async db => {
    await begin(db);
    const origin = await identity(db);
    if (options.mode !== 'preview') await assertOffline(db);
    const state = await snapshot(db, migrations);
    const plan = sha({ operation: 'magnus-retired-history-v1', origin: origin.fingerprint, digest: state.digest });
    const summary = { database: origin.fingerprint, plan, counts: state.counts, credentialInventory: await fleet(db) };
    await db.query('ROLLBACK');
    if (options.mode === 'preview') return { mode: options.mode, ...summary };
    check(Object.values(state.counts).some(value => value > 0), 'Retired history is already empty');
    if (options.mode === 'rehearse') check(options.approval === plan, 'Plan has changed. Review a new preview');
    const target = rehearsalTarget(process.env['MAGNUS_HISTORY_REHEARSAL_URL'] ?? '');
    const confirmation = await connected(target.href, async restored => {
      const clone = await identity(restored);
      check(clone.cluster !== origin.cluster && clone.database === target.pathname.slice(1),
        'Rehearsal must use another PostgreSQL cluster and the exact disposable database');
      await checkBackup(options.file, options.digest, options.mode === 'rehearse'
        ? fd => restoreIsolated(restored, target, fd) : undefined);
      const token = sha({ plan, backup: options.digest, restored: clone.fingerprint });
      if (options.mode === 'apply') check(options.approval === token, 'Confirmation does not match this plan, backup and restored copy');
      await purge(restored, migrations, state.digest, false);
      return token;
    });
    await checkBackup(options.file, options.digest);
    if (options.mode === 'rehearse') return { mode: options.mode, ...summary, backup: options.digest, rollbackVerified: true, confirmation };
    const deleted = await purge(db, migrations, state.digest, true);
    return { mode: options.mode, database: origin.fingerprint, plan, backup: options.digest, deleted, protectedRecordsUnchanged: true };
  });
}

export async function commandRetiredHistory(args: readonly string[], migrations: string,
  out = (line: string) => console.log(line)): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { out(HISTORY_USAGE); return 0; }
  const options = historyOptions(args);
  try {
    out(JSON.stringify(await retire(options, migrations)));
    return 0;
  } catch (error) {
    // PostgreSQL and filesystem errors can contain record contents or connection details.
    const reason = error instanceof Refusal ? error.message : 'Database, migration, initialization or backup verification failed';
    throw new Error(`Retirement stopped. ${reason}. Check the read-only preview before retrying.`);
  }
}
