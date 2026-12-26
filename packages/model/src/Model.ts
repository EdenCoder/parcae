/**
 * The base class of every model. The instance holds its own data, and each write is explicit:
 *
 *   - `save()` upserts the whole document.
 *   - `stage(ops)` applies RFC 6902 ops here only.
 *   - `patch(ops)` stages the ops, then sends them.
 *   - `flush()` sends what differs from `__serverSnapshot`, the row as the server last had it.
 *
 * `"operations"` reports staged, patched and effective remote ops with the model's revision. A
 * direct field write reports nothing.
 *
 * Row data is immutable: write it with `stage()`, `patch()` or a top-level assignment, never in
 * place. Every write and merge copies only the path it changes and keeps each equal value, so
 * `===` says whether a value changed, and the snapshot shares every value on which the server and
 * the row agree.
 */

import { EventEmitter } from "eventemitter3";
import ShortId from "short-unique-id";
import {
  diff,
  same,
  share,
  patched,
  pointerSegments,
  encodePointerSegment,
} from "./patch";
import {
  CHAINABLE_METHODS,
  extractExpandFields,
  serializeQueryArgs,
  type DerivedField,
  type ModelAdapter,
  type ModelConstructor,
  type QueryChain,
  type SchemaDefinition,
  type PatchOp,
  type QueryStep,
  type ScopeContext,
} from "./adapters/types";

export type ModelOperationSource = "local" | "remote";

export interface ModelOperationsEvent {
  readonly ops: readonly PatchOp[];
  readonly source: ModelOperationSource;
  readonly revision: number;
}

// ─── ID Generation ───────────────────────────────────────────────────────────

const uid = new ShortId({ length: 20 });

export function generateId(): string {
  return uid.rnd();
}

// ─── Symbols for internal state (never collide with data properties) ─────────

const SYM_ADAPTER = Symbol("parcae:adapter");
/** How many writes of each RFC 6902 path are in flight. */
const SYM_PATCHING = Symbol("parcae:patching");
/** The document as the server last had it. */
const SYM_SNAPSHOT = Symbol("parcae:serverSnapshot");
/** The constructor's data, until the subclass's field initializers have run and `_apply()` takes it. */
const SYM_PENDING_DATA = Symbol("parcae:pendingData");
/** The last write that waits, so an instance sends one at a time. */
const SYM_WRITE_LANE = Symbol("parcae:writeLane");
/** The ref fields that the schema or the row's `$field` keys name. */
const SYM_REF_FIELDS = Symbol("parcae:refFields");
/** Marks the plain object an expanded ref holds. */
export const SYM_EXPANDED_REF = Symbol.for("parcae:expandedRef");

const classAdapters = new WeakMap<ModelConstructor, ModelAdapter>();
const boundSources = new WeakMap<ModelConstructor, ModelConstructor>();
const adapterBindings = new WeakMap<
  ModelAdapter,
  WeakMap<ModelConstructor, ModelConstructor>
>();
const adapterWaiters = new Map<
  ModelConstructor,
  {
    promise: Promise<ModelAdapter>;
    resolve: (adapter: ModelAdapter) => void;
  }
>();

/** Merges a server row: local edits since the snapshot stay, and what the server dropped goes. */
export const SYM_SERVER_MERGE = Symbol("parcae:serverMerge");

/** Applies the server's ops, those below an expanded ref too. */
export const SYM_SERVER_PATCH = Symbol("parcae:serverPatch");

/** Counts the changes of a row; the SDK's `revision(row)` reads it. */
export const SYM_VERSION = Symbol("parcae:version");

// ─── Batched `"change"` emission for server merges ───────────────────────────
//
// One server frame can merge into every row of a list. Each row that changed emits once, in the
// next microtask, so React commits the frame in one render. `patch()` emits at once: it is one
// row, and optimistic UI waits for it.
const pendingChangeEmits = new Set<Model>();
let flushScheduled = false;

function flushChangeEmits(): void {
  flushScheduled = false;
  // A listener may merge again; that row waits for the next microtask.
  const drain = Array.from(pendingChangeEmits);
  pendingChangeEmits.clear();
  let firstError: unknown;
  for (const model of drain) {
    try {
      model.emit("change");
    } catch (err) {
      firstError ??= err;
    }
  }
  if (firstError !== undefined) throw firstError;
}

function scheduleChangeEmit(model: Model): void {
  pendingChangeEmits.add(model);
  if (!flushScheduled) {
    flushScheduled = true;
    queueMicrotask(flushChangeEmits);
  }
}

// ─── Keys that should NOT be treated as data ─────────────────────────────────

const INSTANCE_METHODS = new Set([
  "save",
  "stage",
  "patch",
  "flush",
  "remove",
  "refresh",
  "sanitize",
  "toJSON",
  "get",
  "constructor",
  "__savingCount",
  "__isNew",
]);

const EVENTEMITTER_KEYS = new Set([
  "emit",
  "on",
  "off",
  "once",
  "removeListener",
  "removeAllListeners",
  "listeners",
  "listenerCount",
  "addListener",
  "eventNames",
  "_events",
  "_eventsCount",
]);

/** Whether an own key of an instance holds row data. */
function isDataKey(key: string): boolean {
  return !/^[_$]/.test(key) && !EVENTEMITTER_KEYS.has(key) && !INSTANCE_METHODS.has(key);
}

/** Data that the framework sets, so no diff holds it. */
const SYSTEM_DATA_KEYS = new Set([
  "id",
  "type",
  "createdAt",
  "updatedAt",
  "tmp",
]);

// ─── Lazy Query Chain ────────────────────────────────────────────────────────
//
// A chain records its steps and asks for the adapter only when it reads, so a React component can
// build one before its provider mounts.

function getBoundAdapter(
  modelClass: ModelConstructor,
): ModelAdapter | null {
  let current: object | null = modelClass;
  while (current && current !== Function.prototype) {
    const adapter = classAdapters.get(current as ModelConstructor);
    if (adapter) return adapter;
    current = Object.getPrototypeOf(current);
  }
  return null;
}

function resolveAdapterWaiters(): void {
  for (const [modelClass, waiter] of adapterWaiters) {
    const adapter = getBoundAdapter(modelClass);
    if (!adapter) continue;
    adapterWaiters.delete(modelClass);
    waiter.resolve(adapter);
  }
}

function waitForClassAdapter(modelClass: ModelConstructor): Promise<ModelAdapter> {
  const adapter = getBoundAdapter(modelClass);
  if (adapter) return Promise.resolve(adapter);
  let waiter = adapterWaiters.get(modelClass);
  if (!waiter) {
    let resolve!: (adapter: ModelAdapter) => void;
    const promise = new Promise<ModelAdapter>((done) => {
      resolve = done;
    });
    waiter = { promise, resolve };
    adapterWaiters.set(modelClass, waiter);
  }
  return waiter.promise;
}

function bindModelClass<T extends ModelConstructor>(
  modelClass: T,
  adapter: ModelAdapter,
): T {
  if (getBoundAdapter(modelClass) === adapter && classAdapters.has(modelClass)) {
    return modelClass;
  }
  const source = boundSources.get(modelClass) ?? modelClass;
  let bindings = adapterBindings.get(adapter);
  if (!bindings) {
    bindings = new WeakMap();
    adapterBindings.set(adapter, bindings);
  }
  const existing = bindings.get(source);
  if (existing) return existing as T;
  const BoundModel = class extends (source as typeof Model) {};
  classAdapters.set(BoundModel, adapter);
  boundSources.set(BoundModel, source);
  bindings.set(source, BoundModel);
  resolveAdapterWaiters();
  return BoundModel as unknown as T;
}

/** The arguments as a key names them. A callback written for Knex's `this` cannot be recorded. */
export function serializeLazyQueryArgs(args: any[]): any[] {
  try {
    return serializeQueryArgs(args);
  } catch {
    return [{ __nested: "__opaque__" }];
  }
}

function lazyQuery<T extends Model>(
  modelClass: ModelConstructor<T>,
  steps: any[] = [],
  keySteps: any[] = [],
  capturedAdapter: ModelAdapter | null = getBoundAdapter(modelClass),
  options: { forceRefresh?: boolean; subscribe?: boolean } = {},
): QueryChain<WithRefs<T>> {
  const chain: any = {};

  for (const method of CHAINABLE_METHODS) {
    chain[method] = (...args: any[]) =>
      lazyQuery(
        modelClass,
        [...steps, { method, args }],
        [...keySteps, { method, args: serializeLazyQueryArgs(args) }],
        capturedAdapter,
        options,
      );
  }

  const resolve = async (): Promise<QueryChain<WithRefs<T>>> => {
    const adapter =
      capturedAdapter ??
      getBoundAdapter(modelClass) ??
      (await waitForClassAdapter(modelClass));
    let q = adapter.query(modelClass);
    if (options.forceRefresh) q = q.withForceRefresh?.() ?? q;
    if (options.subscribe !== undefined) q = q.withSubscribe?.(options.subscribe) ?? q;
    for (const step of steps) {
      q = (q as any)[step.method](...step.args);
    }
    return q;
  };

  chain.withForceRefresh = () =>
    lazyQuery(modelClass, steps, keySteps, capturedAdapter, { ...options, forceRefresh: true });
  chain.withSubscribe = (subscribe: boolean) =>
    lazyQuery(modelClass, steps, keySteps, capturedAdapter, { ...options, subscribe });

  chain.find = async () => (await resolve()).find();
  chain.first = async () => (await resolve()).first();
  chain.count = async () => (await resolve()).count();
  chain.sum = async (column: string) => (await resolve()).sum(column);
  chain.update = async (patch: Parameters<QueryChain<WithRefs<T>>['update']>[0]) =>
    (await resolve()).update(patch);

  chain.__steps = keySteps;
  chain.__modelType = modelClass.type;
  chain.__modelClass = modelClass;
  chain.__adapter = capturedAdapter;
  if (options.subscribe !== undefined) chain.__subscribe = options.subscribe;

  return chain as QueryChain<WithRefs<T>>;
}

// ─── Row helpers ─────────────────────────────────────────────────────────────

/** A deep copy of `value` that holds each `Date` as its ISO string. */
export function dateSafeClone(value: any): any {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(dateSafeClone);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, dateSafeClone(item)]));
}

/**
 * The version of one row as a client holds it: its `updatedAt` and each
 * expanded ref's, in `refs` order. A resync compares it to skip rows
 * the client already has. A write in the same millisecond as the last
 * one keeps the version, so it reaches a client only as a patch.
 */
export function rowVersion(row: Record<string, any>, refs: readonly string[]): string {
  const stamp = (value: unknown) => {
    if (value === null || value === undefined) return "";
    const time = new Date(value as string).getTime();
    return Number.isFinite(time) ? String(time) : String(value);
  };
  return [row.updatedAt, ...refs.map((ref) => row[ref]?.updatedAt)].map(stamp).join(":");
}

/** The rows a read holds, by id, at the version a resync compares; `steps` name the refs it expands. */
export function holdings(
  rows: readonly Record<string, any>[],
  steps: QueryStep[] | undefined,
): Record<string, string> {
  const refs = [...new Set(extractExpandFields(steps).map((field) => field.split(".")[0]!))].sort();
  return Object.fromEntries(rows.map((row) => [row.id, rowVersion(row, refs)]));
}

/** The server's order of rows it resent, else held; null when it names a row neither has. */
export function heldInOrder<T extends { id?: string }>(
  held: readonly T[],
  fresh: readonly T[],
  ids: readonly string[],
): T[] | null {
  const byId = new Map([...held, ...fresh].map((row) => [row.id, row]));
  const next = ids.map((id) => byId.get(id));
  return next.every(Boolean) ? (next as T[]) : null;
}

function rawReferenceId(value: unknown): string | null {
  if (typeof value === "string") return value || null;
  if (value && typeof value === "object" && typeof (value as any).id === "string") {
    return (value as any).id || null;
  }
  return null;
}

/** The server's row with the local edits made since `baselineData` replayed on top. */
function mergeServerWithLocalChanges(
  serverData: Record<string, any>,
  baselineData: Record<string, any>,
  currentData: Record<string, any>,
): Record<string, any> {
  const localOps = diff(baselineData, currentData);
  return localOps.length === 0 ? serverData : patched(serverData, localOps);
}

/** The top-level fields that `ops` write. */
function topLevelKeys(ops: readonly PatchOp[]): Set<string> {
  const keys = new Set<string>();
  for (const op of ops) {
    if (op.op === "test") continue;
    const top = pointerSegments(op.path)[0];
    if (top !== undefined) keys.add(top);
    if (op.op === "move") {
      const fromTop = pointerSegments(op.from)[0];
      if (fromTop !== undefined) keys.add(fromTop);
    }
  }
  return keys;
}

// ─── Model Class ─────────────────────────────────────────────────────────────

export class Model extends EventEmitter {
  // Set in `_apply()`.
  declare id: string;
  declare createdAt: Date | string;
  declare updatedAt: Date | string;
  /** The id a client gave a row before the server knew it. */
  declare tmp?: string;

  /** The writes in flight. */
  __savingCount: number = 0;

  /** Whether the server has never had this row. */
  __isNew: boolean = false;

  declare [SYM_ADAPTER]: ModelAdapter;
  declare [SYM_PATCHING]: Map<string, number>;
  declare [SYM_SNAPSHOT]: Record<string, any>;
  declare [SYM_PENDING_DATA]: Record<string, any> | undefined;
  declare [SYM_WRITE_LANE]: Promise<void> | null | undefined;
  declare [SYM_REF_FIELDS]: Set<string>;
  declare [SYM_VERSION]: number;

  // ── Static ─────────────────────────────────────────────────────────

  /**
   * The model's name, singular and lowercase. `pluralize(type)` is its table, its route and the key
   * of its list answers, and each projection of a row carries it as `type`.
   */
  static type: string = "";
  static path?: string;
  static scope?: {
    read?: (ctx: any) => any;
    create?: (ctx: any) => any;
    update?: (ctx: any) => any;
    delete?: (ctx: any) => any;
    patch?: (ctx: any) => any;
    /** Per-field query policy — see `ModelScope["fields"]`. */
    fields?: Record<string, (ctx: any) => any>;
  };
  static indexes?: (string | string[])[];
  static searchFields?: string[];
  static managed: boolean = true;
  /**
   * Fields that no client may write: counters, owners, and states only the server moves. The routes
   * drop them from a body; `id`, `type` and the timestamps need no entry. Server code still writes them.
   */
  static readonly readonlyFields: readonly string[] = [];
  /** Fields that a client may set when it creates a row and never after: `PUT` drops them, `PATCH` refuses them. */
  static readonly updateReadonlyFields:
    | readonly string[]
    | ((ctx: ScopeContext) => readonly string[]) = [];
  /** Columns excluded from client reads and from full rows sent through sanitize(). */
  static readonly privateFields: readonly string[] = [];
  /** Only these top-level keys of the named JSON objects are public. */
  static readonly publicJson?: Readonly<Record<string, readonly string[]>>;
  /**
   * Named shapes of a row, built from its columns on the server after
   * `sanitize()` and never stored. A read picks one in `select`: by
   * its name, or by `name.kind` for one of its `kinds`. Name a shape
   * for what it is, never for the client that reads it.
   */
  static readonly derivedFields: Readonly<Record<string, DerivedField>> = {};
  /** @internal */
  static __schema?: SchemaDefinition;

  /** Sets the default adapter, once. A second one belongs to a class from `bind()`. */
  static use(adapter: ModelAdapter): void {
    const modelClass = this as unknown as ModelConstructor;
    const ownAdapter = classAdapters.get(modelClass);
    if (ownAdapter && ownAdapter !== adapter) {
      throw new Error(
        "Adapter already set for this model context. Use Model.bind(adapter) for an independent context.",
      );
    }
    if (!ownAdapter) classAdapters.set(modelClass, adapter);
    resolveAdapterWaiters();
  }

  /** A subclass that uses `adapter`. */
  static bind<T extends typeof Model>(this: T, adapter: ModelAdapter): T {
    return bindModelClass(this as unknown as ModelConstructor, adapter) as T;
  }

  static getAdapter(): ModelAdapter {
    const adapter = getBoundAdapter(
      this as unknown as ModelConstructor,
    );
    if (!adapter) {
      throw new Error(
        "No adapter bound. Call Model.use(adapter) once or use ModelClass.bind(adapter).",
      );
    }
    return adapter;
  }

  static hasAdapter(): boolean {
    return getBoundAdapter(this as unknown as ModelConstructor) !== null;
  }

  // ── Static Query Methods ───────────────────────────────────────────

  /** A new row, not yet saved. `data` wins over the subclass's field initializers. */
  static create<T extends Model>(
    this: ModelConstructor<T>,
    data?: Record<string, any>,
  ): WithRefs<T> {
    const instance = new this(
      Model.getAdapter.call(this as unknown as typeof Model),
      data,
    );
    instance._apply();
    instance.__isNew = true;
    return instance as WithRefs<T>;
  }

  /** A row the server already has. */
  static hydrate<T extends Model>(
    this: ModelConstructor<T>,
    adapter: ModelAdapter,
    data: Record<string, any>,
  ): WithRefs<T> {
    const instance = new this(adapter, data);
    instance._apply();
    return instance as WithRefs<T>;
  }

  static findById<T extends Model>(
    this: ModelConstructor<T>,
    id: string,
  ): Promise<WithRefs<T> | null> {
    return Model.getAdapter
      .call(this as unknown as typeof Model)
      .findById(this, id);
  }

  static where<T extends Model>(
    this: ModelConstructor<T>,
    ...args: any[]
  ): QueryChain<WithRefs<T>> {
    return lazyQuery(this).where(...args);
  }

  static whereRaw<T extends Model>(
    this: ModelConstructor<T>,
    query: string,
    ...bindings: any[]
  ): QueryChain<WithRefs<T>> {
    return lazyQuery(this).whereRaw(query, ...bindings);
  }

  static whereIn<T extends Model>(
    this: ModelConstructor<T>,
    column: string,
    values: any[],
  ): QueryChain<WithRefs<T>> {
    return lazyQuery(this).whereIn(column, values);
  }

  static whereNot<T extends Model>(
    this: ModelConstructor<T>,
    ...args: any[]
  ): QueryChain<WithRefs<T>> {
    return lazyQuery(this).whereNot(...args);
  }

  static whereNotIn<T extends Model>(
    this: ModelConstructor<T>,
    column: string,
    values: any[],
  ): QueryChain<WithRefs<T>> {
    return lazyQuery(this).whereNotIn(column, values);
  }

  static whereNull<T extends Model>(
    this: ModelConstructor<T>,
    column: string,
  ): QueryChain<WithRefs<T>> {
    return lazyQuery(this).whereNull(column);
  }

  static whereNotNull<T extends Model>(
    this: ModelConstructor<T>,
    column: string,
  ): QueryChain<WithRefs<T>> {
    return lazyQuery(this).whereNotNull(column);
  }

  static select<T extends Model>(
    this: ModelConstructor<T>,
    ...columns: string[]
  ): QueryChain<WithRefs<T>> {
    return lazyQuery(this).select(...columns);
  }

  static count<T extends Model>(this: ModelConstructor<T>): Promise<number> {
    return lazyQuery(this).count();
  }

  static sum<T extends Model>(
    this: ModelConstructor<T>,
    column: string,
  ): Promise<number> {
    return lazyQuery(this).sum(column);
  }

  static search<T extends Model>(
    this: ModelConstructor<T>,
    term: string,
  ): QueryChain<WithRefs<T>> {
    return lazyQuery(this).search(term);
  }

  /**
   * Use `create()` or `hydrate()`. A subclass's field initializers run after this constructor and
   * would overwrite the data, so `_apply()` applies it once they have.
   */
  constructor(adapter: ModelAdapter, data?: Record<string, any>) {
    super();
    this[SYM_ADAPTER] = adapter;
    this[SYM_PATCHING] = new Map<string, number>();
    this[SYM_SNAPSHOT] = {};
    this[SYM_REF_FIELDS] = new Set();
    this[SYM_VERSION] = 0;
    if (data) this[SYM_PENDING_DATA] = data;
  }

  /** @internal Puts the constructor's data over the field initializers. */
  _apply(): void {
    const data = this[SYM_PENDING_DATA] ?? {};
    delete this[SYM_PENDING_DATA];

    // Always set, so a new instance has an id and timestamps. `type` lives on the constructor.
    const nowIso = new Date().toISOString();
    this.id = data.id ?? generateId();
    this.createdAt = data.createdAt ?? nowIso;
    this.updatedAt = data.updatedAt ?? nowIso;
    if (data.tmp !== undefined) this.tmp = data.tmp;

    const schema = (this.constructor as typeof Model).__schema;
    const refFields = new Set<string>();
    if (schema) {
      for (const [field, col] of Object.entries(schema)) {
        if (typeof col === "object" && col !== null && "kind" in col && col.kind === "ref") {
          refFields.add(field);
        }
      }
    } else {
      // A client has no schema, but a row on the wire names each ref twice: `field` and `$field`.
      for (const key of Object.keys(data)) {
        if (!key.startsWith("$") || key.length === 1) continue;
        const field = key.slice(1);
        if (Object.hasOwn(data, field)) refFields.add(field);
      }
    }
    this[SYM_REF_FIELDS] = refFields;
    for (const field of refFields) {
      this._installRefField(
        field,
        data[field] ?? data[`$${field}`] ?? (this as any)[field] ?? null,
      );
    }

    // The rest overwrites the field initializers. A `$field` key would write its ref through the
    // raw-id accessor's setter, so it is left out.
    for (const [key, value] of Object.entries(data)) {
      if (SYSTEM_DATA_KEYS.has(key) || refFields.has(key) || key.startsWith("$")) continue;
      (this as any)[key] = value;
    }

    // Without a schema any field may be a ref, so each gets its `$field`.
    for (const key of Object.keys(this)) {
      if (isDataKey(key) && !SYSTEM_DATA_KEYS.has(key)) this._installRawAccessor(key);
    }

    this[SYM_SNAPSHOT] = this.__data;
  }

  /** Keep an expanded object or raw id on the field and expose its raw id at `$field`. */
  private _installRefField(field: string, incoming: unknown): void {
    this[SYM_REF_FIELDS].add(field);
    const v =
      incoming instanceof Model
        ? incoming
        : incoming && typeof incoming === "object" && typeof (incoming as any).id === "string"
        ? this._markExpandedRef(incoming as Record<string, any>)
        : typeof incoming === "string"
        ? incoming || null
        : null;
    (this as any)[field] = v;
    this._installRawAccessor(field);
  }

  private _markExpandedRef(value: Record<string, any>): Record<string, any> {
    if (SYM_EXPANDED_REF in value) return value;
    const owned = Object.isExtensible(value) ? value : { ...value };
    return Object.defineProperty(owned, SYM_EXPANDED_REF, {
      configurable: true,
      enumerable: true,
      value: true,
    });
  }

  /** Puts `$field`, the raw id of `field`, on the prototype, so a clone of the row has it too. */
  private _installRawAccessor(field: string): void {
    const prototype = Object.getPrototypeOf(this);
    if (Object.hasOwn(prototype, `$${field}`)) return;
    Object.defineProperty(prototype, `$${field}`, {
      configurable: true,
      enumerable: false,
      get(this: any) {
        const current = this[field];
        return current?.id ?? current ?? null;
      },
      set(this: any, value: unknown) {
        this[field] = value ?? null;
      },
    });
  }

  // ── Data Access (for adapters / serialization) ──────────────────────

  /** The row as a plain object, each ref as its raw id. */
  get __data(): Record<string, any> {
    const data: Record<string, any> = {};
    for (const key of Object.keys(this)) {
      if (!isDataKey(key)) continue;
      const value = (this as any)[key];
      if (
        !this[SYM_REF_FIELDS].has(key) &&
        (value instanceof Model || value?.[SYM_EXPANDED_REF] === true)
      ) {
        this[SYM_REF_FIELDS].add(key);
        this._installRawAccessor(key);
      }
      if (this[SYM_REF_FIELDS].has(key)) {
        data[key] = (this as any)[`$${key}`];
      } else {
        data[key] = value;
      }
    }
    return data;
  }

  set __data(data: Record<string, any>) {
    for (const [key, value] of Object.entries(data)) {
      (this as any)[key] = value;
    }
  }

  /** @internal The RFC 6902 paths in flight. */
  get __patchingPaths(): ReadonlySet<string> {
    return new Set(this[SYM_PATCHING].keys());
  }

  /** @internal */
  get __serverSnapshot(): Readonly<Record<string, any>> {
    return this[SYM_SNAPSHOT];
  }

  /** @internal The backend sets it to the row before a save, so a hook can compare the two. */
  set __serverSnapshot(data: Readonly<Record<string, any>>) {
    this[SYM_SNAPSHOT] = { ...data };
  }

  /** The value at a dot path: `project.get("blocks.abc.image.url")`. */
  get<V = unknown>(path: string): V | undefined {
    if (!path) return undefined;
    return path.split(".").reduce<any>((value, key) => value?.[key], this);
  }

  // ── Persistence ──────────────────────────────────────────────────────

  /** Upserts the whole document as it is now, whatever changes while the write waits. */
  save(): Promise<void> {
    this.updatedAt = new Date().toISOString();
    const data = this.__data;
    return this._enqueueWrite(() => this._writeSave(data));
  }

  /** Applies RFC 6902 ops here and sends nothing. Emits `"operations"`, then `"change"`, at once. */
  stage(rawOps: PatchOp[]): void {
    this._applyLocalOperations(rawOps);
  }

  /** Stages RFC 6902 ops, then sends them. */
  patch(rawOps: PatchOp[]): Promise<void> {
    const ops = this._applyLocalOperations(rawOps);
    if (ops.length === 0) return Promise.resolve();

    const expectedData = this.__data;
    const paths = this._beginPatch(ops);
    return this._enqueueWrite(() =>
      this._writePatch(ops, expectedData, paths),
    );
  }

  private _applyLocalOperations(rawOps: PatchOp[]): PatchOp[] {
    if (rawOps.length === 0) return [];
    // The row owns its copy of the values the ops carry.
    const ops = structuredClone(rawOps);

    this._copyPatchedTopLevels(patched(this.__data, ops), ops);

    this[SYM_VERSION]++;
    this._emitOperations(ops, "local");
    this.emit("change");
    return ops;
  }

  private _emitOperations(
    ops: readonly PatchOp[],
    source: ModelOperationSource,
  ): void {
    this.emit("operations", {
      ops: structuredClone(ops),
      source,
      revision: this[SYM_VERSION],
    } satisfies ModelOperationsEvent);
  }

  private _enqueueWrite(write: () => Promise<void>): Promise<void> {
    const previous = this[SYM_WRITE_LANE];
    const current = previous
      ? previous.then(write, write)
      : write();
    this[SYM_WRITE_LANE] = current;
    const clear = (): void => {
      if (this[SYM_WRITE_LANE] === current) this[SYM_WRITE_LANE] = null;
    };
    void current.then(clear, clear);
    return current;
  }

  private async _writeSave(data: Record<string, any>): Promise<void> {
    this.__savingCount++;
    this.emit("saving", this);
    this.emit("__saving", this.__savingCount);
    try {
      const serverData = await this[SYM_ADAPTER].save(this, data);
      if (serverData) {
        this[SYM_SERVER_MERGE](serverData, data);
      } else {
        this.__serverSnapshot = data;
      }
      this.__isNew = false;
      this.emit("saved", this);
    } finally {
      this.__savingCount = Math.max(0, this.__savingCount - 1);
      this.emit("__saving", this.__savingCount);
    }
  }

  private _beginPatch(ops: readonly PatchOp[]): Set<string> {
    const paths = new Set(ops.map((op) => op.path));
    for (const path of paths) {
      this[SYM_PATCHING].set(path, (this[SYM_PATCHING].get(path) ?? 0) + 1);
    }
    this.__savingCount++;
    this.emit("patching", this);
    this.emit("__saving", this.__savingCount);
    return paths;
  }

  private _endPatch(paths: ReadonlySet<string>): void {
    for (const path of paths) {
      const count = this[SYM_PATCHING].get(path) ?? 0;
      if (count <= 1) this[SYM_PATCHING].delete(path);
      else this[SYM_PATCHING].set(path, count - 1);
    }
    this.__savingCount = Math.max(0, this.__savingCount - 1);
    this.emit("__saving", this.__savingCount);
  }

  private async _writePatch(
    ops: PatchOp[],
    expectedData: Record<string, any>,
    paths: ReadonlySet<string>,
  ): Promise<void> {
    try {
      const serverData = await this[SYM_ADAPTER].patch(
        this,
        ops,
        expectedData,
      );
      if (serverData) {
        this[SYM_SERVER_MERGE](serverData, expectedData);
      } else {
        this.__serverSnapshot = expectedData;
      }
      this.emit("patched", this);
    } finally {
      this._endPatch(paths);
    }
  }

  private _copyPatchedTopLevels(
    snapshot: Record<string, any>,
    ops: readonly PatchOp[],
  ): void {
    for (const key of topLevelKeys(ops)) {
      if (Object.hasOwn(snapshot, key)) {
        (this as any)[key] = snapshot[key];
      } else {
        delete (this as any)[key];
      }
    }
  }

  /**
   * Sends what differs from `__serverSnapshot`, or the whole row when the server never had it. It
   * compares after the writes before it are done, so it holds the edits made while they ran.
   */
  flush(): Promise<void> {
    return this._enqueueWrite(() => this._writeDiff());
  }

  private async _writeDiff(): Promise<void> {
    if (this.__isNew) {
      this.updatedAt = new Date().toISOString();
      return this._writeSave(this.__data);
    }

    const owned = (data: Record<string, any>) =>
      Object.fromEntries(Object.entries(data).filter(([key]) => !SYSTEM_DATA_KEYS.has(key)));
    const ops = diff(owned(this[SYM_SNAPSHOT]), owned(this.__data));
    if (ops.length === 0) return;
    const expectedData = this.__data;
    const paths = this._beginPatch(ops);
    this[SYM_VERSION]++;
    this.emit("change");
    return this._writePatch(ops, expectedData, paths);
  }

  /**
   * Local edits made after `expectedData` stay. For the answer to a write that is what the write
   * sent; for any other row it is the snapshot.
   */
  [SYM_SERVER_MERGE](
    serverValue: Record<string, any> | Model,
    expectedData?: Record<string, any>,
    removedFields?: ReadonlySet<string>,
  ): this {
    const before = this.listenerCount("operations") > 0 ? this.__data : null;
    const sourceModel = serverValue instanceof Model ? serverValue : null;
    const incomingData: Record<string, any> = sourceModel
      ? sourceModel.__data
      : (serverValue as Record<string, any>);
    const refFields = new Set(this[SYM_REF_FIELDS]);
    if (sourceModel) {
      for (const field of sourceModel[SYM_REF_FIELDS]) refFields.add(field);
    }
    for (const key of Object.keys(incomingData)) {
      if (!key.startsWith("$") || key.length === 1) continue;
      const field = key.slice(1);
      if (Object.hasOwn(incomingData, field)) refFields.add(field);
    }
    this[SYM_REF_FIELDS] = refFields;
    const authoritativeData: Record<string, any> = { ...expectedData };

    for (const [key, value] of Object.entries(incomingData)) {
      if (key.startsWith("$")) continue;
      if (refFields.has(key)) {
        const rawKey = `$${key}`;
        const refValue = Object.hasOwn(incomingData, rawKey)
          ? incomingData[rawKey]
          : value;
        authoritativeData[key] =
          refValue instanceof Model
            ? refValue.id
            : refValue && typeof refValue === "object"
              ? (refValue as Record<string, any>).id ?? null
              : refValue;
      } else {
        authoritativeData[key] = value;
      }
    }

    const currentData = this.__data;
    const mergedData = mergeServerWithLocalChanges(
      authoritativeData,
      expectedData ?? this[SYM_SNAPSHOT],
      currentData,
    );
    const mergedKeys = new Set(Object.keys(mergedData));
    const serverKeys = new Set(Object.keys(authoritativeData));
    let didChange = false;

    for (const [key, nextVal] of Object.entries(mergedData)) {
      if (key === "type") continue;
      const isRef = refFields.has(key);
      if (isRef) {
        let incoming: unknown = nextVal ?? null;
        let isUnavailableExpansion = false;
        if (same(nextVal, authoritativeData[key])) {
          const source = sourceModel ? (sourceModel as any)[key] : incomingData[key];
          if (source instanceof Model || (source && typeof source === "object")) {
            incoming = source;
          } else if (
            !sourceModel &&
            Object.hasOwn(incomingData, `$${key}`) &&
            source == null &&
            authoritativeData[key] != null
          ) {
            incoming = authoritativeData[key];
            isUnavailableExpansion = true;
          }
        }
        const current = (this as any)[key];
        const currentId = rawReferenceId(current);
        const incomingId = rawReferenceId(incoming);
        let didExpandedChange = false;
        if (
          currentId &&
          currentId === incomingId &&
          current &&
          typeof current === "object" &&
          !isUnavailableExpansion
        ) {
          if (incoming && typeof incoming === "object" && incoming !== current) {
            didExpandedChange = !same(current, incoming);
            if (!didExpandedChange) {
              incoming = current;
            } else if (current instanceof Model && incoming instanceof Model) {
              current[SYM_SERVER_MERGE](incoming);
              incoming = current;
            } else if (!(current instanceof Model) && !(incoming instanceof Model)) {
              incoming = share(current, incoming);
            }
          } else {
            incoming = current;
          }
        }
        const prev = (this as any)[`$${key}`];
        this._installRefField(key, incoming);
        if (
          (this as any)[`$${key}`] !== prev ||
          didExpandedChange ||
          !Object.is(current, incoming)
        ) {
          didChange = true;
        }
        continue;
      }

      const value = share((this as any)[key], nextVal);
      if (!Object.is((this as any)[key], value)) {
        (this as any)[key] = value;
        didChange = true;
      }
      if (!SYSTEM_DATA_KEYS.has(key)) this._installRawAccessor(key);
    }

    for (const key of Object.keys(this)) {
      if (!isDataKey(key) || SYSTEM_DATA_KEYS.has(key) || mergedKeys.has(key)) continue;
      if (refFields.has(key)) {
        if (!removedFields?.has(key)) continue;
        if ((this as any)[key] != null) {
          this._installRefField(key, null);
          didChange = true;
        }
        continue;
      }
      delete (this as any)[key];
      didChange = true;
    }

    // The snapshot is the server's row, sharing each value the row agrees with.
    const snapshot: Record<string, any> = {};
    for (const [key, value] of Object.entries(this[SYM_SNAPSHOT])) {
      if (serverKeys.has(key)) continue;
      if (removedFields?.has(key)) snapshot[key] = null;
      else if (refFields.has(key)) snapshot[key] = value;
    }
    for (const [key, value] of Object.entries(authoritativeData))
      snapshot[key] = refFields.has(key) ? value : share((this as any)[key], value);
    for (const field of removedFields ?? []) snapshot[field] = null;
    this[SYM_SNAPSHOT] = snapshot;

    if (didChange) {
      this[SYM_VERSION]++;
      if (before) {
        const ops = diff(before, this.__data);
        if (ops.length > 0) this._emitOperations(ops, "remote");
      }
      scheduleChangeEmit(this);
    }

    return this;
  }

  [SYM_SERVER_PATCH](ops: readonly PatchOp[]): this {
    const outerOps: PatchOp[] = [];
    /** The ops below each loaded ref, as sent and relative to the ref. */
    const refOps = new Map<string, { sent: PatchOp[]; below: PatchOp[] }>();

    for (const op of ops) {
      const segments = pointerSegments(op.path);
      const fieldVal = segments.length > 1 ? (this as any)[segments[0]!] : null;
      const isNestedRef =
        segments.length > 1 &&
        this[SYM_REF_FIELDS].has(segments[0]!) &&
        !!(fieldVal && typeof fieldVal === "object");
      const from = op.op === "copy" || op.op === "move" ? op.from : null;
      const fromSegments = from ? pointerSegments(from) : null;
      if (!isNestedRef || (fromSegments && fromSegments[0] !== segments[0])) {
        outerOps.push(op);
        continue;
      }
      const pathStart = op.path.indexOf("/", 1);
      const relative = {
        ...op,
        path: op.path.slice(pathStart),
        ...(from
          ? { from: from.slice(from.indexOf("/", 1)) }
          : {}),
      } as PatchOp;
      const grouped = refOps.get(segments[0]!) ?? { sent: [], below: [] };
      grouped.sent.push(op);
      grouped.below.push(relative);
      refOps.set(segments[0]!, grouped);
    }

    let didRefChange = false;
    const changedRefOps: PatchOp[] = [];
    for (const [field, { sent, below }] of refOps) {
      const base = `/${encodePointerSegment(field)}`;
      const loaded = (this as any)[field];
      if (loaded instanceof Model) {
        const previous = loaded.__data;
        const previousVersion = loaded[SYM_VERSION];
        loaded[SYM_SERVER_PATCH](below);
        const effective = diff(previous, loaded.__data, base);
        if (loaded[SYM_VERSION] !== previousVersion) {
          didRefChange = true;
          changedRefOps.push(...(effective.length > 0 ? effective : sent));
        }
        continue;
      }
      const next = patched(loaded, below);
      const effective = diff(loaded, next, base);
      if (effective.length > 0) {
        this._installRefField(field, next);
        didRefChange = true;
        changedRefOps.push(...effective);
      }
    }

    const previousVersion = this[SYM_VERSION];
    if (outerOps.length > 0) {
      const base: Record<string, any> = { ...this[SYM_SNAPSHOT] };
      const removedValueFields = new Set<string>();
      const removedRawFields = new Set<string>();
      for (const op of outerOps) {
        const segments = pointerSegments(op.path);
        if (op.op !== "remove" || segments.length !== 1) continue;
        const field = segments[0]!;
        if (field.startsWith("$") && this[SYM_REF_FIELDS].has(field.slice(1))) {
          removedRawFields.add(field.slice(1));
        } else if (this[SYM_REF_FIELDS].has(field)) {
          removedValueFields.add(field);
        }
      }
      const removedFields = new Set(
        [...removedValueFields].filter((field) => removedRawFields.has(field)),
      );
      for (const field of this[SYM_REF_FIELDS]) {
        const hasRawPatch = outerOps.some(
          (op) => pointerSegments(op.path)[0] === `$${field}`,
        );
        const clearsExpandedField = outerOps.some((op) => {
          const segments = pointerSegments(op.path);
          if (segments.length !== 1 || segments[0] !== field) return false;
          if (op.op === "remove") return true;
          return (op.op === "add" || op.op === "replace") && op.value == null;
        });
        if (!hasRawPatch && clearsExpandedField) {
          base[`$${field}`] = (this as any)[`$${field}`];
        }
      }
      const snapshot = patched(base, outerOps);
      for (const field of removedValueFields) {
        if (!removedFields.has(field)) snapshot[field] = null;
      }
      this[SYM_SERVER_MERGE](snapshot, undefined, removedFields);
    }
    if (didRefChange) {
      if (this[SYM_VERSION] === previousVersion) {
        this[SYM_VERSION]++;
        scheduleChangeEmit(this);
      }
      if (changedRefOps.length > 0) {
        this._emitOperations(changedRefOps, "remote");
      }
    }
    return this;
  }

  async remove(): Promise<void> {
    await this[SYM_ADAPTER].remove(this);
    this.emit("removed", this);
  }

  /** Reads the row again and merges it. */
  async refresh(): Promise<void> {
    const fresh = await this[SYM_ADAPTER].findById(
      this.constructor as ModelConstructor,
      this.id,
    );
    if (fresh) {
      this[SYM_SERVER_MERGE]((fresh as any).__data);
    }
  }

  /** Also applies to full records returned by writes and custom controllers. */
  sanitize(_user?: { id: string }): Record<string, any> {
    const ModelClass = this.constructor as typeof Model;
    const out: Record<string, any> = { type: ModelClass.type, ...this.__data };
    for (const field of ModelClass.privateFields) delete out[field];
    if (ModelClass.publicJson) {
      for (const [field, keys] of Object.entries(ModelClass.publicJson)) {
        const value = out[field];
        if (value == null) continue;
        out[field] = Object.fromEntries(
          keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]),
        );
      }
    }
    for (const field of this[SYM_REF_FIELDS]) {
      if (Object.hasOwn(out, field)) {
        out[`$${field}`] = out[field];
      }
    }
    return out;
  }

  /** Every column, `privateFields` too. A client gets `sanitize()`. */
  toJSON(): Record<string, any> {
    return {
      type: (this.constructor as typeof Model).type,
      ...this.__data,
    };
  }
}

type IsAny<T> = 0 extends 1 & T ? true : false;
/**
 * The Model half of a `Ref<X>` union. The projection member is dropped
 * by its `SYM_EXPANDED_REF` brand rather than by comparison against
 * `Model` or `ExpandedRef<...>`: either of those comparisons evaluates
 * the projection's mapped type, which re-enters the in-flight
 * instantiation on cyclic models and blows TS2589 at query call sites.
 */
type ModelMember<T> = Exclude<
  NonNullable<T>,
  string | { readonly [SYM_EXPANDED_REF]: true }
>;
/**
 * Detects a `Ref<X>` field: only ref unions carry full `string`
 * alongside a Model member. Deliberately shallow — see ModelMember.
 */
type ReferenceTarget<T> = IsAny<T> extends true
  ? never
  : string extends NonNullable<T>
    ? Extract<ModelMember<T>, Model>
    : never;

/**
 * Plain, potentially projected data carried by `.expand()`.
 *
 * Nested reference members map to their raw id: expansion is one-hop
 * only, so the wire row of an expanded value carries raw ids for its
 * own refs. Mapping them as `Ref<...>` would also make the type
 * self-referential for cyclic models (a parent ref to the same model,
 * or a two-model cycle), which blows TS2589 at query call sites. The
 * detector is `string extends member`: every `Ref<X>` union carries
 * plain `string`, and no other field shape does except a bare string
 * field, which the widening leaves semantically unchanged. Anything
 * that inspects the Model or ExpandedRef member here would re-enter
 * the in-flight instantiation on a cycle.
 */
export type ExpandedRef<T extends Model> = {
  // Base Model keys (every method plus id/timestamps) are excluded by
  // KEY, not by a `T[K] extends Function` value check: a value check
  // distributes over nested `Ref<...>` unions and instantiates each
  // linked model's ExpandedRef in turn, walking the entire model graph
  // and hitting the instantiation depth limit on any ref cycle. The
  // shared projection fields come back in the intersection below.
  [K in Exclude<keyof T, keyof Model> as K extends string
    ? K extends `__${string}`
      ? never
      : K
    : never]?: string extends NonNullable<T[K]>
    ? NonNullable<T[K]> extends string
      ? T[K]
      : string | null
    : T[K];
} & {
  id: string;
  type?: string;
  createdAt?: Date;
  updatedAt?: Date;
  readonly [SYM_EXPANDED_REF]: true;
};

/** A reference is a raw id, assigned Model, or inline wire projection. */
export type Ref<T extends Model> = T | ExpandedRef<T> | string;

/**
 * `T` with the typed `$field` accessors that `_apply()` installs for its refs. A ref that may be
 * null has a `$field` that may be null. An `any` field gets none, for it may hold plain JSON.
 */
export type WithRefs<T extends Model> = T & {
  // Base Model members (id, timestamps, every method) can never be
  // refs; excluding them upfront skips a ReferenceTarget evaluation
  // per inherited member per model, which is the bulk of this type's
  // instantiation cost across a large model graph.
  [K in Exclude<keyof T, keyof Model> as K extends string
    ? [ReferenceTarget<T[K]>] extends [never]
      ? never
      : `$${K}`
    : never]: null extends T[K]
    ? string | null
    : undefined extends T[K]
    ? string | null
    : string;
};
