import { randomBytes } from 'node:crypto';
import { policies, relations } from './contract/models.js';
import { contract, type createOrm } from './orm.js';
import type { Model } from './repository.js';

type Row = Record<string, unknown>;
type Relation = { target: Model; local: string; foreign: string; many: boolean };
type Table = { columns: Record<string, { dataType: string; many?: unknown }>;
  primaryKey: { columns: string[] }; indexes: { columns: string[]; unique: boolean }[] };
type Policy = { table: string; generate?: string; touch?: string };
export type Args = {
  select?: Row; include?: Row; data?: Row | Row[]; where?: Row; orderBy?: Row | Row[];
  take?: number; skip?: number; skipDuplicates?: boolean; create?: Row; update?: Row;
  distinct?: string[]; by?: string[]; _count?: unknown;
};
const tables = contract.storage.namespaces.public.entries.table as unknown as Record<string, Table>;
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const list = <T>(value: T | T[]): T[] => Array.isArray(value) ? value : [value];
const entries = (row: Row = {}) => Object.entries(row).filter(([, value]) => value !== undefined);
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !(value instanceof Date) && !Array.isArray(value);
const compare = new Map(Object.entries({ equals: '=', lt: '<', lte: '<=', gt: '>', gte: '>=' }));
const invalid = (message: string): never => { throw new Error('Invalid repository query: ' + message); };

// Bind every value through Prisma 8's raw SQL plan. The separator cannot occur
// in PostgreSQL identifiers, and no input values enter the statement text.
class Bindings {
  readonly values: string[] = [];
  bind(value: unknown): string {
    if (value === null) return 'NULL';
    if (value === undefined || typeof value === 'object' && !(value instanceof Date)) return invalid('scalar required');
    this.values.push(value instanceof Date ? value.toISOString() : String(value));
    return '\0';
  }

  template(text: string): TemplateStringsArray {
    const parts = text.split('\0');
    if (parts.length !== this.values.length + 1) return invalid('parameter count');
    return Object.assign(parts, { raw: parts });
  }
}

export class Statement {
  readonly table: Table;
  readonly policy: Policy;
  readonly name: string;
  readonly alias: string;
  readonly links: Record<string, Relation>;
  readonly keys: string[][];
  constructor(readonly model: Model, private readonly params = new Bindings(), private readonly depth = 0) {
    this.policy = policies[model];
    this.table = tables[this.policy.table]!;
    this.name = 'public.' + quote(this.policy.table);
    this.alias = 'r' + depth;
    this.links = relations[model];
    this.keys = [this.table.primaryKey.columns, ...this.table.indexes.filter(i => i.unique).map(i => i.columns)];
  }

  private column(key: string) {
    if (!Object.hasOwn(this.table.columns, key)) return invalid('unknown column');
    return this.alias + '.' + quote(key);
  }

  private link(key: string): Relation {
    if (!Object.hasOwn(this.links, key)) return invalid('unknown relation');
    return this.links[key]!;
  }

  private related(key: string) {
    const link = this.link(key);
    const child = new Statement(link.target, this.params, this.depth + 1);
    return { child, link, on: child.column(link.foreign) + ' = ' + this.column(link.local) };
  }

  private filter(column: string, value: unknown): string {
    if (value === null) return column + ' IS NULL';
    if (!object(value)) return column + ' = ' + this.params.bind(value);
    const clauses = entries(value).filter(([op]) => op !== 'mode').map(([op, term]) => {
      if (op === 'not') return 'NOT (' + this.filter(column, term) + ')';
      if (op === 'has') return this.params.bind(term) + ' = ANY(' + column + ')';
      if (op === 'in' || op === 'notIn') {
        if (!Array.isArray(term)) return invalid('list required');
        if (!term.length) return op === 'in' ? 'FALSE' : 'TRUE';
        return column + (op === 'in' ? ' IN (' : ' NOT IN (') + term.map(v => this.params.bind(v)).join(',') + ')';
      }
      if (op === 'equals' && value.mode === 'insensitive') return 'lower(' + column + ') = lower(' + this.params.bind(term) + ')';
      if (['contains', 'startsWith', 'endsWith'].includes(op)) {
        const pattern = (op === 'endsWith' || op === 'contains' ? '%' : '') + String(term) +
          (op === 'startsWith' || op === 'contains' ? '%' : '');
        return column + (value.mode === 'insensitive' ? ' ILIKE ' : ' LIKE ') + this.params.bind(pattern);
      }
      if (op === 'equals' && term === null) return column + ' IS NULL';
      if (!compare.has(op)) return invalid('unknown comparison');
      return column + ' ' + compare.get(op) + ' ' + this.params.bind(term);
    });
    return clauses.join(' AND ') || invalid('empty comparison');
  }

  private predicate(where: Row = {}): string {
    const conditions = entries(where).map(([key, value]): string => {
      if (['AND', 'OR', 'NOT'].includes(key)) {
        const items = list(value).map(v => {
          if (!object(v)) return invalid('logical operand');
          return (key === 'NOT' ? 'NOT ' : '') + '(' + this.predicate(v) + ')';
        });
        return '(' + (items.join(key === 'OR' ? ' OR ' : ' AND ') || (key === 'OR' ? 'FALSE' : 'TRUE')) + ')';
      }
      if (Object.hasOwn(this.links, key)) {
        const { child, on } = this.related(key);
        const condition = object(value) && value.isNot !== null ? value.some ?? value.none ?? value : {};
        return (value === null || object(value) && value.none ? 'NOT ' : '') +
          'EXISTS (SELECT 1 FROM ' + child.name + ' ' + child.alias + ' WHERE ' + on + ' AND ' + child.predicate(condition as Row) + ')';
      }
      if (this.keys.some(fields => fields.length > 1 && fields.join('_') === key) && object(value)) return this.predicate(value);
      return this.filter(this.column(key), value);
    });
    return conditions.join(' AND ') || 'TRUE';
  }

  private unique(where: Row = {}): string[] {
    for (const fields of this.keys) {
      const selector = fields.length === 1 ? where : where[fields.join('_')];
      if (object(selector) && fields.every(k => selector[k] != null && !object(selector[k]))) return fields;
    }
    return invalid('unique key required');
  }

  private page(args: Args): string {
    const order = list(args.orderBy ?? []).flatMap(row => entries(row).map(([field, direction]) => {
      if (direction !== 'asc' && direction !== 'desc') return invalid('sort direction');
      return this.column(field) + ' ' + direction;
    }));
    const size = (n: number) => Number.isSafeInteger(n) && n >= 0 ? this.params.bind(n) : invalid('page size');
    // DISTINCT ON chooses the latest ordered row within each key.
    if (args.distinct?.length) order.unshift(...args.distinct.map(key => this.column(key)));
    return (order.length ? ' ORDER BY ' + order.join(',') : '') +
      (args.take === undefined ? '' : ' LIMIT ' + size(args.take)) +
      (args.skip === undefined ? '' : ' OFFSET ' + size(args.skip));
  }

  // Correlated projections keep nested pagination local to each parent.
  // Serialize int8 as text before JSON conversion so JS never rounds fences.
  private projection(args: Args): string {
    const fields = args.select ?? { ...Object.fromEntries(Object.keys(this.table.columns).map(k => [k, true])), ...args.include };
    const columns = entries(fields).filter(([, v]) => v).map(([key, options]): string => {
      if (Object.hasOwn(this.table.columns, key)) {
        const cast = this.table.columns[key]!.dataType === 'pg/int8' ? '::text' : '';
        return this.column(key) + cast + ' AS ' + quote(key);
      }
      if (key === '_count') {
        const counts = entries((options as Args).select).filter(([, v]) => v).map(([name]) => {
          const { child, on } = this.related(name);
          return '(SELECT count(*) FROM ' + child.name + ' ' + child.alias + ' WHERE ' + on + ') AS ' + quote(name);
        });
        return '(SELECT row_to_json(c) FROM (SELECT ' + counts.join(',') + ') c) AS "_count"';
      }
      const { child, link, on } = this.related(key);
      const nested = child.read(options === true ? {} : options as Args, on);
      return (link.many ? '(SELECT COALESCE(json_agg(x.payload), \'[]\') FROM (' + nested + ') x)' : '(' + nested + ')') + ' AS ' + quote(key);
    });
    return '(SELECT row_to_json(p) FROM (SELECT ' + columns.join(',') + ') p) AS payload';
  }

  private read(args: Args, on = 'TRUE'): string {
    const distinct = args.distinct?.length ? 'DISTINCT ON (' + args.distinct.map(key => this.column(key)).join(',') + ') ' : '';
    return 'SELECT ' + distinct + this.projection(args) + ' FROM ' + this.name + ' ' + this.alias + ' WHERE ' +
      on + ' AND ' + this.predicate(args.where) + this.page(args);
  }

  private decode(row: Row): Row {
    for (const [key, value] of entries(row)) {
      if (value === null) continue;
      const type = this.table.columns[key]?.dataType;
      if (type === 'pg/int8') row[key] = BigInt(String(value));
      if (type === 'pg/timestamp' || type === 'pg/timestamptz') row[key] = new Date(String(value) + (type === 'pg/timestamp' ? 'Z' : ''));
      if (Object.hasOwn(this.links, key)) {
        const child = new Statement(this.link(key).target);
        for (const related of list(value)) child.decode(related as Row);
      }
    }
    return row;
  }

  private value(key: string, value: unknown): string {
    this.column(key);
    if (this.table.columns[key]!.dataType === 'pg/jsonb') return this.params.bind(value === null ? null : JSON.stringify(value));
    if (Array.isArray(value) && this.table.columns[key]!.many)
      return 'ARRAY[' + value.map(v => this.params.bind(v)).join(',') + ']::text[]';
    return this.params.bind(value);
  }

  private assignments(data: Row): string {
    const changes = Object.fromEntries(entries(data));
    const { touch } = this.policy;
    if (touch && Object.keys(changes).length) changes[touch] ??= new Date();
    return entries(changes).map(([key, value]) => {
      const column = this.column(key);
      const expression = object(value) && 'increment' in value && this.table.columns[key]!.dataType !== 'pg/jsonb'
        ? column + ' + ' + this.params.bind(value.increment) : this.value(key, value);
      return quote(key) + ' = ' + expression;
    }).join(',');
  }

  private insert(args: Args): string {
    const { generate, touch } = this.policy;
    const rows = list(args.create ?? args.data!).map(data => {
      const row = Object.fromEntries(entries(data));
      if (generate) row[generate] ??= 'c' + randomBytes(12).toString('hex');
      if (touch) row[touch] ??= new Date();
      return row;
    });
    const fields = [...new Set(rows.flatMap(row => Object.keys(row)))];
    const tuples = rows.map(row => '(' + fields.map(k => Object.hasOwn(row, k) ? this.value(k, row[k]) : 'DEFAULT').join(',') + ')');
    let text = 'INSERT INTO ' + this.name + ' AS ' + this.alias + ' (' + fields.map(quote).join(',') + ') VALUES ' + tuples.join(',');
    if (args.skipDuplicates) text += ' ON CONFLICT DO NOTHING';
    if (args.create) {
      const keys = this.unique(args.where);
      const changes = this.assignments(args.update!);
      text += ' ON CONFLICT (' + keys.map(quote).join(',') + ') DO UPDATE SET ' +
        (changes || quote(keys[0]!) + ' = ' + this.column(keys[0]!));
    }
    return text;
  }

  async run(db: ReturnType<typeof createOrm>, op: string, args: Args = {}): Promise<unknown> {
    let text: string, prefix = '';
    const many = op.endsWith('Many');
    if (op.startsWith('findUnique') || op === 'delete' || op === 'update') this.unique(args.where);
    if (op.startsWith('find')) {
      text = this.read(many ? args : { ...args, take: 1 });
    } else if (op === 'count' || op === 'groupBy') {
      const fields = (args.by ?? []).map(k => this.column(k));
      const count = args._count && args._count !== true ? "json_build_object('_all',count(*))" : 'count(*)';
      text = 'SELECT row_to_json(g) AS payload FROM (SELECT ' + [...fields, count + ' AS "_count"'].join(',') +
        ' FROM ' + this.name + ' ' + this.alias + ' WHERE ' + this.predicate(args.where) +
        (fields.length ? ' GROUP BY ' + fields.join(',') : '') + ') g';
    } else {
      if (op.startsWith('delete')) text = 'DELETE FROM ' + this.name + ' ' + this.alias + ' WHERE ' + this.predicate(args.where);
      else if (op.startsWith('update')) {
        const changes = this.assignments(args.data as Row);
        if (!changes) return many ? { count: 0 } : new Statement(this.model).run(db, 'findUniqueOrThrow', args);
        text = 'UPDATE ' + this.name + ' ' + this.alias + ' SET ' + changes + ' WHERE ' + this.predicate(args.where);
      } else {
        if (Array.isArray(args.data) && !args.data.length) return { count: 0 };
        text = this.insert(args);
      }
      if (many) {
        const plan = db.raw.sql(this.params.template(text), ...this.params.values).affectedCount().build();
        return { count: Number((await db.execute(plan)).affectedRows) };
      }
      prefix = 'WITH changed AS (' + text + ' RETURNING *) ';
      text = 'SELECT ' + this.projection(args) + ' FROM changed ' + this.alias;
    }
    const statement = prefix + 'SELECT payload::text AS result FROM (' + text + ') result_rows';
    const plan = db.raw.sql(this.params.template(statement), ...this.params.values).returnsRow({ result: 'pg/text@1' }).build();
    const rows = (await db.query(plan).toArray()).map(r => this.decode(JSON.parse(r.result)));
    if (op === 'count') return rows[0]!._count;
    if (many || op === 'groupBy') return rows;
    if (!rows.length && op !== 'findFirst' && op !== 'findUnique') throw Object.assign(new Error('Record not found'), { code: 'P2025' });
    return rows[0] ?? null;
  }
}
