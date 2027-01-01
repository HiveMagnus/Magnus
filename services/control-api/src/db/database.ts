import type pg from 'pg';
import { policies, relations } from './contract/models.js';
import { createOrm } from './orm.js';
import type { Database, Model, Options, Transaction } from './repository.js';
import { Fragment, sql } from './sql.js';
import { Statement, type Args } from './statement.js';

type Runner = Database['$transaction'];
type Row = Record<string, unknown>;
const operations = ['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany',
  'count', 'groupBy', 'create', 'createMany', 'upsert', 'update', 'updateMany', 'delete', 'deleteMany'];

// Keep the API's established conflict, missing-row and retry classifications.
function databaseError(error: unknown, model?: Model): never {
  const e = error as { sqlState?: string; code?: string; constraint?: string; table?: string };
  const state = e?.sqlState ?? e?.code;
  const code = new Map(Object.entries({
    '23505': 'P2002', '23503': 'P2003', '23502': 'P2011', '22001': 'P2000', '22P02': 'P2006',
    '40001': 'P2034', '40P01': 'P2034', '53300': 'P2037', '57014': 'P2024',
  })).get(state ?? '');
  if (!code) throw error;
  throw Object.assign(new Error('Database operation failed', { cause: error }), { code, meta: {
    modelName: model, driverAdapterError: { cause: { table: e.table, constraint: { index: e.constraint } } },
  } });
}

function fragment(query: TemplateStringsArray | Fragment, values: unknown[]) {
  return query instanceof Fragment ? query : sql(query, ...values);
}

function repositories(connection: pg.Pool | pg.PoolClient, orm: ReturnType<typeof createOrm>, run: Runner): Transaction {
  const raw = async (text: string, values: unknown[], count = false) => {
    try {
      const result = await connection.query(text, values);
      return count ? result.rowCount : result.rows;
    } catch (error) { return databaseError(error); }
  };
  const models = Object.keys(policies).map(key => {
    const model = key as Model;
    const methods = operations.map(op => [op, async (args: Args = {}) => {
      try {
        if ((op === 'create' || op === 'update') && args.data && !Array.isArray(args.data)) {
          const data = args.data;
          const nested = Object.keys(data).filter(name => Object.hasOwn(relations[model], name));
          if (nested.length) return await run(tx => writeRelated(tx, model, op, args, data, nested));
        }
        return await new Statement(model).run(orm, op, args);
      } catch (error) { return databaseError(error, model); }
    }]);
    return [model, Object.fromEntries(methods)];
  });
  return {
    ...Object.fromEntries(models),
    $queryRaw(query: TemplateStringsArray | Fragment, ...values: unknown[]) {
      const bound = fragment(query, values);
      return raw(bound.text, bound.values);
    },
    $executeRaw(query: TemplateStringsArray | Fragment, ...values: unknown[]) {
      const bound = fragment(query, values);
      return raw(bound.text, bound.values, true);
    },
    $queryRawUnsafe: (text: string, ...values: unknown[]) => raw(text, values),
    $executeRawUnsafe: (text: string, ...values: unknown[]) => raw(text, values, true),
  } as Transaction;
}

// The server creates children after their parent and links existing nodes to roles.
async function writeRelated(tx: Transaction, model: Model, op: 'create' | 'update', args: Args, data: Row, nested: string[]) {
  type Writer = { create(args: Args): Promise<Row>; update(args: Args): Promise<Row>; findUniqueOrThrow(args: Args): Promise<Row> };
  const writers = tx as unknown as Record<Model, Writer>;
  const fields = Object.fromEntries(Object.entries(data).filter(([name]) => !nested.includes(name)));
  const parent = op === 'create' ? await writers[model].create({ data: fields }) :
    await writers[model].update({ where: args.where!, data: fields });
  const primary = new Statement(model).table.primaryKey.columns;
  const where = Object.fromEntries(primary.map(key => [key, parent[key]]));
  for (const name of nested) {
    const link = (relations[model] as Record<string, { local: string; target: Model; foreign: string }>)[name]!;
    const input = data[name] as { create?: Row | Row[]; connect?: Row | Row[] };
    if (!primary.includes(link.local) || !input?.create && !input?.connect) throw new Error('Unsupported nested write');
    const reference = { [link.foreign]: parent[link.local] };
    for (const child of [input.create ?? []].flat()) await writers[link.target].create({ data: { ...child, ...reference } });
    for (const where of [input.connect ?? []].flat()) await writers[link.target].update({ where, data: reference });
  }
  return args.select || args.include ? writers[model].findUniqueOrThrow({ ...args, where }) : parent;
}

async function acquire(pool: pg.Pool, wait: number) {
  const pending = pool.connect();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void pending.then(client => client.release(), () => undefined);
        reject(Object.assign(new Error('Timed out fetching a new connection'), { code: 'P2024' }));
      }, wait);
    })]);
  } finally { clearTimeout(timer); }
}

// Pin ORM plans and the server's explicit PostgreSQL locks to the same session.
export function database(pool: pg.Pool, orm: ReturnType<typeof createOrm>, disconnect: () => Promise<void>): Database {
  const run: Runner = async <T>(fn: (tx: Transaction) => Promise<T>, options: Options = {}) => {
    const client = await acquire(pool, options.maxWait ?? 5000);
    const scoped = createOrm(client);
    let discard = false;
    try {
      const isolation = options.isolationLevel === 'Serializable' ? ' ISOLATION LEVEL SERIALIZABLE' :
        options.isolationLevel === 'RepeatableRead' ? ' ISOLATION LEVEL REPEATABLE READ' : '';
      await client.query('BEGIN' + isolation);
      if (options.timeout) {
        const limit = String(options.timeout);
        await client.query("SELECT set_config('statement_timeout',$1,true), set_config('idle_in_transaction_session_timeout',$1,true)", [limit]);
      }
      const tx = repositories(client, scoped, callback => callback(tx));
      const result = await fn(tx);
      const receipt = await client.query('COMMIT');
      if (receipt.command !== 'COMMIT') throw new Error('Database transaction aborted');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      return databaseError(error);
    } finally {
      try { await scoped.close(); } finally { client.release(discard); }
    }
  };
  return { ...repositories(pool, orm, run), $transaction: run, $disconnect: disconnect };
}
