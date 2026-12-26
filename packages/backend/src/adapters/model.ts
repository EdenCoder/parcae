/**
 * BackendAdapter — Knex + Postgres persistence for Parcae Model.
 *
 * Maps Model classes to Postgres columns by their resolved schemas, and runs each write with its
 * hooks in one transaction.
 */

import {
  CHAINABLE_METHODS,
  dateSafeClone,
  diff,
  encodePointerSegment,
  firstMissingParent,
  isArrayIndexSegment,
  patched,
  pointerSegments,
  same,
  SYM_SERVER_MERGE,
  type ColumnType,
  type Model,
  type ModelAdapter,
  type ModelConstructor,
  type QueryChain,
  type QueryStep,
  type SchemaDefinition,
  type ScopeContext,
  type WithRefs,
} from "@parcae/model";
import equal from "deep-equal";
import type { AddOperation, Operation as PatchOp, RemoveOperation, ReplaceOperation } from "fast-json-patch";
import pluralize from "pluralize";
import { ClientError } from "../helpers";
import { log } from "../logger";
import {
  getHooksFor,
  hook,
  isHooked,
  type HookAction,
  type HookContext,
  type HookTiming,
} from "../routing/hook";
import { attachSchemas, loadCachedSchemas } from "../schema/generate";
import { ensureChangeTriggers, verifyChangeTriggers } from "../services/change-triggers";
import {
  enqueue as globalEnqueue,
  lock as globalLock,
  getRefLoader,
  getRequestUser,
  getRuntimeFlags,
} from "../services/context";
import { fieldPolicyFor, NO_FIELD_POLICY, type FieldPolicy } from "../services/field-policy";
import type { QuerySubscriptionManager } from "../services/subscriptions";
import {
  activeTransactionHandle,
  runAfterCommitIfActive,
  runAfterRollbackIfActive,
  withTransaction,
} from "../services/transactionContext";
import { detectEngine, type Engine } from "./engine";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface BackendServices {
  read: any; // Knex read replica
  write: any; // Knex primary
  /** The most rows one client query may ask for. Default 10,000. */
  maxClientQueryLimit?: number;
}

/** The columns, each with its type, and the indexes that a table has, by table name. */
interface Introspection {
  columns: Map<string, Map<string, string>>;
  indexes: Map<string, Map<string, string>>;
}

type Cleanup = () => Promise<void> | void;

const ROW_COLUMNS = ["id", "createdAt", "updatedAt", "tmp", "data"];

/**
 * Never dropped as obsolete. The search columns stay when a model loses its `searchFields`:
 * dropping them is a migration's decision.
 */
const PARCAE_OWNED_COLUMNS: ReadonlySet<string> = new Set([...ROW_COLUMNS, "_search", "_embedding"]);

const SYSTEM_DATA_KEYS = new Set(["id", "type", "createdAt", "updatedAt", "tmp"]);

/** The Knex column builder of each column type; any other type is a VARCHAR. */
const COLUMN_BUILDERS: Record<string, string> = {
  json: "jsonb",
  text: "text",
  integer: "integer",
  number: "double",
  boolean: "boolean",
  datetime: "datetime",
};

// PostgreSQL encodes the binding count in two bytes.
const MAX_INSERT_BINDINGS = 65_535;

// ─── Client queries ──────────────────────────────────────────────────────────

/** The filters a client may send. Each names a column first. */
const CLIENT_FILTERS = new Set([
  "where",
  "andWhere",
  "orWhere",
  "whereIn",
  "whereNot",
  "whereNotIn",
  "whereNull",
  "whereNotNull",
  "whereBetween",
]);

const CLIENT_OPERATORS = new Set([
  "=",
  "!=",
  "<>",
  "<",
  ">",
  "<=",
  ">=",
  "like",
  "ilike",
  "not like",
  "not ilike",
  "in",
  "not in",
  "is",
  "is not",
  "@>",
]);

const MAX_CLIENT_STEPS = 100;
const MAX_CLIENT_IN_VALUES = 10_000;
const DEFAULT_CLIENT_LIMIT = 25;
const DEFAULT_MAX_CLIENT_LIMIT = 10_000;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function tableName(modelClass: ModelConstructor): string {
  return pluralize(modelClass.type);
}

/** Preserve missing keys, explicit JSON nulls and empty objects. */
export function jsonKeys(db: BackendServices["read"], field: string, keys: readonly string[]) {
  return db.raw(
    `case when jsonb_typeof(??) = 'object' then coalesce(
      (select jsonb_object_agg(key, value) from jsonb_each(??) where key = any(?::text[])),
      '{}'::jsonb
    ) end as ??`,
    [field, field, keys, field],
  );
}

/** Use the model's wire projection for a trusted server query or validated client columns. */
export function publicColumns(
  db: BackendServices["read"],
  model: ModelConstructor,
  columns: readonly string[] = [],
) {
  const { privateFields, publicJson } = model;
  if (!privateFields?.length && !publicJson) return columns.length ? columns : ["*"];

  const all = !columns.length || columns.includes("*");
  const system = model.managed === false ? ["id"] : ROW_COLUMNS;
  const fields = new Set(all ? [...system, ...Object.keys(model.__schema ?? {})] : columns);
  for (const field of privateFields ?? []) fields.delete(field);
  if (!fields.size) return ["id"];
  return [...fields].map((field) => {
    const keys = publicJson?.[field];
    return Array.isArray(keys) ? jsonKeys(db, field, keys) : field;
  });
}

const PATCH_OPS: ReadonlySet<unknown> = new Set(["add", "replace", "remove", "test"]);

/** Ops arrive from clients as JSON: each must be one this adapter writes, at a pointer. */
export function assertPatchOps(ops: readonly unknown[]): asserts ops is PatchOp[] {
  // boundary: client JSON.
  for (const op of ops as readonly ({ op?: unknown; path?: unknown } | null)[]) {
    if (!PATCH_OPS.has(op?.op)) throw new ClientError(`patch: unsupported op "${op?.op}"`);
    if (typeof op!.path !== "string" || !op!.path.startsWith("/")) {
      throw new ClientError("patch: op path must start with '/'");
    }
  }
}

function overflowData(
  data: Record<string, any>,
  schema: SchemaDefinition,
): Record<string, any> {
  const overflow: Record<string, any> = {};
  for (const [key, value] of Object.entries(data)) {
    if (SYSTEM_DATA_KEYS.has(key) || key in schema) continue;
    overflow[key] = value;
  }
  return overflow;
}

function saveState(
  data: Record<string, any>,
  schema: SchemaDefinition,
): Record<string, any> {
  return {
    ...data,
    data: overflowData(data, schema),
  };
}

function saveConflictTests(
  state: Record<string, any>,
  schema: SchemaDefinition,
  ops: readonly PatchOp[],
): PatchOp[] {
  const tests = new Map<string, PatchOp>();
  const addTest = (segments: string[], value: unknown): void => {
    const path = `/${segments.map(encodePointerSegment).join("/")}`;
    tests.set(path, { op: "test", path, value: dateSafeClone(value) });
  };

  for (const op of ops) {
    const segments = pointerSegments(op.path);
    const field = segments[0]!;
    if (resolveColType(schema[field]!) !== "json") continue;
    const inner = segments.slice(1);
    if (inner.length === 0) {
      addTest([field], state[field]);
      continue;
    }

    let cursor = state[field];
    const path = [field];
    for (const segment of inner) {
      if (Array.isArray(cursor)) {
        addTest(path, cursor);
        break;
      }
      if (cursor === null || typeof cursor !== "object") break;
      cursor = cursor[segment];
      path.push(segment);
    }
    if (Array.isArray(cursor)) addTest(path, cursor);
  }

  return [...tests.values(), ...ops];
}
/** An op whose SQL depends on the JSON the row holds. Every field without a column is in one JSON column. */
function isJsonOp(schema: SchemaDefinition, op: PatchOp): boolean {
  const column = schema[pointerSegments(op.path)[0]!];
  return !column || resolveColType(column) === "json";
}

/** The columns a save writes: the model's fields, `tmp`, and `data` for every field without a column. */
function rowSchema(schema: SchemaDefinition): SchemaDefinition {
  return { ...schema, tmp: "string", data: "json" };
}

/** The ops that turn the row `before` into `after`. */
function saveDiff(
  schema: SchemaDefinition,
  before: Record<string, any>,
  after: Record<string, any>,
): PatchOp[] {
  const state = saveState(before, schema);
  const next = saveState(after, schema);
  const columns = rowSchema(schema);
  const ops = Object.entries(columns).flatMap(([field, column]): PatchOp[] => {
    const path = `/${encodePointerSegment(field)}`;
    const value = next[field];
    if (same(state[field], value)) return [];
    if (value === undefined) return [{ op: "remove", path }];
    if (state[field] === undefined) return [{ op: "add", path, value }];
    if (resolveColType(column) === "json") return diff(state[field], value, path);
    return [{ op: "replace", path, value }];
  });
  return saveConflictTests(state, columns, ops);
}

function resolveColType(col: ColumnType): string {
  if (typeof col === "string") return col;
  return col.kind === "ref" ? "string" : "json";
}

/** A field's value as its column stores it. A ref may be given as the model it names. */
function columnValue(column: ColumnType, value: any): unknown {
  if (value === null || value === undefined) return value;
  if (typeof column === "object" && column.kind === "ref") return value.id ?? value;
  const type = resolveColType(column);
  if (type === "json") return JSON.stringify(value);
  return type === "datetime" ? new Date(value) : value;
}

/** The model a row holds. A column wins over a key of its name in `data`, left from before it was one. */
function hydrate<T extends Model>(
  modelClass: ModelConstructor<T>,
  adapter: BackendAdapter,
  { data: overflow, ...row }: Record<string, any>,
): WithRefs<T> {
  const schema: SchemaDefinition = modelClass.__schema ?? {};
  const data: Record<string, any> = { ...row };
  for (const [key, value] of Object.entries(overflow ?? {})) {
    if (!(key in schema)) data[key] = value;
  }
  for (const [key, column] of Object.entries(schema)) {
    const type = resolveColType(column);
    const value = data[key];
    if (type === "datetime" && value) data[key] = new Date(value);
  }
  data.createdAt = new Date(data.createdAt ?? Date.now());
  data.updatedAt = new Date(data.updatedAt ?? Date.now());
  // boundary: every Model has the static `hydrate`; the constructor interface does not declare it.
  return (modelClass as any).hydrate(adapter, data) as WithRefs<T>;
}

/** A model's state as its row: a column for each declared field, and `data` for the others. */
function serialize(model: any, state: Record<string, any> = model.__data): Record<string, any> {
  const schema: SchemaDefinition = model.constructor.__schema ?? {};
  const row: Record<string, any> = {
    id: model.id,
    createdAt: state.createdAt || new Date(),
    updatedAt: new Date(),
    tmp: state.tmp || null,
    data: JSON.stringify(overflowData(state, schema)),
  };
  for (const [key, value] of Object.entries(state)) {
    if (!SYSTEM_DATA_KEYS.has(key) && key in schema) row[key] = columnValue(schema[key]!, value);
  }
  return row;
}

// ─── JSON patches ────────────────────────────────────────────────────────────

type WriteOp = AddOperation<any> | ReplaceOperation<any> | RemoveOperation;

/**
 * The jsonb expression that applies `ops` to `column`, and its bindings. `value` is what the row
 * holds. It follows the ops, so a parent is created where one is missing and never written over.
 */
function jsonPatchSql(
  column: string,
  ops: readonly WriteOp[],
  value: unknown,
): { sql: string; bindings: any[] } {
  let row: Record<string, any> = { [column]: value };
  let sql = "??";
  let bindings: any[] = [column];

  for (const op of ops) {
    const path = pointerSegments(op.path);
    const inner = path.slice(1);
    const missing = firstMissingParent(row, path);
    row = patched(row, [op]);

    if (op.op === "remove") {
      if (!inner.length) [sql, bindings] = ["NULL", []];
      else if (missing === path.length) {
        sql = `(${sql} #- ?::text[])`;
        bindings.push(inner);
      }
      continue;
    }
    if (!inner.length) {
      [sql, bindings] = ["?::jsonb", [JSON.stringify(op.value)]];
      continue;
    }
    for (let depth = missing; depth < path.length; depth++) {
      const empty = isArrayIndexSegment(path[depth]) ? "'[]'::jsonb" : "'{}'::jsonb";
      if (depth === 1) [sql, bindings] = [empty, []];
      else {
        sql = `jsonb_set_lax(${sql}, ?::text[], ${empty}, true, 'use_json_null')`;
        bindings.push(path.slice(1, depth));
      }
    }
    const parent = path.slice(0, -1).reduce<any>((held, segment) => held[segment], row);
    if (op.op === "add" && Array.isArray(parent)) {
      const isAppend = inner.at(-1) === "-";
      sql = `jsonb_insert(${sql}, ?::text[], ?::jsonb, ${isAppend})`;
      bindings.push(isAppend ? [...inner.slice(0, -1), "-1"] : inner);
    } else {
      sql = `jsonb_set_lax(${sql}, ?::text[], ?::jsonb, true, 'use_json_null')`;
      bindings.push(inner);
    }
    bindings.push(JSON.stringify(op.value));
  }
  return { sql, bindings };
}

/** Throws at the first `test` op the row fails. Each reads the row after the ops before it. */
function assertPatchTests(row: Record<string, any>, ops: readonly PatchOp[], status: number): void {
  let state = row;
  const before: PatchOp[] = [];
  for (const op of ops) {
    if (op.op !== "test") {
      before.push(op);
      continue;
    }
    state = patched(state, before.splice(0));
    const actual = pointerSegments(op.path).reduce<any>((value, segment) => value?.[segment], state);
    if (!equal(actual, op.value)) throw new ClientError(`patch test failed at ${op.path}`, status);
  }
}

function managedTables(models: readonly ModelConstructor[]): string[] {
  return models.filter((model) => model.managed !== false).map(tableName);
}

/** A query for the count or the sum of all its rows: without its columns, order and page. */
function allRows(query: any): any {
  return query.clone().clearSelect().clearOrder().clear("limit").clear("offset");
}

// ─── BackendAdapter ──────────────────────────────────────────────────────────

export class BackendAdapter implements ModelAdapter {
  private services: BackendServices;
  private _models = new Map<string, ModelConstructor>();
  private _searchExtensionsReady = false;
  /** The AlloyDB tables that have an `_embedding` column. */
  private _embeddingReady = new Set<string>();

  public subscriptions: QuerySubscriptionManager | null = null;
  public engine: Engine = "postgres";

  constructor(services: BackendServices) {
    const { maxClientQueryLimit: ceiling = DEFAULT_MAX_CLIENT_LIMIT } = services;
    if (!Number.isInteger(ceiling) || ceiling < 1) {
      throw new Error(`maxClientQueryLimit must be an integer >= 1, got ${String(ceiling)}`);
    }
    this.services = { ...services, maxClientQueryLimit: ceiling };
  }

  get read() {
    return activeTransactionHandle() ?? this.services.read;
  }

  get write() {
    return activeTransactionHandle() ?? this.services.write;
  }

  /** The write handle, for the SQL a query chain cannot express. */
  knex(): any {
    return this.write;
  }

  /** Makes models known by type, and gives each the schema `.parcae/schema.json` has for it. */
  registerModels(
    models: ModelConstructor[],
    { projectRoot = process.cwd() }: { projectRoot?: string } = {},
  ): void {
    for (const model of models) this._models.set(model.type, model);
    const cached = loadCachedSchemas(projectRoot);
    if (cached) attachSchemas(cached, models);
    const unknown = models.filter((model) => !model.__schema).map((model) => model.type);
    if (unknown.length) {
      log.warn(`No schema for ${unknown.join(", ")} in ${projectRoot}: a save puts every field in "data"`);
    }
  }

  get modelsByType(): Map<string, ModelConstructor> {
    return this._models;
  }

  async detectEngine(): Promise<Engine> {
    this.engine = await detectEngine(this.write);
    log.info(`Database engine detected: ${this.engine}`);
    return this.engine;
  }

  // ── Transactions ─────────────────────────────────────────────────────

  /** One statement is atomic by itself; more than one, or a hook, needs a transaction. */
  private _atomically<T>(isStatement: boolean, fn: () => Promise<T>): Promise<T> {
    return withTransaction({ knex: this.services.write, isStatement }, fn);
  }

  /** Runs a write. What its hooks gave to `ctx.onError` runs if it, or the transaction around it, fails. */
  private async _tracked<T>(
    label: string,
    isStatement: boolean,
    write: (cleanups: Cleanup[]) => Promise<T>,
  ): Promise<T> {
    const cleanups: Cleanup[] = [];
    const undo = async () => {
      for (const cleanup of cleanups.splice(0).reverse()) {
        try {
          await cleanup();
        } catch (err) {
          log.error(`[parcae/onError] cleanup failed for ${label}:`, err);
        }
      }
    };
    try {
      const result = await this._atomically(isStatement, () => write(cleanups));
      if (cleanups.length) runAfterRollbackIfActive(undo);
      return result;
    } catch (err) {
      await undo();
      throw err;
    }
  }

  /** Runs `fn` in one transaction. Models and raw statements inside it use the same handle. */
  async runInTransaction<T>(fn: (trx: any) => Promise<T>): Promise<T> {
    return this._atomically(false, () => fn(this.write));
  }

  // ── Writes ───────────────────────────────────────────────────────────

  /**
   * Writes one captured model state. A new model inserts its whole row; a loaded one writes only
   * what differs from the row it came from, so another writer's edits survive.
   */
  async save(model: any, data: Record<string, any> = model.__data): Promise<Record<string, any>> {
    const ModelClass = model.constructor;
    const table = tableName(ModelClass);
    const schema: SchemaDefinition = ModelClass.__schema ?? {};
    const isNew = Boolean(model.__isNew);
    const action = isNew ? "create" : "save";
    const label = `${ModelClass.type}:${action}`;
    const snapshot = model.__serverSnapshot ?? data;

    // Hooks get a copy of the captured state; its snapshot is the row before this save.
    const saving = ModelClass.hydrate(this, data);
    saving.__isNew = isNew;
    if (!isNew) saving.__serverSnapshot = snapshot;

    const hasHooks = isHooked(ModelClass.type, action);
    let ops = isNew ? undefined : saveDiff(schema, snapshot, data);
    const isStatement = !hasHooks && !ops?.some((op) => isJsonOp(schema, op));

    return this._tracked(label, isStatement, async (cleanups) => {
      await this.runHooks(saving, action, "lock", { data: { ops }, cleanups });
      await this.runHooks(saving, action, "before", { data: { ops }, cleanups });

      saving.updatedAt = new Date();
      const state = saving.__data;
      let result: Record<string, any>;
      if (isNew) {
        const [row] = await this.write(table)
          .insert(serialize(saving, state))
          .onConflict("id")
          .merge()
          .returning("*");
        result = hydrate(ModelClass, this, row).__data;
      } else {
        // A before hook may have edited the model.
        if (hasHooks) ops = saveDiff(schema, snapshot, state);
        result = await this._writePatch(saving, ops!, rowSchema(schema), {
          isLocked: ops!.some((op) => isJsonOp(schema, op)),
          conflictStatus: 409,
        });
      }

      saving[SYM_SERVER_MERGE](result, state);
      // The merge moved the snapshot to the new row; an after hook compares with the row before.
      if (!isNew) saving.__serverSnapshot = snapshot;
      await this.runHooks(saving, action, "after", { data: { ops, result }, cleanups });
      return result;
    });
  }

  /**
   * Insert new models of one class atomically, splitting statements at PostgreSQL's binding limit.
   * Existing IDs fail; saved database values are merged into each model.
   * Scopes and hooks are skipped: callers own authorization and side effects. Change capture still runs.
   */
  async insertMany(models: readonly Model[]): Promise<void> {
    if (!models.length) return;
    const modelClass = models[0]!.constructor as unknown as ModelConstructor;
    if (models.some((model) => model.constructor !== modelClass || !model.__isNew))
      throw new Error("bulk insert requires new models of one type");
    const snapshots = models.map((model) => dateSafeClone(model.__data));
    const rows = models.map((model, at) => serialize(model, snapshots[at]));
    const batchSize = Math.floor(MAX_INSERT_BINDINGS / new Set(rows.flatMap(Object.keys)).size);
    const saved = await this._atomically(rows.length <= batchSize, async () => {
      const found = new Map<string, Record<string, any>>();
      for (let at = 0; at < rows.length; at += batchSize) {
        const inserted = await this.write(tableName(modelClass))
          .insert(rows.slice(at, at + batchSize))
          .returning("*");
        for (const row of inserted) found.set(row.id, row);
      }
      return found;
    });
    for (const [at, model] of models.entries()) {
      model[SYM_SERVER_MERGE](hydrate(modelClass, this, saved.get(model.id)!).__data, snapshots[at]);
      model.__isNew = false;
    }
  }

  async patch(model: any, ops: PatchOp[]): Promise<Record<string, any> | void> {
    if (!ops.length) return;
    assertPatchOps(ops);
    const { type, __schema: schema = {} } = model.constructor;
    const snapshot = model.__serverSnapshot ?? model.__data;
    // Only the row can answer a test, or say that a parent the snapshot lacks is really missing.
    const isLocked = ops.some(({ op, path }) => {
      const segments = pointerSegments(path);
      return op === "test" || firstMissingParent(snapshot, segments) < segments.length;
    });
    const isStatement = !isLocked && !isHooked(type, "patch");

    return this._tracked(`${type}:patch`, isStatement, async (cleanups) => {
      await this.runHooks(model, "patch", "lock", { data: { ops }, cleanups });
      await this.runHooks(model, "patch", "before", { data: { ops }, cleanups });
      const result = await this._writePatch(model, ops, schema, { isLocked, conflictStatus: 400 });
      await this.runHooks(model, "patch", "after", { data: { ops, result }, cleanups });
      return result;
    });
  }

  /** Applies `ops` to the row in one UPDATE and returns the row it left. */
  private async _writePatch(
    model: any,
    ops: readonly PatchOp[],
    schema: SchemaDefinition,
    { isLocked, conflictStatus }: { isLocked: boolean; conflictStatus: number },
  ): Promise<Record<string, any>> {
    const ModelClass = model.constructor;
    const table = tableName(ModelClass);

    let before = model.__serverSnapshot ?? model.__data;
    if (isLocked) {
      const row = await this.write(table).where("id", model.id).forUpdate().first();
      if (!row) throw new ClientError(`patch: row not found id=${model.id}`);
      before = saveState(hydrate(ModelClass, this, row).__data, schema);
      assertPatchTests(before, ops, conflictStatus);
    }

    const writes = new Map<string, WriteOp[]>();
    for (const op of ops) {
      const [column, ...inner] = pointerSegments(op.path) as [string, ...string[]];
      if (!Object.hasOwn(schema, column)) {
        throw new ClientError(`patch: unknown column "${column}" on model "${ModelClass.type}"`);
      }
      const type = resolveColType(schema[column]!);
      if (type !== "json" && inner.length) {
        throw new ClientError(
          `patch: column "${column}" is ${type}, not json — path must be "/${column}" (got "${op.path}")`,
        );
      }
      // `assertPatchOps` and `saveDiff` leave no other kind of op.
      if (op.op !== "test") writes.set(column, [...(writes.get(column) ?? []), op as WriteOp]);
    }

    const fields: Record<string, any> = { updatedAt: new Date() };
    for (const [column, columnOps] of writes) {
      const type = resolveColType(schema[column]!);
      if (type === "json") {
        const { sql, bindings } = jsonPatchSql(column, columnOps, before[column]);
        fields[column] = this.write.raw(sql, bindings);
        continue;
      }
      const last = columnOps.at(-1)!;
      const value = last.op === "remove" ? null : (last.value ?? null);
      fields[column] = type === "datetime" ? (value ? new Date(value) : null) : value;
    }

    // Drops what `data` still holds from before a field had a column.
    const promoted = [...writes.keys()].filter((key) => key !== "data" && !SYSTEM_DATA_KEYS.has(key));
    if (promoted.length) {
      const data = fields.data ? "?" : "COALESCE(??, '{}'::jsonb)";
      fields.data = this.write.raw(`${data} - ?::text[]`, [fields.data ?? "data", promoted]);
    }

    const [row] = await this.write(table).where("id", model.id).update(fields).returning("*");
    if (!row) throw new ClientError(`patch: row not found id=${model.id}`);
    return hydrate(ModelClass, this, row).__data;
  }

  async remove(model: any): Promise<void> {
    const ModelClass = model.constructor;
    const isStatement = !isHooked(ModelClass.type, "remove");
    await this._tracked(`${ModelClass.type}:remove`, isStatement, async (cleanups) => {
      await this.runHooks(model, "remove", "lock", { cleanups });
      await this.runHooks(model, "remove", "before", { cleanups });
      await this.write(tableName(ModelClass)).where("id", model.id).del();
      await this.runHooks(model, "remove", "after", { cleanups });
    });
  }

  async increment(model: any, field: string, amount = 1): Promise<void> {
    const table = tableName(model.constructor);
    const [row] = await this._atomically<Record<string, any>[]>(true, () =>
      this.write(table).where("id", model.id).increment(field, amount).returning(field),
    );
    if (row) model[field] = row[field];
  }

  async decrement(model: any, field: string, amount = 1): Promise<void> {
    await this.increment(model, field, -amount);
  }

  /** Adds `amount` to a counter on many rows in one statement. Loaded models do not see it. */
  async incrementMany(
    modelClass: ModelConstructor,
    ids: readonly string[],
    field: string,
    amount: number,
  ): Promise<void> {
    if (amount === 0 || ids.length === 0) return;
    await this._atomically(true, () =>
      this.write(tableName(modelClass)).whereIn("id", ids).increment(field, amount),
    );
  }

  // ── Hooks ────────────────────────────────────────────────────────────

  async runHooks(
    model: any,
    action: HookAction,
    timing: HookTiming,
    { data, cleanups }: { data?: Record<string, any>; cleanups?: Cleanup[] } = {},
  ): Promise<void> {
    const { type } = model.constructor;
    const user = getRequestUser() ?? undefined;
    for (const entry of getHooksFor(type, timing, action)) {
      if (!getRuntimeFlags().hooks && !entry.always) continue;
      const ctx: HookContext = {
        model,
        action,
        data,
        user,
        lock: globalLock,
        enqueue: globalEnqueue,
        onError(cleanup) {
          if (!entry.async && cleanups) cleanups.push(cleanup);
          else log.warn(`[hook] ctx.onError() ignored in ${type}:${action}: no write waits for this hook`);
        },
      };
      if (!entry.async) {
        await entry.handler(ctx);
        continue;
      }
      const dispatch = () => {
        void Promise.resolve()
          .then(() => entry.handler(ctx))
          .catch((err) => log.error(`[hook] Async error in ${type}:${action}:`, err));
      };
      if (!runAfterCommitIfActive(dispatch)) dispatch();
    }
  }

  // ── Reads ────────────────────────────────────────────────────────────

  async findById<T extends Model>(
    modelClass: ModelConstructor<T>,
    id: string,
  ): Promise<WithRefs<T> | null> {
    if (!id) return null;
    // In a request, lookups made in one tick become one query.
    const loader = getRefLoader();
    if (loader) return ((await loader.load(modelClass.type, id)) as WithRefs<T> | null) ?? null;
    const row = await this.read(tableName(modelClass)).select("*").where("id", id).first();
    return row ? hydrate(modelClass, this, row) : null;
  }

  /** The rows of one type by id, in one query. A missing id is absent from the map. */
  async batchFindByType(
    type: string,
    ids: string[],
    source: "server" | "client" | "subscription" = "server",
    columns?: readonly string[],
  ): Promise<Map<string, any>> {
    const modelClass = this._models.get(type);
    if (!modelClass || !ids.length) return new Map();
    const db = source === "subscription" ? this.write : this.read;
    const rows: Record<string, any>[] = await db(tableName(modelClass))
      .select(...(source === "server" ? ["*"] : publicColumns(db, modelClass, columns)))
      .whereIn("id", [...new Set(ids)]);
    return new Map(rows.map((row) => [row.id, hydrate(modelClass, this, row)]));
  }

  query<T extends Model>(modelClass: ModelConstructor<T>): QueryChain<WithRefs<T>> {
    return this._buildQuery(modelClass, this.read(tableName(modelClass)));
  }

  /** @internal Execute a compiled subscription query on the primary. */
  async executeSubscriptionQuery(query: QueryChain<any>): Promise<any[]> {
    const { sql, bindings } = query.exec().toSQL();
    const { rows } = await this.write.raw(sql, bindings);
    return rows.map((row: Record<string, any>) => hydrate(query.__modelClass, this, row));
  }

  /** @internal Count a subscribed query on the same primary snapshot source. */
  async executeSubscriptionCount(query: QueryChain<any>): Promise<number> {
    const { sql, bindings } = allRows(query.exec()).count({ total: "*" }).toSQL();
    const { rows } = await this.write.raw(sql, bindings);
    return Number(rows[0].total);
  }

  /**
   * A client's query steps on top of its scope. The scope comes first and no step can widen it. Only
   * known steps run, on columns this caller may name, and no limit passes `maxClientQueryLimit`.
   */
  queryFromClient<T extends Model>(
    modelClass: ModelConstructor<T>,
    scope: Record<string, any>,
    steps: readonly QueryStep[] = [],
    ctx?: ScopeContext,
  ): QueryChain<WithRefs<T>> {
    if (steps.length > MAX_CLIENT_STEPS) {
      throw new ClientError(`__query exceeds ${MAX_CLIENT_STEPS} steps`);
    }
    const policy = fieldPolicyFor(modelClass, ctx);
    const schema = modelClass.__schema ?? {};
    let chain = this.query(modelClass).where(scope);

    // One group, so an `orWhere` cannot reach outside the scope.
    const filters = this._clientFilters(steps, modelClass, policy);
    if (filters.length) chain = chain.where((group: any) => this._replay(group, filters, schema));

    const isPartlyPrivate = Boolean(modelClass.privateFields?.length || modelClass.publicJson);
    const ceiling = this.services.maxClientQueryLimit!;
    const selected: string[] = [];
    let limit = DEFAULT_CLIENT_LIMIT;
    for (const { method, args } of steps) {
      const [first] = args;
      if (method === "clearLimit") limit = ceiling;
      else if (method === "limit") {
        limit = Math.min(Math.max(Number.parseInt(first) || DEFAULT_CLIENT_LIMIT, 1), ceiling);
      } else if (method === "offset") {
        const offset = Number.parseInt(first);
        if (offset >= 0) chain = chain.offset(offset);
      } else if (method === "search") {
        // `selectAll` is false when the public columns are selected below.
        if (typeof first === "string" && first.trim()) chain = (chain as any).search(first, !isPartlyPrivate);
      } else if (method === "orderBy" && first !== undefined && first !== false) {
        this._assertColumn(first, modelClass, policy.own);
        chain = chain.orderBy(...(args as [string]));
      } else if (method === "select") {
        for (const column of args.flat()) {
          if (column !== "*") this._assertColumn(column, modelClass);
          selected.push(column);
        }
      }
    }
    const columns = isPartlyPrivate ? publicColumns(this.read, modelClass, selected) : selected;
    chain = chain.limit(limit);
    return columns.length ? chain.select(...columns) : chain;
  }

  /** Throws unless this caller may name `column`. A field policy limits filters and order, not `select`. */
  private _assertColumn(
    column: unknown,
    { type, __schema: schema = {} }: ModelConstructor,
    denied: ReadonlySet<string> = new Set(),
  ): asserts column is string {
    const isKnown =
      typeof column === "string" &&
      (Object.hasOwn(schema, column) || ["id", "createdAt", "updatedAt"].includes(column));
    if (!isKnown || denied.has(column)) {
      throw new ClientError(`Invalid column "${column}" on model "${type}"`);
    }
  }

  /** The filters among a client's steps, checked. A filter with nothing in it, such as `where({})`, is left out. */
  private _clientFilters(
    steps: readonly QueryStep[],
    modelClass: ModelConstructor,
    policy: FieldPolicy,
  ): QueryStep[] {
    const schema = modelClass.__schema ?? {};
    return steps.flatMap((step): QueryStep[] => {
      const { method, args } = step;
      const [target, value] = args;
      if (!CLIENT_FILTERS.has(method) || target === undefined || target === null) return [];

      if (typeof target === "object" && !Array.isArray(target)) {
        if (Array.isArray(target.__nested)) {
          const group = this._clientFilters(target.__nested, modelClass, policy);
          return [{ method, args: [(query: any) => this._replay(query, group, schema)] }];
        }
        const columns = Object.keys(target);
        for (const column of columns) this._assertColumn(column, modelClass, policy.own);
        return columns.length ? [step] : [];
      }

      if (method.endsWith("In") && value?.length > MAX_CLIENT_IN_VALUES) {
        throw new ClientError(`${method} exceeds ${MAX_CLIENT_IN_VALUES} values`);
      }
      const filter = this._refFilter({ method, args }, schema, policy);
      if (filter) return [filter];
      this._assertColumn(target, modelClass, policy.own);
      if (args.length === 3 && !CLIENT_OPERATORS.has(String(value).toLowerCase())) {
        throw new ClientError(`Invalid operator "${value}"`);
      }
      return [{ method, args }];
    });
  }

  private _replay(query: any, steps: readonly QueryStep[], schema: SchemaDefinition): any {
    return steps.reduce((built, step) => this._applyStep(built, step, schema), query);
  }

  /** Applies one step to a Knex query. On a JSON column, `whereIn` asks for an array that holds one of the values. */
  private _applyStep(query: any, { method, args }: QueryStep, schema: SchemaDefinition): any {
    const [column, values] = args;
    if (!/^(or)?whereIn$/i.test(method) || schema[column] !== "json") return query[method](...args);
    const raw = method === "whereIn" ? "whereRaw" : "orWhereRaw";
    if (!values?.length) return query[raw]("1 = 0");
    return query[raw](
      `(${values.map(() => "?? @> ?::jsonb").join(" OR ")})`,
      values.flatMap((value: unknown) => [column, JSON.stringify([value])]),
    );
  }

  /**
   * A filter on a column of a ref, as a filter on the ref: `where("author.email", v)` becomes
   * `whereIn("author", <ids of the users with that email>)`. Null when the step is not one.
   */
  private _refFilter(
    { method, args }: QueryStep,
    schema: SchemaDefinition,
    policy: FieldPolicy = NO_FIELD_POLICY,
  ): QueryStep | null {
    const filter = /^(and|or)?where(not)?(in)?$/i.exec(method);
    if (!filter || typeof args[0] !== "string") return null;
    const [ref, ...rest] = args[0].split(".");
    const column = rest.join(".");
    const definition = schema[ref!];
    if (!column || typeof definition !== "object" || definition.kind !== "ref") return null;

    const target = this._models.get(definition.target.type) ?? definition.target;
    if (target.__schema) this._assertColumn(column, target, policy.forTarget(target));

    const ids = this.read(tableName(target)).select("id");
    const [, or, not, isList] = filter;
    let isNegated = Boolean(not);
    if (isList) ids.whereIn(column, args[1]);
    else if (args.length < 3) ids.where(column, args[1]);
    else {
      const operator = String(args[1]).toLowerCase();
      if (!CLIENT_OPERATORS.has(operator)) throw new ClientError(`Invalid operator "${args[1]}"`);
      const isUnequal = operator === "!=" || operator === "<>";
      if (isUnequal) isNegated = !isNegated;
      ids.where(column, isUnequal ? "=" : operator, args[2]);
    }
    const prefix = or?.toLowerCase() === "or" ? "orWhere" : "where";
    return { method: `${prefix}${isNegated ? "NotIn" : "In"}`, args: [ref, ids] };
  }

  private _buildQuery<T extends Model>(
    modelClass: ModelConstructor<T>,
    knexQuery: any,
  ): QueryChain<WithRefs<T>> {
    const schema: SchemaDefinition = modelClass.__schema ?? {};
    const next = (query: any) => this._buildQuery(modelClass, query);
    const chain: any = {
      __modelType: modelClass.type,
      __modelClass: modelClass,
      __adapter: this,
      exec: () => knexQuery,
      clone: () => next(knexQuery.clone()),
    };

    for (const method of CHAINABLE_METHODS) {
      chain[method] = (...args: any[]) => {
        // Neither is SQL: the list route embeds the refs, and a live query reads `orderBy(false)`.
        if (method === "expand" || (method === "orderBy" && args[0] === false)) return next(knexQuery);
        if (method === "clearLimit") return next(knexQuery.clear("limit"));
        const step = { method, args };
        return next(this._applyStep(knexQuery, this._refFilter(step, schema) ?? step, schema));
      };
    }

    chain.search = (term: string, selectAll = true) => {
      if (!modelClass.searchFields?.length || !term.trim()) return next(knexQuery);
      if (selectAll) knexQuery.select("*");
      return next(this._applySearch(knexQuery, term, modelClass));
    };

    chain.find = async (): Promise<WithRefs<T>[]> => {
      const rows: Record<string, any>[] = await knexQuery;
      return rows.map((row) => hydrate(modelClass, this, row));
    };

    chain.first = async (): Promise<WithRefs<T> | null> => {
      const row = await knexQuery.first();
      return row ? hydrate(modelClass, this, row) : null;
    };

    chain.count = async (column = "*"): Promise<number> => {
      const [row] = await allRows(knexQuery).count({ total: column });
      return Number(row.total);
    };

    chain.sum = async (column: string): Promise<number> => {
      const [row] = await allRows(knexQuery).sum({ total: column });
      return Number(row.total ?? 0);
    };

    // The ID subquery preserves order and pagination. Only its SQL is used;
    // the enclosing UPDATE runs on the write pool. QueryChain owns the public contract.
    chain.update = async (patch: Record<string, any> | Record<string, any>[]): Promise<number> => {
      if (Array.isArray(patch) && !patch.length) return 0;
      return this._atomically(true, async () => {
        const table = tableName(modelClass);
        const batch = Array.isArray(patch);
        const ids = new Set<string>();
        const now = new Date();
        const rows = (batch ? patch : [patch]).map((input) => {
          const { id, ...fields } = input;
          if (batch) {
            if (typeof id !== "string" || !id || ids.has(id))
              throw new Error("bulk update requires distinct non-empty ids");
            ids.add(id);
          }
          const entries = Object.entries(batch ? fields : input);
          if (!entries.length) throw new Error("bulk update requires a non-empty patch");
          const row: Record<string, any> = batch ? { id } : {};
          const overflow: Record<string, any> = {};
          for (const [key, value] of entries) {
            if (SYSTEM_DATA_KEYS.has(key)) {
              throw new Error(
                `bulk update cannot set system field "${key}" — ` +
                  "updatedAt is stamped automatically; id/createdAt/type are immutable",
              );
            }
            const column = schema[key];
            if (!column) overflow[key] = value;
            // A batch goes to Postgres as one JSON value, its JSON columns included.
            else if (batch && resolveColType(column) === "json") row[key] = value;
            else row[key] = columnValue(column, value);
          }
          row.updatedAt = now;
          if (Object.keys(overflow).length > 0)
            row.data = batch
              ? overflow
              : this.write.raw(`COALESCE(data, '{}'::jsonb) || ?::jsonb`, [
                  JSON.stringify(overflow),
                ]);
          return row;
        });

        // The selection must recheck its predicates after a concurrent writer releases the row.
        const idSubquery = knexQuery.clone().clearSelect().select(`${table}.id`).forUpdate(table);
        // Narrow batches before locking only when this cannot change a limited selection.
        if (batch && knexQuery._single.limit == null && !knexQuery._single.offset)
          idSubquery.whereIn(
            `${table}.id`,
            this.write.select(this.write.raw("value->>'id'")).from('__parcae_changes'),
          );
        // The array is built once. Postgres can rerun a locking IN subquery for every row.
        const query = this.write(table).whereRaw('?? = ANY(ARRAY(?))', [`${table}.id`, idSubquery]);
        if (!batch) return await query.update(rows[0]);

        // The table's composite type owns casts; key presence distinguishes
        // an omitted column from an explicit null in each row's patch.
        const fields = new Set(rows.flatMap(Object.keys));
        fields.delete('id');
        const update = Object.fromEntries(
          [...fields].map((field) => [
            field,
            field === 'data'
              ? this.write.raw(
                  "CASE WHEN incoming.data IS NULL THEN ?? ELSE COALESCE(??, '{}'::jsonb) || incoming.data END",
                  [`${table}.data`, `${table}.data`],
                )
              : this.write.raw(
                  'CASE WHEN jsonb_exists(__parcae_changes.value, ?) THEN ?? ELSE ?? END',
                  [field, `incoming.${field}`, `${table}.${field}`],
                ),
          ]),
        );
        return await query
          .with(
            '__parcae_changes',
            this.write.raw('SELECT value FROM jsonb_array_elements(?::jsonb)', [
              JSON.stringify(rows),
            ]),
          )
          .updateFrom(
            this.write.raw(
              '__parcae_changes CROSS JOIN LATERAL jsonb_populate_record(NULL::??, __parcae_changes.value) AS incoming',
              [table],
            ),
          )
          .whereRaw('?? = ??', [`${table}.id`, 'incoming.id'])
          .update(update);
      });
    };

    return chain as QueryChain<WithRefs<T>>;
  }

  /** Full-text and trigram search, with vector search where the table has embeddings, best match first. */
  _applySearch(query: any, term: string, modelClass: ModelConstructor): any {
    const fields = modelClass.searchFields;
    if (!fields?.length || !term.trim()) return query;
    const name = tableName(modelClass);
    // Quoted, because a type such as "knowledge-entry" puts a hyphen in its table's name.
    const table = `"${name}"`;
    const similarities = fields.map((field) => `similarity(${table}.${field}, ?)`);
    const rank = [
      `ts_rank(${table}._search, websearch_to_tsquery('english', ?)) * 2`,
      `greatest(${similarities.join(", ")})`,
    ];
    const match = [
      `${table}._search @@ websearch_to_tsquery('english', ?)`,
      ...fields.map((field) => `${table}.${field} % ?`),
    ];
    if (this.engine === "alloydb" && this._embeddingReady.has(name)) {
      const distance = `${table}._embedding <=> embedding('gemini-embedding-001', ?)::vector`;
      rank.push(`(1.0 - (${distance})) * 3`);
      match.push(`${distance} < 0.7`);
    }
    // Both expressions name the term once for each match.
    const terms = match.map(() => term);
    return query
      .whereRaw(`(${match.join(" OR ")})`, terms)
      .select(this.write.raw(`(${rank.join(" + ")}) AS _rank`, terms))
      .clearOrder()
      .orderByRaw("_rank DESC");
  }

  // ── Schema ───────────────────────────────────────────────────────────

  private async _introspect(tables: string[], kx: any = this.write): Promise<Introspection> {
    const load = async (sql: string) => {
      const found = new Map<string, Map<string, string>>();
      const { rows } = await kx.raw(sql, [tables]);
      for (const { table, name, type } of rows) {
        found.set(table, (found.get(table) ?? new Map<string, string>()).set(name, type));
      }
      return found;
    };
    return {
      columns: await load(
        `SELECT table_name AS "table", column_name AS name, data_type AS type FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = ANY(?)`,
      ),
      indexes: await load(
        `SELECT tablename AS "table", indexname AS name, 'index' AS type FROM pg_indexes
         WHERE schemaname = current_schema() AND tablename = ANY(?)`,
      ),
    };
  }

  /** Creates a model's table, or adds the columns and indexes it lacks. */
  async ensureTable(
    modelClass: ModelConstructor,
    {
      knex: kx = this.write,
      introspection,
    }: {
      /** A migration's handle, so its DDL rolls back with it. */
      knex?: any;
      /** The boot's read of every table. Only the boot drops columns: a migration may still read them. */
      introspection?: Introspection;
    } = {},
  ): Promise<void> {
    if (modelClass.managed === false) {
      log.info(`skipping schema — model=${modelClass.type} (externally managed)`);
      return;
    }
    log.info(`ensuring schema — model=${modelClass.type}`);
    const table = tableName(modelClass);
    const schema = modelClass.__schema ?? {};
    const found = introspection ?? (await this._introspect([table], kx));
    const columns = found.columns.get(table);
    const indexes = found.indexes.get(table) ?? new Map<string, string>();

    const unreadable = Object.entries(schema)
      .filter(([key, column]) => resolveColType(column) === "json" && /char|text/.test(columns?.get(key) ?? ""))
      .map(([key]) => key);
    if (unreadable.length) {
      throw new Error(
        `${table} keeps JSON field(s) ${unreadable.join(", ")} in text column(s): change them to jsonb in a migration`,
      );
    }
    const obsolete = [...((introspection && columns?.keys()) || [])].filter(
      (column) => !(column in schema) && !PARCAE_OWNED_COLUMNS.has(column),
    );
    const isDropping = process.env.PARCAE_DROP_OBSOLETE_COLUMNS === "true";
    if (obsolete.length) {
      const list = `table=${table} columns=[${obsolete.join(", ")}]`;
      log.info(
        isDropping
          ? `dropping ${obsolete.length} obsolete column(s) — ${list}`
          : `obsolete column(s) detected — ${list} (set PARCAE_DROP_OBSOLETE_COLUMNS=true to remove)`,
      );
    }

    await kx.schema[columns ? "alterTable" : "createTable"](table, (t: any) => {
      const index = (fields: string | string[]) => {
        const name = `${table}_${[fields].flat().join("_")}`;
        if (!indexes.has(name)) t.index(fields, name);
      };
      if (!columns) {
        t.string("id").primary();
        t.jsonb("data");
        t.datetime("createdAt");
        t.datetime("updatedAt");
      }
      if (!columns?.has("tmp")) t.string("tmp", 2048).nullable();
      for (const [key, column] of Object.entries(schema)) {
        if (columns?.has(key) || ROW_COLUMNS.includes(key)) continue;
        const builder = COLUMN_BUILDERS[resolveColType(column)];
        if (builder) t[builder](key);
        else t.string(key, 2048);
      }
      for (const fields of ["createdAt", "updatedAt", ...(modelClass.indexes ?? [])]) index(fields);
      if (isDropping) for (const column of obsolete) t.dropColumn(column);
    });

    if (modelClass.searchFields?.length) {
      await this._ensureSearchSchema(table, modelClass.searchFields, columns, kx);
    }
    log.info(`ensured schema — model=${modelClass.type}`);
  }

  private async _ensureSearchExtensions(): Promise<void> {
    if (this._searchExtensionsReady) return;
    const extensions = ["pg_trgm"];
    if (this.engine === "alloydb") extensions.push("vector", "alloydb_scann CASCADE", "google_ml_integration");
    for (const extension of extensions) {
      await this.write.raw(`CREATE EXTENSION IF NOT EXISTS ${extension}`);
    }
    log.info(`Extensions enabled: ${extensions.join(", ")}`);
    this._searchExtensionsReady = true;
  }

  private async _ensureSearchSchema(
    table: string,
    fields: string[],
    columns: ReadonlyMap<string, string> | undefined,
    kx: any,
  ): Promise<void> {
    await this._ensureSearchExtensions();
    /** Search works without its indexes, only slower. */
    const index = async (name: string, method: string) => {
      try {
        await kx.raw(`CREATE INDEX IF NOT EXISTS ?? ON ?? USING ${method}`, [name, table]);
      } catch (err) {
        log.warn(`search: index ${name} was not created: ${err instanceof Error ? err.message : err}`);
      }
    };

    if (!columns?.has("_search")) {
      // Weights by field order: A counts most.
      const vector = fields.map(
        (field, at) =>
          `setweight(to_tsvector('english', coalesce(${field}::text, '')), '${"ABCD"[Math.min(at, 3)]}')`,
      );
      await kx.raw(
        `ALTER TABLE ?? ADD COLUMN _search tsvector GENERATED ALWAYS AS (${vector.join(" || ")}) STORED`,
        [table],
      );
    }
    await index(`${table}__search_gin`, "gin(_search)");
    for (const field of fields) await index(`${table}_${field}_trgm`, `gin("${field}" gin_trgm_ops)`);

    if (this.engine === "alloydb") {
      if (!columns?.has("_embedding")) {
        await kx.raw("ALTER TABLE ?? ADD COLUMN _embedding vector(768)", [table]);
      }
      await index(
        `${table}__embedding_scann`,
        "scann (_embedding cosine) WITH (num_leaves = 1000, quantizer = 'SQ8')",
      );
      this._embeddingReady.add(table);
    }
    log.info(`search: schema ensured — table=${table} fields=[${fields.join(", ")}] engine=${this.engine}`);
  }

  async ensureAllTables(models: ModelConstructor[]): Promise<void> {
    const introspection = await this._introspect(managedTables(models));
    for (const modelClass of models) await this.ensureTable(modelClass, { introspection });
    if (this.engine === "alloydb") this._registerEmbeddingHooks(models);
    await this.ensureChangeTriggers(models);
  }

  /** Ensure every framework-managed table emits the sole realtime signal. */
  async ensureChangeTriggers(models: ModelConstructor[]): Promise<void> {
    await ensureChangeTriggers({ knex: this.write, tables: managedTables(models) });
  }

  /** Verify out-of-band migrations installed every required trigger. */
  async verifyChangeTriggers(models: ModelConstructor[]): Promise<void> {
    await verifyChangeTriggers({ knex: this.write, tables: managedTables(models) });
  }

  /** On AlloyDB, each save of a searchable model writes its embedding, which Vertex AI makes from SQL. */
  private _registerEmbeddingHooks(models: ModelConstructor[]): void {
    for (const modelClass of models) {
      const { searchFields: fields, managed, type } = modelClass;
      if (!fields?.length || managed === false) continue;
      hook.after(
        modelClass,
        "save",
        async ({ model }: HookContext) => {
          const text = fields.map((field) => model[field] || "").join(" ").trim();
          if (!text) return;
          try {
            await this.write.raw(
              `UPDATE ?? SET _embedding = embedding('gemini-embedding-001', ?)::vector WHERE id = ?`,
              [tableName(modelClass), text, model.id],
            );
          } catch (err) {
            log.warn(`search: no embedding for ${type} ${model.id}: ${err instanceof Error ? err.message : err}`);
          }
        },
        { async: true, priority: 999 },
      );
    }
  }
}
