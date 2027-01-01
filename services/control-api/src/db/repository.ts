import type { Rows, RequiredFields, relations } from './contract/models.js';
import type { Fragment } from './sql.js';

export type Model = keyof Rows;
type Links<M extends Model> = typeof relations[M];
type Target<R> = R extends { target: infer T extends Model } ? T : never;
type Related<R, A> = R extends { many: true } ? Result<Target<R>, A>[] :
  Result<Target<R>, A> | (R extends { optional: true } ? null : never);
type Shape<M extends Model, S> = {
  [K in keyof S as S[K] extends false | undefined ? never : K]:
    K extends keyof Rows[M] ? Rows[M][K] : K extends keyof Links<M> ? Related<Links<M>[K], S[K]> :
    K extends '_count' ? S[K] extends { select: infer C } ? { [P in keyof C]: number } : never : never
};
type Result<M extends Model, A> = A extends { select: infer S } ? Shape<M, S> :
  A extends { include: infer I } ? Rows[M] & Shape<M, I> : Rows[M];

type Input<T> = T extends Date ? Date | string : T extends bigint ? bigint | number : T;
type Filter<T> = Input<T> | {
  equals?: Input<T>; not?: Filter<T>; in?: readonly Input<T>[]; notIn?: readonly Input<T>[];
  lt?: Input<T>; lte?: Input<T>; gt?: Input<T>; gte?: Input<T>;
  has?: string; contains?: string; startsWith?: string; endsWith?: string; mode?: 'insensitive';
};
type OneOrMany<T> = T | readonly T[];
type Where<M extends Model> = { [K in keyof Rows[M]]?: Filter<Rows[M][K]> } &
  { [K in keyof Links<M>]?: Where<Target<Links<M>[K]>> | { some?: object; none?: object; isNot?: null } | null } &
  { AND?: OneOrMany<Where<M>>; OR?: readonly Where<M>[]; NOT?: OneOrMany<Where<M>> } &
  { [key: `${string}_${string}`]: unknown };
type Fields<M extends Model> = { [K in keyof Rows[M]]?: Input<Rows[M][K]> | undefined };
type Nested<M extends Model> =
  { [K in keyof Links<M>]?: { create?: OneOrMany<object>; connect?: OneOrMany<object> } };
type Create<M extends Model> = Fields<M> & Pick<Rows[M], RequiredFields[M] & keyof Rows[M]> & Nested<M>;
type Update<M extends Model> = Nested<M> & { [K in keyof Rows[M]]?: Input<Rows[M][K]> | undefined |
  (NonNullable<Rows[M][K]> extends number | bigint ? { increment: number | bigint } : never) };
type Include<M extends Model> = { [K in keyof Links<M>]?: boolean | Query<Target<Links<M>[K]>> } &
  { _count?: { select: Partial<Record<keyof Links<M>, boolean>> } };
type Order<M extends Model> = Partial<Record<keyof Rows[M], 'asc' | 'desc'>>;
type Projection<M extends Model> = { select?: Include<M> & Partial<Record<keyof Rows[M], boolean>>; include?: Include<M> };
type Query<M extends Model> = Projection<M> & {
  where?: Where<M>; distinct?: readonly (keyof Rows[M])[]; orderBy?: OneOrMany<Order<M>>; take?: number; skip?: number;
};
type Unique<M extends Model> = { where: Where<M> } & Projection<M>;
type Count = { count: number };
interface Repository<M extends Model> {
  findMany<const A extends Query<M> = {}>(args?: A): Promise<Result<M, A>[]>;
  findFirst<const A extends Query<M> = {}>(args?: A): Promise<Result<M, A> | null>;
  findFirstOrThrow<const A extends Query<M> = {}>(args?: A): Promise<Result<M, A>>;
  findUnique<const A extends Unique<M>>(args: A): Promise<Result<M, A> | null>;
  findUniqueOrThrow<const A extends Unique<M>>(args: A): Promise<Result<M, A>>;
  count(args?: { where?: Where<M> }): Promise<number>;
  groupBy<const K extends keyof Rows[M], C extends true | { _all: true }>(args: {
    by: readonly K[]; where?: Where<M>; _count: C;
  }): Promise<Array<Pick<Rows[M], K> & { _count: C extends true ? number : { _all: number } }>>;
  create<const A extends Projection<M> & { data: Create<M> }>(args: A): Promise<Result<M, A>>;
  createMany(args: { data: OneOrMany<Create<M>>; skipDuplicates?: boolean }): Promise<Count>;
  update<const A extends Unique<M> & { data: Update<M> }>(args: A): Promise<Result<M, A>>;
  updateMany(args: { where?: Where<M>; data: Update<M> }): Promise<Count>;
  upsert<const A extends Unique<M> & { create: Create<M>; update: Update<M> }>(args: A): Promise<Result<M, A>>;
  delete<const A extends Unique<M>>(args: A): Promise<Result<M, A>>;
  deleteMany(args?: { where?: Where<M> }): Promise<Count>;
}

export type Transaction = { [M in Model]: Repository<M> } & {
  $queryRaw<T = unknown>(query: TemplateStringsArray | Fragment, ...values: unknown[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray | Fragment, ...values: unknown[]): Promise<number>;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
};
export type Options = { isolationLevel?: 'RepeatableRead' | 'Serializable'; timeout?: number; maxWait?: number };
export interface Database extends Transaction {
  $transaction<T>(fn: (tx: Transaction) => Promise<T>, options?: Options): Promise<T>;
  $disconnect(): Promise<void>;
}
export type NodeWhere = Where<'node'>;
export type CronUpdate = Update<'cronJob'>;
export type CronCreate = Create<'cronJob'>;
export type Role = Rows['role'];
export type RoleApplication = Rows['roleApplication'];
export type ManagedCronOccurrence = Rows['managedCronOccurrence'];
export type RemoteCommand = Rows['remoteCommand'];
export type CommandResult = Rows['commandResult'];
export type CommandResourceLease = Rows['commandResourceLease'];
