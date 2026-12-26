/** What a model, its schema, its queries and the adapter that stores it look like. */

import type { Operation as PatchOp } from "fast-json-patch";
import type { Model, WithRefs } from "../Model";

// ─── Column Types ────────────────────────────────────────────────────────────

/** The Postgres column that a TypeScript property type becomes. */
export type PrimitiveColumnType =
  | "string" // VARCHAR(2048)
  | "text" // TEXT
  | "integer" // INTEGER
  | "number" // DOUBLE PRECISION
  | "boolean" // BOOLEAN
  | "datetime" // TIMESTAMP
  | "json"; // JSONB

export type ColumnType =
  | PrimitiveColumnType
  | { kind: "ref"; target: ModelConstructor };

/** The column of each declared field, which ts-morph reads from the class when the backend starts. */
export type SchemaDefinition = Record<string, ColumnType>;

/** One column, or several for a composite index. */
export type IndexDefinition = string | string[];

/**
 * A named shape of a row, built from its own columns on the server and never stored.
 * A read picks it in `select`, whole by its name or by `name.kind`.
 */
export interface DerivedField {
  /** The columns it is built from; read with it, sent only when the read selects them too. */
  from   : readonly string[];
  /** The pieces a read may pick by `name.kind`; a bare `name` picks every one. */
  kinds? : readonly string[];
  read(row: Record<string, unknown>, kinds: ReadonlySet<string>): unknown;
}

// ─── Model Constructor ───────────────────────────────────────────────────────

/** The static side of a model: its metadata and its constructor. `ModelClass` adds the query methods. */
export interface ModelConstructor<T = any> {
  type: string;
  path?: string;
  scope?: ModelScope;
  indexes?: IndexDefinition[];
  managed?: boolean;
  /**
   * The fields that `search()` looks in, the most important first. `ensureTable()` gives them a
   * full-text column, trigram indexes and, on AlloyDB, an embedding.
   */
  searchFields?: string[];
  /** Fields that no client may write. `id`, `type` and the timestamps need no entry. */
  readonlyFields?: readonly string[];
  /** Fields that a client may set when it creates a row and never after. */
  updateReadonlyFields?:
    | readonly string[]
    | ((ctx: ScopeContext) => readonly string[]);
  /** Columns excluded from client reads and from full rows sent through sanitize(). */
  privateFields?: readonly string[];
  /** Only these top-level keys of the named JSON objects are public. */
  publicJson?: Readonly<Record<string, readonly string[]>>;
  /** Shapes a read may select by name; see `DerivedField`. */
  derivedFields?: Readonly<Record<string, DerivedField>>;
  /** How long changes to this model's lists wait for more, in ms. Default 25, and 100 at most. */
  realtime?: { debounceMs?: number; maxWaitMs?: number };
  __schema?: SchemaDefinition;
  new (adapter: ModelAdapter, data?: Record<string, any>): T;
}

/** A model class with its query methods, for a generic function that takes one: `ModelClass<R>`. */
export interface ModelClass<T extends Model> extends ModelConstructor<T> {
  bind(adapter: ModelAdapter): ModelClass<T>;
  create(data?: Record<string, any>): WithRefs<T>;
  findById(id: string): Promise<WithRefs<T> | null>;
  where(...args: any[]): QueryChain<WithRefs<T>>;
  whereRaw(query: string, ...bindings: any[]): QueryChain<WithRefs<T>>;
  whereIn(column: string, values: any[]): QueryChain<WithRefs<T>>;
  whereNot(...args: any[]): QueryChain<WithRefs<T>>;
  whereNotIn(column: string, values: any[]): QueryChain<WithRefs<T>>;
  whereNull(column: string): QueryChain<WithRefs<T>>;
  whereNotNull(column: string): QueryChain<WithRefs<T>>;
  select(...columns: string[]): QueryChain<WithRefs<T>>;
  count(): Promise<number>;
  sum(column: string): Promise<number>;
  search(term: string): QueryChain<WithRefs<T>>;
}

// ─── Scope System ────────────────────────────────────────────────────────────

/** The request that a scope judges. */
export interface ScopeContext {
  user?: { id: string; [key: string]: any } | null;
  params?: Record<string, string>;
  data?: Record<string, any>;
}

/** A change to the query, or for `create` the data to merge. `null` denies. */
export type ScopeResult = ((qb: any) => any) | Record<string, any> | null;

export type ScopeFunction = (ctx: ScopeContext) => ScopeResult;

/** Falsy denies the field. */
export type FieldScopeFunction = (ctx: ScopeContext) => unknown;

export interface ModelScope {
  read?: ScopeFunction;
  create?: ScopeFunction;
  update?: ScopeFunction;
  delete?: ScopeFunction;
  patch?: ScopeFunction;
  /**
   * Which fields a client may filter, order or join by. A denied field is rejected as an unknown
   * column, so a client cannot tell the two apart, and that holds through a ref too:
   * `Post.where("author.email", …)` asks User's entry.
   *
   * It governs the query and `privateFields` the answer. A private field usually wants an entry
   * here as well, or `where("email", "ilike", "a%")` with `count()` reads it letter by letter.
   */
  fields?: Record<string, FieldScopeFunction>;
}

// ─── Query Chain ─────────────────────────────────────────────────────────────

/** One call of a query chain, as a client sends it. */
export interface QueryStep {
  method: string;
  args: any[];
}

/** A query. The backend builds SQL from the calls; a client records them as steps and sends them. */
export interface QueryChain<T> {
  where(...args: any[]): QueryChain<T>;
  andWhere(...args: any[]): QueryChain<T>;
  orWhere(...args: any[]): QueryChain<T>;
  whereIn(column: string, values: any[]): QueryChain<T>;
  whereNot(...args: any[]): QueryChain<T>;
  whereNotIn(column: string, values: any[]): QueryChain<T>;
  whereNull(column: string): QueryChain<T>;
  whereNotNull(column: string): QueryChain<T>;
  whereBetween(column: string, range: [any, any]): QueryChain<T>;
  whereRaw(query: string, ...bindings: any[]): QueryChain<T>;
  orWhereRaw(query: string, ...bindings: any[]): QueryChain<T>;
  orWhereIn(column: string, values: any[]): QueryChain<T>;
  orWhereNull(column: string): QueryChain<T>;
  whereExists(callback: any): QueryChain<T>;

  /** Full-text and fuzzy search in the model's `searchFields`. */
  search(term: string): QueryChain<T>;

  /**
   * `orderBy(false)` is for a reader that looks rows up by id: the read has no ORDER BY, and a live
   * query sends no order, so its list keeps its identity when only fields change. The last call wins.
   */
  orderBy(column: string, direction?: "asc" | "desc"): QueryChain<T>;
  orderBy(emit: false): QueryChain<T>;
  orderByRaw(query: string, ...bindings: any[]): QueryChain<T>;
  limit(count: number): QueryChain<T>;
  offset(count: number): QueryChain<T>;

  select(...columns: string[]): QueryChain<T>;
  distinct(...columns: string[]): QueryChain<T>;
  distinctOn(...columns: string[]): QueryChain<T>;
  groupBy(...columns: string[]): QueryChain<T>;
  groupByRaw(query: string, ...bindings: any[]): QueryChain<T>;
  having(...args: any[]): QueryChain<T>;
  havingRaw(query: string, ...bindings: any[]): QueryChain<T>;

  join(...args: any[]): QueryChain<T>;
  innerJoin(...args: any[]): QueryChain<T>;
  leftJoin(...args: any[]): QueryChain<T>;
  rightJoin(...args: any[]): QueryChain<T>;

  clearOrder(): QueryChain<T>;
  clearSelect(): QueryChain<T>;
  clearLimit(): QueryChain<T>;
  from(table: string): QueryChain<T>;

  /**
   * Puts linked rows in the answer, read together, so a list needs no request for each row:
   *
   *   .expand("file")                   // the whole linked row
   *   .expand("file.url", "file.mime")  // only these fields, with its `id` and `type`
   *
   * The whole row wins when both name one ref. `$file` stays the raw id. It goes one ref deep, and a
   * field that is not a ref, or that the linked model lacks, answers 400. A live query hears of every
   * change to a linked row, also to a field it did not pick.
   */
  expand(...fields: string[]): QueryChain<T>;

  avg(column: string): QueryChain<T>;
  min(column: string): QueryChain<T>;
  max(column: string): QueryChain<T>;
  increment(column: string, amount?: number): QueryChain<T>;
  decrement(column: string, amount?: number): QueryChain<T>;

  find(): Promise<T[]>;
  first(): Promise<T | null>;
  count(): Promise<number>;
  sum(column: string): Promise<number>;

  /**
   * Updates the selected rows in one statement and returns how many. An object applies to every
   * selected row; an array applies each patch to the row of its `id`, where the selection holds it.
   * Schema fields are replaced and other keys merge into the overflow column. `clearLimit()` for all.
   *
   * It runs no hooks and no scopes, so the caller owns both. Live queries still hear of it. The
   * backend only; a grouped query cannot be updated.
   *
   * @example
   * Scene.whereNotNull("generatingAt").clearLimit().update({ generatingAt: null });
   * Scene.where({ project }).clearLimit().update([{ id: first, title: "First" }]);
   */
  update(
    patch:
      | (Partial<T> & Record<string, any>)
      | Array<Partial<T> & Record<string, any> & { id: string }>,
  ): Promise<number>;

  /** @internal The Knex query. */
  exec(): any;
  /** @internal */
  clone(): QueryChain<T>;

  /** @internal The same read, but the server reads its live result again and sends every listener what had drifted. */
  withForceRefresh?(): QueryChain<T>;

  /** @internal The same read, live or once. */
  withSubscribe?(subscribe: boolean): QueryChain<T>;

  /** @internal */ __steps: QueryStep[];
  /** @internal */ __modelType: string;
  /** @internal The source constructor; independent of the projected row type. */
  __modelClass: ModelConstructor;
  /** @internal */ __adapter: ModelAdapter;
  /** @internal False for a read that is not live. */
  __subscribe?: boolean;
}

// ─── Model Adapter ───────────────────────────────────────────────────────────

/** Where rows live: the database on the backend, the API on a client. */
export interface ModelAdapter {
  /**
   * Upserts `data`, the row as it was when `save()` was called. Returns the row as stored, or
   * nothing when it already put it on `model`.
   */
  save(
    model: any,
    data: Record<string, any>,
  ): Promise<Record<string, any> | void>;

  remove(model: any): Promise<void>;

  findById<T extends Model>(
    modelClass: ModelConstructor<T>,
    id: string,
  ): Promise<WithRefs<T> | null>;

  query<T extends Model>(modelClass: ModelConstructor<T>): QueryChain<WithRefs<T>>;

  /** Applies the ops, all or none. Returns as `save` does. */
  patch(
    model: any,
    ops: PatchOp[],
    data: Record<string, any>,
  ): Promise<Record<string, any> | void>;
}

export type { PatchOp };

// ─── Steps ───────────────────────────────────────────────────────────────────

/** The methods that return a chain. */
export const CHAINABLE_METHODS = [
  "select",
  "where",
  "andWhere",
  "orWhere",
  "whereIn",
  "whereNot",
  "whereNotIn",
  "whereNull",
  "whereNotNull",
  "whereBetween",
  "whereRaw",
  "orWhereRaw",
  "orWhereIn",
  "orWhereNull",
  "whereExists",
  "search",
  "orderBy",
  "orderByRaw",
  "groupBy",
  "groupByRaw",
  "having",
  "havingRaw",
  "limit",
  "offset",
  "distinct",
  "distinctOn",
  "join",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "clearOrder",
  "clearSelect",
  "clearLimit",
  "from",
  "avg",
  "min",
  "max",
  "increment",
  "decrement",
  "expand",
] as const;

/** The arguments of a step as data: a nested builder callback becomes the steps it takes. */
export function serializeQueryArgs(args: readonly any[]): any[] {
  return args.map((arg) => {
    if (typeof arg !== "function") return arg;
    const nested: QueryStep[] = [];
    const recorder: any = new Proxy(
      {},
      {
        get: (_target, method) => (...inner: any[]) => {
          if (typeof method === "string") nested.push({ method, args: serializeQueryArgs(inner) });
          return recorder;
        },
      },
    );
    arg(recorder);
    return { __nested: nested };
  });
}

/** Each `.expand(…)` field of `steps` once: `"file"` for the whole linked row, `"file.url"` for one field of it. */
export function extractExpandFields(steps: readonly QueryStep[] | null | undefined): readonly string[] {
  const fields = (steps ?? [])
    .filter(({ method }) => method === "expand")
    .flatMap(({ args }) => args)
    .filter((field): field is string => typeof field === "string")
    .map((field) => field.trim())
    .filter(Boolean);
  return [...new Set(fields)];
}

/** Whether the last `orderBy` of `steps` is `orderBy(false)`, so a live query sends no order. */
export function orderEmissionDisabled(steps: readonly QueryStep[] | null | undefined): boolean {
  const last = steps?.filter(({ method }) => method === "orderBy").at(-1);
  return last?.args.length === 1 && last.args[0] === false;
}

/** `steps` without the expansions, which the server does after the read. */
export function stripExpandSteps(steps: readonly QueryStep[] | null | undefined): QueryStep[] {
  return steps?.filter(({ method }) => method !== "expand") ?? [];
}
