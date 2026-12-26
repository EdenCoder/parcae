/**
 * Scoped query caches emit add/remove operations and RFC 6902 update patches.
 * Each cache batches pending row changes with one refresh in flight. Queries
 * whose order or membership cannot be placed locally require a full read.
 */

import { createHash } from "node:crypto";
import fastJsonPatch from "fast-json-patch";
import type { Operation } from "fast-json-patch";
import { type QueryStep, type QueryChain, type SchemaDefinition, dateSafeClone, orderEmissionDisabled } from "@parcae/model";

import { log } from "../logger";
import type { BackendAdapter } from "../adapters/model";
import type { Change } from "./change-bus";
import { RefLoader } from "./ref-loader";
import {
  getWireRefId,
  projectForWire,
  type ResolvedExpand,
  hydrateExpansions,
} from "./hydrate-expansions";
import { selectionKey, WHOLE, type Selection } from "./derived-fields";

// ─── Types ───────────────────────────────────────────────────────────────────

type DiffOp =
  | { op: "add"; id: string; data: Record<string, any> }
  | { op: "remove"; id: string }
  | { op: "update"; id: string; patch: Operation[] };

type SanitizerUser = { id: string; [key: string]: unknown } | null;

/** A changed public row: null once deleted, undefined when the adapter cannot read it. */
type ChangedRow = Record<string, unknown> | null | undefined;

/** A query's own steps on one stored row. */
interface Filter {
  /** False only when the steps reject the row. */
  admits: (row: Record<string, unknown>) => boolean;
  /** The columns `admits` reads. */
  fields: readonly string[];
  /** The field values that can admit a row, as `leadKey` parts; `ANY_ROW` when no single field decides. */
  leads: readonly string[];
}

/** Wire envelope sent on `query:{hash}`. */
export interface QueryEmitEnvelope {
  ops: DiffOp[];
  /** Ordered id list, present whenever membership/order changed. */
  order?: string[];
}

interface CachedQuery {
  hash: string;
  /** Invalidated before this cache identity is removed or replaced. */
  generation: number;
  modelType: string;
  query: QueryChain<any>;
  /** Request user used for model `sanitize(user)` during re-evals. */
  user: SanitizerUser;
  /**
   * Per-query ref expansions recorded by `.expand(...)`. Drives the
   * per-emit `hydrateExpansions` pass that inlines linked rows in
   * the cached result. Empty when the subscriber didn't ask for any
   * expansions — identical to the no-expand emit path.
   */
  expand: readonly ResolvedExpand[];
  /** What its `select` sends, kept on every row it sends. */
  selection: Selection;
  /**
   * Iteration order of this Map IS the order rows came back from the
   * DB on the last re-eval (and therefore matches the orderBy spec
   * the query was built with). The client-side `applyOps` uses the
   * `order` field on the envelope to reorder; this map is the
   * server-side source of truth for that ordering.
   */
  result: Map<string, Record<string, any>>;
  /** What each row in `result` is ordered by; a row whose value moved needs a full read. */
  places: Map<string, string>;
  /** Matching rows at the last full read; targeted membership changes adjust this count. */
  totalCount: number;
  subscribers: Set<string>;
  /**
   * Whether to emit the `order` field on the wire envelope. `false`
   * when the query carries `.orderBy(false)` — consumers don't
   * care about the ordered id list and we save bytes + spare the
   * client a `reorderByIds` pass.
   *
   * Always `true` for the first subscriber's `subscribe()` call; if
   * a later subscriber for the same hash opts out, we honour the
   * opt-out (one false poisons the channel). In practice the hash
   * is derived from the SQL the query produces, so two distinct
   * subscriptions with different `orderBy(false)` choices would
   * share a hash only if their other steps and SQL are identical
   * — and in that case the false-leaning preference is what every
   * caller actually wants.
   */
  emitOrder: boolean;
  dependency: {
    limit: number | null;
    hasOffset: boolean;
    hasOpaqueOrder: boolean;
    hasStableOrder: boolean;
    orderFields: ReadonlySet<string>;
    filter: Filter;
  };
  /** The keys in `leads` that lead here. */
  held: Set<string>;
  creationReconcile: Promise<void> | null;
  needsCreationReconcile: boolean;
  /** Coalescing state, lazily initialised on first onModelChange. */
  coalesce: {
    /** Trailing debounce — reset on each onModelChange. */
    debounceTimer: ReturnType<typeof setTimeout> | null;
    /** Max-wait ceiling — armed on first incoming change, never reset. */
    maxWaitTimer: ReturnType<typeof setTimeout> | null;
    /**
     * The re-eval currently in flight, `null` when idle. Follow-up
     * changes set `needsFollowup`; the force path awaits it so a
     * drift poll can't race a debounced re-eval on the same query.
     */
    inFlight: Promise<void> | null;
    needsFollowup: boolean;
    /**
     * When the last re-eval started (ms epoch, 0 = never). Drives
     * the leading edge in `_schedule`: a signal arriving at least
     * `debounceMs` after the last run flushes immediately instead
     * of waiting out the trailing window.
     */
    lastRunAt: number;
    full: boolean;
    /** The changed rows to read, by id. */
    root: Set<string>;
    /** The changed linked rows, as `leadKey`s. */
    linked: Set<string>;
    /** Changes that came while a read was in flight, which may predate them. */
    during: { modelType: string; id: string }[];
    /** Override window from `Model.realtime` or manager default. */
    debounceMs: number;
    maxWaitMs: number;
  };
}

interface SubscriptionOptions {
  socketId: string;
  query: QueryChain<any>;
  /** Request user used for model `sanitize(user)` during cache builds. */
  user?: SanitizerUser;
  /**
   * Per-query ref expansions recorded by `.expand(...)` on the
   * client. Subscriptions with different expand projections live as
   * distinct cached queries (the hash includes the projection key
   * via `expandHashKey`) so emits ship the right shape per
   * consumer. Empty → no expansions.
   */
  expand?: readonly ResolvedExpand[];
  /** What its `select` sends; selections apart are cached apart, like expand's. */
  selection?: Selection;
  /**
   * Raw client-sent steps. Used to detect `.orderBy(false)` so the
   * subscriptions manager skips order envelope emission for queries
   * whose consumers don't care about ordering.
   *
   * `undefined` means "use the default" (emit order whenever it
   * changes). Pass the original step list from `prepareClientQuery`
   * to honour an `orderBy(false)` opt-out.
   */
  steps?: QueryStep[];
}

interface SubscribeExtraOptions {
  /**
   * Force the cached result to be rebuilt from the database. Used by
   * the client drift-poll path so an `__forceRefresh: true` request
   * reconciles any cache drift (e.g. a missed cross-process event)
   * for the polling client AND every other subscriber on the same
   * hash in a single re-eval cycle.
   */
  force?: boolean;
}

interface ManagerOptions {
  /** Default trailing-debounce window for re-eval, in ms. Default 25ms. */
  debounceMs?: number;
  /** Default max-wait ceiling for re-eval, in ms. Default 100ms. */
  maxWaitMs?: number;
  /**
   * Maximum concurrent `_reeval` operations across all cached queries.
   * Default 8. See `Semaphore` JSDoc for the rationale — a write-storm
   * on a hot table can schedule N distinct cached-query re-evals at
   * the same instant; without a cap, every one of them hits the DB
   * pool in parallel.
   *
   * Overridable at boot via the `PARCAE_REEVAL_CONCURRENCY` env var
   * (parsed by `createApp()` and passed in via this option).
   */
  reevalConcurrency?: number;
  /**
   * Per-socket distinct-subscription cap. See the
   * `DEFAULT_MAX_SUBSCRIPTIONS_PER_SOCKET` JSDoc below for the
   * rationale; the default (500) is sized to cover heavy SPA
   * navigation (every visited page leaves its useQuery subscriptions
   * warm for ~60s via the SDK's GC delay, so a user clicking through
   * ~50 detail pages with ~10 queries each in under a minute stays
   * under the cap). Apps with much heavier subscription footprints
   * can bump it higher; the cap is per-socket so the cost is bounded
   * by `(cap × concurrent sockets)`.
   *
   * Overridable at boot via the `PARCAE_MAX_SUBSCRIPTIONS_PER_SOCKET`
   * env var (parsed by `createApp()` and passed in via this option).
   */
  maxSubscriptionsPerSocket?: number;
}

/**
 * Socket.IO backend hooks. The legacy form passes just `emitToSocket`
 * and the manager fans out re-eval envelopes via a per-subscriber
 * loop (one `io.to(socketId).emit(...)` per subscriber, N for N
 * subscribers).
 *
 * The room-aware form also supplies `emitToRoom`,
 * `joinRoom`, and `leaveRoom`. Every subscriber for a given cached
 * query joins the Socket.IO room `query:${hash}` at subscribe-time,
 * so re-eval can broadcast ONCE via `io.to(room).emit(...)` regardless
 * of how many sockets are listening. Substantial savings at scale
 * (100 subscribers per query: 100 emits → 1).
 */
type EmitToSocket = (socketId: string, event: string, data: any) => void;
type EmitToRoom = (room: string, event: string, data: any) => void;
type JoinRoom = (socketId: string, room: string) => void;
type LeaveRoom = (socketId: string, room: string) => void;

interface IoBackend {
  emitToSocket: EmitToSocket;
  /** Optional room broadcast. When present, used in place of per-socket emits. */
  emitToRoom?: EmitToRoom;
  joinRoom?: JoinRoom;
  leaveRoom?: LeaveRoom;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function hashFrom(
  toSQL: { sql: string; bindings: any[] },
  expand: readonly ResolvedExpand[],
  selection: Selection,
  user: SanitizerUser,
): string {
  // Expand projections are part of the cache key: a `.find()` with
  // and without `.expand("file")` returns different wire shapes and
  // must NOT share a cached subscription. Per-ref projection lists
  // are sorted so callers that vary argument order still collapse.
  const expandKey =
    expand.length === 0
      ? ""
      : expand
          .map((e) => {
            if (!e.projection) return e.refField;
            const fields = Array.from(e.projection).sort();
            return `${e.refField}.{${fields.join(",")}}`;
          })
          .sort()
          .join("|");
  const payload = stableStringify({
    sql: toSQL.sql,
    bindings: toSQL.bindings,
    expand: expandKey,
    // Two picks of one derived field read the same SQL. Absent when none, so other hashes stay.
    selection: selectionKey(selection),
    user,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, current: unknown) => {
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      return current;
    }
    return Object.fromEntries(
      Object.entries(current as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
    );
  });
}

function dependencyPlan(
  query: QueryChain<any>,
  steps: readonly QueryStep[] | undefined,
  sql: string,
): CachedQuery["dependency"] {
  const orderFields = new Set<string>();
  // boundary: Knex keeps the limit it applies on the builder and has no public reader.
  const limit: unknown = query.exec()._single?.limit;
  let hasOffset = /\boffset\b/i.test(sql);
  for (const step of steps ?? []) {
    if (step.method === "offset" && Number(step.args[0]) > 0) hasOffset = true;
    if (step.method === "orderBy" && typeof step.args[0] === "string") {
      orderFields.add(step.args[0]);
    }
    if (
      step.method === "search" &&
      typeof step.args[0] === "string" &&
      step.args[0].trim().length > 0
    ) {
      const searchFields = query.__modelClass.searchFields ?? [];
      for (const field of searchFields) orderFields.add(field);
    }
  }
  const schema = query.__modelClass?.__schema ?? {};
  const privateFields = query.__modelClass?.privateFields ?? [];
  // A read leaves out private values, and can leave out parts of a JSON one.
  let hasOpaqueOrder = [...orderFields].some(
    (field) => schema[field] === "json" || privateFields.includes(field),
  );
  const orderClause = sql.match(/\border\s+by\s+(.+?)(?:\s+limit\b|\s+offset\b|$)/i)?.[1];
  const parsedOrderFields = new Set<string>();
  if (orderClause) {
    for (const term of orderClause.split(",")) {
      const match = term
        .trim()
        .match(
          /^(?:(?:"[^"]+"|[a-zA-Z_]\w*)\.)?(?:"([^"]+)"|([a-zA-Z_]\w*))(?:\s+(?:asc|desc))?(?:\s+nulls\s+(?:first|last))?$/i,
        );
      const field = match?.[1] ?? match?.[2];
      if (!field || !orderFields.has(field)) {
        hasOpaqueOrder = true;
        break;
      }
      parsedOrderFields.add(field);
    }
    if (parsedOrderFields.size !== orderFields.size) hasOpaqueOrder = true;
    if (!parsedOrderFields.has("id")) hasOpaqueOrder = true;
  }
  return {
    limit: typeof limit === "number" ? limit : null,
    hasOffset,
    hasOpaqueOrder,
    hasStableOrder: Boolean(orderClause) && !hasOpaqueOrder && parsedOrderFields.has("id"),
    orderFields,
    filter: filterOf(steps, schema, privateFields),
  };
}

/**
 * The query's own steps as a test on one stored row. A client's
 * predicates reach SQL as one AND group beside the scope, so a plain
 * equality, list or null step that rejects a row rejects it for the
 * query; an `orWhere` can admit what the others reject. Steps this
 * cannot read, private and JSON fields among them, are left to the scoped SQL query.
 */
function filterOf(
  steps: readonly QueryStep[] | undefined,
  schema: SchemaDefinition,
  privateFields: readonly string[],
): Filter {
  const tests: Array<(row: Record<string, unknown>) => boolean> = [];
  const fields = new Set<string>();
  let leads: string[] | null = null;
  // Only these read back exactly as SQL compares them.
  const lead = (name: string, values: readonly unknown[]) => {
    const type = name === "id" ? "string" : schema[name];
    if (type === "string" || type === "number" || (typeof type === "object" && type.kind === "ref"))
      leads ??= values.map((value) => `${name}=${value}`);
  };
  const column = (name: unknown): name is string => {
    const readable =
      typeof name === "string" &&
      name.length > 0 &&
      !name.includes(".") &&
      schema[name] !== "json" &&
      !privateFields.includes(name);
    if (readable) fields.add(name);
    return readable;
  };
  const plain = (value: unknown): value is string | number =>
    typeof value === "string" || typeof value === "number";
  // A ref field is stored as its id; an expanded one carries it.
  const stored = (row: Record<string, unknown>, name: string): unknown => {
    const value = row[name];
    return value && typeof value === "object" && plain((value as { id?: unknown }).id)
      ? (value as { id: unknown }).id
      : value;
  };
  const equals = (name: unknown, value: unknown) => {
    if (!column(name)) return;
    if (value === null)
      tests.push((row) => {
        const found = stored(row, name);
        return found === undefined || found === null;
      });
    else if (plain(value)) {
      lead(name, [value]);
      tests.push((row) => {
        const found = stored(row, name);
        return !plain(found) || String(found) === String(value);
      });
    }
  };
  for (const step of steps ?? []) {
    const [name, ...rest] = step.args ?? [];
    switch (step.method) {
      case "where":
      case "andWhere":
        if (name && typeof name === "object" && !("__nested" in name)) {
          for (const [field, value] of Object.entries(name)) equals(field, value);
        } else if (rest.length === 1) equals(name, rest[0]);
        else if (rest.length === 2 && rest[0] === "=") equals(name, rest[1]);
        break;
      case "whereIn": {
        const values = rest[0];
        if (!column(name) || !Array.isArray(values) || !values.every(plain)) break;
        const allowed = new Set(values.map(String));
        lead(name, values);
        tests.push((row) => {
          const found = stored(row, name);
          return !plain(found) || allowed.has(String(found));
        });
        break;
      }
      case "whereNull":
        equals(name, null);
        break;
      case "whereNotNull":
        if (column(name)) tests.push((row) => stored(row, name) !== null);
        break;
      default:
        if (step.method.startsWith("orWhere")) return { admits: () => true, fields: [], leads: [ANY_ROW] };
    }
  }
  return {
    admits: (row) => tests.every((test) => test(row)),
    fields: [...fields],
    leads: leads ?? [ANY_ROW],
  };
}

/** By id, the values that each row is ordered by. */
function placesOf(models: readonly any[], orderFields: ReadonlySet<string>): Map<string, string> {
  return new Map(
    models.map((model) => {
      const row = model.__data ?? model;
      return [
        String(model.id ?? row.id),
        JSON.stringify([...orderFields].map((field) => row[field])),
      ];
    }),
  );
}

/** A row by its id, or the rows of one field value. */
const leadKey = (type: string, part: string): string => `${type}\0${part}`;
const ANY_ROW = "";

export function parsePositiveInteger(
  value: string | number | undefined,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a finite positive integer`);
  }
  return parsed;
}

/**
 * Fixed-permit semaphore used to bound concurrent `_reeval` work
 * across all cached queries. A burst write-storm on a hot table
 * schedules every cached query for re-eval at roughly the same ms;
 * without a cap, every re-eval hits the DB pool in parallel and
 * either queues on `acquireTimeoutMillis` or starves concurrent
 * request handlers. With the cap, work runs at most `permits` at a
 * time and the queue drains naturally.
 */
class Semaphore {
  private free: number;
  private waiters: Array<() => void> = [];
  private readonly capacity: number;
  constructor(permits: number) {
    this.free = permits;
    this.capacity = permits;
  }
  async acquire(): Promise<void> {
    if (this.free > 0) {
      this.free--;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.free++;
    }
  }
  /** Number of acquisitions currently held — exposed for tests. */
  get inFlight(): number {
    return this.capacity - this.free;
  }
}

function isUpdatedAtPath(path: string): boolean {
  const segments = path.split("/");
  return segments[segments.length - 1] === "updatedAt";
}

/**
 * A patch that only moves `updatedAt` shows a reader nothing, so it is not
 * sent. Any other patch keeps it, so a client's copy stays the version a
 * resync compares (`rowVersion`).
 */
function visiblePatch(patch: Operation[]): Operation[] {
  return patch.every((op) => isUpdatedAtPath(op.path)) ? [] : patch;
}

/**
 * Read per-Model realtime tuning. Models can declare:
 *   ```ts
 *   class Asset extends Model {
 *     static realtime = { debounceMs: 250, maxWaitMs: 1000 };
 *   }
 *   ```
 *  to coalesce writes more aggressively on hot tables.
 */
function realtimeOverridesFor(query: QueryChain<any>): {
  debounceMs?: number;
  maxWaitMs?: number;
} {
  const modelClass = query.__modelClass as
    | { realtime?: { debounceMs?: number; maxWaitMs?: number } }
    | undefined;
  const realtime = modelClass?.realtime;
  if (!realtime || typeof realtime !== "object") return {};
  const out: { debounceMs?: number; maxWaitMs?: number } = {};
  if (typeof realtime.debounceMs === "number") out.debounceMs = realtime.debounceMs;
  if (typeof realtime.maxWaitMs === "number") out.maxWaitMs = realtime.maxWaitMs;
  return out;
}

function ordersEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// ─── Manager ─────────────────────────────────────────────────────────────────

/**
 * Default per-socket subscription cap. Without it, a misbehaving
 * client can subscribe to N distinct queries — each cached
 * server-side with its own row set + per-model-change re-eval cost —
 * and exhaust the server.
 *
 * 500 is sized for SPA navigation: the client SDK keeps each
 * subscription warm for ~60s after the React component unmounts
 * (cheap back-navigation), so a user clicking through ~50 detail
 * pages with ~10 useQuery calls each within that window stays under
 * the cap. Apps with heavier footprints can override via
 * `ManagerOptions.maxSubscriptionsPerSocket`.
 *
 * Hitting the cap is a runaway-render-loop mistake or an attack, not
 * a legitimate runtime case — log loudly and silently drop the new
 * subscription's items (the client gets an empty result for that
 * query, consistent with how an unsubscribed query reads).
 */
const DEFAULT_MAX_SUBSCRIPTIONS_PER_SOCKET = 500;

const DEFAULT_DEBOUNCE_MS = 25;
const DEFAULT_MAX_WAIT_MS = 100;
const DEFAULT_REEVAL_CONCURRENCY = 8;

const EMPTY_EXPAND: readonly ResolvedExpand[] = Object.freeze([]);

export class QuerySubscriptionManager {
  private queries = new Map<string, CachedQuery>();
  private creating = new Map<string, Promise<CachedQuery>>();
  private socketQueries = new Map<string, Set<string>>();
  private socketGenerations = new Map<string, number>();
  private pendingSockets = new Map<string, number>();
  private typeIndex = new Map<string, Set<CachedQuery>>();
  /** From a changed row to the queries that show it, or that a row like it can enter. */
  private leads = new Map<string, Set<CachedQuery>>();
  /** The columns admission reads, by type. */
  private admissionFields = new Map<string, Set<string>>();
  private refreshing = new Set<CachedQuery>();
  private reservations = new Map<string, number>();
  private changeRevisions = new Map<string, number>();
  private refreshRevision = 0;
  private admissionLoaders = new WeakMap<object, RefLoader>();
  private emitToSocket: EmitToSocket;
  private emitToRoom: EmitToRoom | null;
  private joinRoom: JoinRoom | null;
  private leaveRoom: LeaveRoom | null;
  private defaultDebounceMs: number;
  private defaultMaxWaitMs: number;
  private reevalSemaphore: Semaphore;
  private maxSubscriptionsPerSocket: number;

  constructor(io: EmitToSocket | IoBackend, opts: ManagerOptions = {}) {
    // Two shapes for backward compatibility. The legacy form (a bare
    // function) is still used by every existing test fixture; the
    // room-aware form is what `createApp()` wires in production.
    if (typeof io === "function") {
      this.emitToSocket = io;
      this.emitToRoom = null;
      this.joinRoom = null;
      this.leaveRoom = null;
    } else {
      this.emitToSocket = io.emitToSocket;
      this.emitToRoom = io.emitToRoom ?? null;
      this.joinRoom = io.joinRoom ?? null;
      this.leaveRoom = io.leaveRoom ?? null;
    }
    this.defaultDebounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.defaultMaxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.reevalSemaphore = new Semaphore(
      parsePositiveInteger(
        opts.reevalConcurrency ?? DEFAULT_REEVAL_CONCURRENCY,
        "reevalConcurrency",
      )!,
    );
    this.maxSubscriptionsPerSocket = parsePositiveInteger(
      opts.maxSubscriptionsPerSocket ?? DEFAULT_MAX_SUBSCRIPTIONS_PER_SOCKET,
      "maxSubscriptionsPerSocket",
    )!;
  }

  /** @internal — exposed for diagnostics + tests. */
  get reevalInFlight(): number {
    return this.reevalSemaphore.inFlight;
  }

  /** Resolve the room name for a cached query. Stable across re-evals. */
  private _roomFor(hash: string): string {
    return `query:${hash}`;
  }

  // ── Subscribe ──────────────────────────────────────────────────────

  /** Return scoped rows and their count. A reused cache reads a fresh count for pagination. */
  async subscribe(
    opts: SubscriptionOptions,
    extra: SubscribeExtraOptions = {},
  ): Promise<{ hash: string; items: Record<string, any>[]; totalCount: number }> {
    const { socketId, query, steps } = opts;
    const user: SanitizerUser = opts.user ? dateSafeClone(opts.user) : null;
    const expand = opts.expand ?? EMPTY_EXPAND;
    const selection = opts.selection ?? WHOLE;
    const orderOptedOut = orderEmissionDisabled(steps);
    // `__modelType` lives on the QueryChain interface as @internal —
    // populated by every chain factory (`Model._query` → `lazyQuery`
    // server-side, the adapter's `query()` factory client-side).
    const modelType = query.__modelType;
    const compiled = query.exec().toSQL();
    const hash = hashFrom(compiled, expand, selection, user);
    const socketGeneration = this.socketGenerations.get(socketId) ?? 0;

    // Per-socket cap enforced BEFORE the cache lookup so a socket
    // can't unlock new subscriptions by re-requesting an already-
    // cached hash. The cap is on the socket's distinct-hash set
    // size, not on the cached query's total subscribers — sharing a
    // query across many sockets is fine and intentional.
    let socketHashes = this.socketQueries.get(socketId);
    const alreadySubscribed = socketHashes?.has(hash) ?? false;
    if (!alreadySubscribed && (socketHashes?.size ?? 0) >= this.maxSubscriptionsPerSocket) {
      log.warn(
        `subscriptions: socket ${socketId} hit the ${this.maxSubscriptionsPerSocket} subscription cap — refusing new query for ${modelType}`,
      );
      return { hash, items: [], totalCount: 0 };
    }

    const reserved = !alreadySubscribed;
    if (reserved) {
      if (!socketHashes) {
        socketHashes = new Set();
        this.socketQueries.set(socketId, socketHashes);
      }
      socketHashes.add(hash);
      this.reservations.set(hash, (this.reservations.get(hash) ?? 0) + 1);
    }
    this.pendingSockets.set(socketId, (this.pendingSockets.get(socketId) ?? 0) + 1);

    try {
      let cached = this.queries.get(hash);
      const reused = Boolean(cached);
      let created = false;
      if (!cached) {
        let creation = this.creating.get(hash);
        if (!creation) {
          created = true;
          creation = this._createCached({
            hash,
            modelType,
            query,
            user,
            expand,
            selection,
            emitOrder: !orderOptedOut,
            dependency: dependencyPlan(query, steps, compiled.sql),
          });
          this.creating.set(hash, creation);
        }
        try {
          cached = await creation;
        } finally {
          if (this.creating.get(hash) === creation) this.creating.delete(hash);
        }
      }

      if (
        (this.socketGenerations.get(socketId) ?? 0) !== socketGeneration ||
        !this.socketQueries.get(socketId)?.has(hash)
      ) {
        this._deleteCachedIfUnused(cached);
        return { hash, items: [], totalCount: 0 };
      }

      cached.subscribers.add(socketId);
      // Honour the most-restrictive emitOrder choice across all subscribers
      // sharing this hash.
      if (orderOptedOut) cached.emitOrder = false;
      await this._reconcileCreation(cached);
      if (extra.force && !created) await this._forceReeval(cached);
      const totalCount =
        reused && !extra.force ? await this._count(cached.query) : cached.totalCount;
      if (
        (this.socketGenerations.get(socketId) ?? 0) !== socketGeneration ||
        !this.socketQueries.get(socketId)?.has(hash)
      ) {
        cached.subscribers.delete(socketId);
        this._deleteCachedIfUnused(cached);
        return { hash, items: [], totalCount: 0 };
      }

      // When the IO backend supports rooms, join the socket so the
      // `_reeval` broadcast (`io.to(room).emit`) reaches it. Skipped on
      // re-subscribe: Socket.IO's `join` is idempotent but the call
      // round-trips through the adapter, so guard on alreadySubscribed.
      if (this.joinRoom && !alreadySubscribed) {
        this.joinRoom(socketId, this._roomFor(hash));
      }

      return { hash, items: [...cached.result.values()], totalCount };
    } catch (err) {
      if (reserved) this._releaseReservation(socketId, hash);
      throw err;
    } finally {
      const pending = (this.pendingSockets.get(socketId) ?? 1) - 1;
      if (pending > 0) this.pendingSockets.set(socketId, pending);
      else {
        this.pendingSockets.delete(socketId);
        if (!this.socketQueries.has(socketId)) {
          this.socketGenerations.delete(socketId);
        }
      }
    }
  }

  /** The rows `socketId` hears for `hash` as of now, with every frame sent so far; none unless it subscribes. */
  rows(socketId: string, hash: string): Record<string, any>[] {
    const cached = this.queries.get(hash);
    return cached?.subscribers.has(socketId) ? [...cached.result.values()] : [];
  }

  private _releaseReservation(socketId: string, hash: string): void {
    this.unsubscribe(socketId, hash);
  }

  private async _createCached(opts: {
    hash: string;
    modelType: string;
    query: QueryChain<any>;
    user: SanitizerUser;
    expand: readonly ResolvedExpand[];
    selection: Selection;
    emitOrder: boolean;
    dependency: CachedQuery["dependency"];
  }): Promise<CachedQuery> {
    const { hash, modelType, query, user, expand, selection, emitOrder, dependency } = opts;
    const watchedTypes = new Set([modelType, ...expand.map((entry) => entry.targetType)]);
    const revisions = new Map(
      [...watchedTypes].map((type) => [type, this.changeRevisions.get(type) ?? 0]),
    );
    const refreshRevision = this.refreshRevision;
    const { result, places, totalCount } = await this._execQuery(opts);
    const overrides = realtimeOverridesFor(query);
    const cached: CachedQuery = {
      hash,
      generation: 0,
      modelType,
      query,
      user,
      expand,
      selection,
      result,
      places,
      totalCount,
      subscribers: new Set(),
      emitOrder,
      dependency,
      creationReconcile: null,
      needsCreationReconcile: false,
      held: new Set(),
      coalesce: {
        debounceTimer: null,
        maxWaitTimer: null,
        inFlight: null,
        needsFollowup: false,
        lastRunAt: 0,
        full: false,
        root: new Set(),
        linked: new Set(),
        during: [],
        debounceMs: overrides.debounceMs ?? this.defaultDebounceMs,
        maxWaitMs: overrides.maxWaitMs ?? this.defaultMaxWaitMs,
      },
    };
    this.queries.set(hash, cached);

    if (!this.typeIndex.has(modelType)) {
      this.typeIndex.set(modelType, new Set());
    }
    this.typeIndex.get(modelType)!.add(cached);
    if (!this.admissionFields.has(modelType)) this.admissionFields.set(modelType, new Set(["id"]));
    for (const field of dependency.filter.fields) this.admissionFields.get(modelType)!.add(field);
    this._index(cached);
    cached.needsCreationReconcile =
      refreshRevision !== this.refreshRevision ||
      [...revisions].some(([type, revision]) => (this.changeRevisions.get(type) ?? 0) !== revision);
    return cached;
  }

  private async _reconcileCreation(cached: CachedQuery): Promise<void> {
    if (this._hasPendingRefresh(cached)) {
      cached.needsCreationReconcile = true;
    }
    if (cached.creationReconcile) {
      await cached.creationReconcile;
      return;
    }
    if (!cached.needsCreationReconcile) return;
    cached.needsCreationReconcile = false;
    const reconciliation = this._forceReeval(cached);
    cached.creationReconcile = reconciliation;
    try {
      await reconciliation;
    } finally {
      if (cached.creationReconcile === reconciliation) {
        cached.creationReconcile = null;
      }
    }
  }

  private _hasPendingRefresh(cached: CachedQuery): boolean {
    const c = cached.coalesce;
    return c.full || c.root.size > 0 || c.linked.size > 0;
  }

  // ── Unsubscribe ────────────────────────────────────────────────────

  unsubscribe(socketId: string, hash: string): void {
    const hashes = this.socketQueries.get(socketId);
    if (hashes?.delete(hash)) this._unreserve(hash);
    if (hashes?.size === 0) this.socketQueries.delete(socketId);

    const cached = this.queries.get(hash);
    if (!cached) return;

    const wasSubscribed = cached.subscribers.delete(socketId);

    if (wasSubscribed && this.leaveRoom) {
      this.leaveRoom(socketId, this._roomFor(hash));
    }

    this._deleteCachedIfUnused(cached);
  }

  unsubscribeAll(socketId: string): void {
    this.socketGenerations.set(socketId, (this.socketGenerations.get(socketId) ?? 0) + 1);
    const hashes = this.socketQueries.get(socketId);
    if (!hashes) {
      if (!this.pendingSockets.has(socketId)) {
        this.socketGenerations.delete(socketId);
      }
      return;
    }
    this.socketQueries.delete(socketId);

    for (const hash of hashes) {
      this._unreserve(hash);
      const cached = this.queries.get(hash);
      if (!cached) continue;
      const wasSubscribed = cached.subscribers.delete(socketId);
      if (wasSubscribed && this.leaveRoom) {
        this.leaveRoom(socketId, this._roomFor(hash));
      }
      this._deleteCachedIfUnused(cached);
    }
  }

  private _deleteCachedIfUnused(cached: CachedQuery): void {
    if (cached.subscribers.size > 0 || this.reservations.has(cached.hash)) return;
    if (this.queries.get(cached.hash) !== cached) return;
    cached.generation++;
    this._teardownCoalesce(cached);
    this.queries.delete(cached.hash);
    this.typeIndex.get(cached.modelType)?.delete(cached);
    this._release(cached);
  }

  private _unreserve(hash: string): void {
    const left = (this.reservations.get(hash) ?? 1) - 1;
    if (left > 0) this.reservations.set(hash, left);
    else this.reservations.delete(hash);
  }

  private _lead(cached: CachedQuery, type: string, part: string): void {
    const key = leadKey(type, part);
    cached.held.add(key);
    const queries = this.leads.get(key);
    if (queries) queries.add(cached);
    else this.leads.set(key, new Set([cached]));
  }

  /** Lead changes of `rows`, and of the rows they link to, to this query. */
  private _hold(cached: CachedQuery, rows: Iterable<Record<string, any>>): void {
    for (const row of rows) {
      this._lead(cached, cached.modelType, row.id);
      for (const { targetType, refField } of cached.expand) {
        const id = getWireRefId(row, refField);
        if (id) this._lead(cached, targetType, id);
      }
    }
  }

  private _release(cached: CachedQuery): void {
    for (const key of cached.held) {
      const queries = this.leads.get(key);
      queries?.delete(cached);
      if (queries?.size === 0) this.leads.delete(key);
    }
    cached.held.clear();
  }

  /** Lead changes to this query as its result stands. */
  private _index(cached: CachedQuery): void {
    this._release(cached);
    this._hold(cached, cached.result.values());
    // Any row can move the window of an offset.
    const { filter, hasOffset } = cached.dependency;
    for (const part of hasOffset ? [ANY_ROW] : filter.leads)
      this._lead(cached, cached.modelType, part);
  }

  // ── On Model Change ────────────────────────────────────────────────

  /** Route one committed Postgres row change to affected local caches. */
  onModelChange(modelType: string, change?: Change): void {
    this.changeRevisions.set(modelType, (this.changeRevisions.get(modelType) ?? 0) + 1);
    if (!change) {
      for (const cached of this.queries.values()) {
        const watches =
          cached.modelType === modelType ||
          cached.expand.some((entry) => entry.targetType === modelType);
        if (watches) this._scheduleFullReeval(cached);
      }
      return;
    }
    for (const cached of this.refreshing) cached.coalesce.during.push({ modelType, id: change.id });
    for (const cached of this.leads.get(leadKey(modelType, change.id)) ?? []) {
      this._refreshHeld(cached, modelType, change.id);
    }
    if (this.typeIndex.get(modelType)?.size) void this._admit(modelType, change);
  }

  /** Refresh a query that shows the changed row, as its own row or as a linked one. */
  private _refreshHeld(cached: CachedQuery, modelType: string, id: string): void {
    if (cached.modelType === modelType && cached.result.has(id)) this._scheduleRoot(cached, id);
    if (cached.expand.some((entry) => entry.targetType === modelType)) {
      if (!cached.coalesce.full) cached.coalesce.linked.add(leadKey(modelType, id));
      this._schedule(cached);
    }
  }

  /** Reconcile every local cache after a non-durable LISTEN connection gap. */
  refreshAll(): void {
    this.refreshRevision++;
    for (const cached of this.queries.values()) {
      this._scheduleFullReeval(cached);
    }
  }

  // ── Re-evaluation ──────────────────────────────────────────────────

  /** Whether a changed row alone cannot tell what the query holds now. */
  private _requiresFullReeval(cached: CachedQuery): boolean {
    const { hasOffset, hasOpaqueOrder, hasStableOrder, orderFields } = cached.dependency;
    if (hasOffset || hasOpaqueOrder) return true;
    // Every save moves it, so reading the row first would be one read more.
    if (orderFields.has("updatedAt")) return true;
    // An unordered result its limit cuts cannot tell which rows the limit keeps.
    return cached.result.size !== cached.totalCount && !hasStableOrder;
  }

  private _scheduleFullReeval(cached: CachedQuery): void {
    cached.coalesce.full = true;
    cached.coalesce.root.clear();
    cached.coalesce.linked.clear();
    this._schedule(cached);
  }

  /** Read a changed row of the query's own type, alone when that is enough. */
  private _scheduleRoot(cached: CachedQuery, id: string): void {
    if (this._requiresFullReeval(cached)) {
      this._scheduleFullReeval(cached);
      return;
    }
    if (!cached.coalesce.full) cached.coalesce.root.add(id);
    this._schedule(cached);
  }

  /**
   * One read of a changed row serves every query that does not show it. A row
   * a query's own steps turn away cannot enter it, and only an offset can feel
   * such a row move. A row the adapter cannot read gets the scoped read in each.
   */
  private async _admit(modelType: string, change: Change): Promise<void> {
    const row = change.op === "delete" ? null : await this._readRow(modelType, change.id);
    for (const cached of this._openTo(modelType, row)) {
      if (cached.result.has(change.id)) continue;
      const { hasOffset, filter } = cached.dependency;
      if (hasOffset || row === undefined || (row !== null && filter.admits(row)))
        this._scheduleRoot(cached, change.id);
    }
  }

  /** The queries that `row` can enter. */
  private *_openTo(modelType: string, row: ChangedRow): Iterable<CachedQuery> {
    if (row === undefined) {
      yield* this.typeIndex.get(modelType)!;
      return;
    }
    yield* this.leads.get(leadKey(modelType, ANY_ROW)) ?? [];
    for (const [field, value] of Object.entries(row ?? {}))
      yield* this.leads.get(leadKey(modelType, `${field}=${value}`)) ?? [];
  }

  private _schedule(cached: CachedQuery): void {
    if (this.queries.get(cached.hash) !== cached) return;
    const c = cached.coalesce;
    if (cached.subscribers.size === 0) return;

    if (c.inFlight) {
      c.needsFollowup = true;
      return;
    }

    // Fast-path: both windows at 0 → fire synchronously. Used by
    // tests that want predictable behaviour, and by call sites that
    // turn coalescing off via `Model.realtime`.
    if (c.debounceMs <= 0 && c.maxWaitMs <= 0) {
      void this._runRefresh(cached);
      return;
    }

    // Leading edge: a signal arriving at least `debounceMs` after
    // the last run flushes immediately — isolated writes (the common
    // case: a job lifecycle's status flips are seconds apart) reach
    // clients with zero artificial latency. Signals landing INSIDE
    // the window fall through to the trailing timer below, so a
    // burst still coalesces into one frame.
    if (Date.now() - c.lastRunAt >= c.debounceMs) {
      void this._runRefresh(cached);
      return;
    }

    // Reset the trailing debounce on every signal. Whichever timer
    // fires first wins; both get cleared at that point.
    if (c.debounceTimer) clearTimeout(c.debounceTimer);
    c.debounceTimer = setTimeout(() => {
      void this._runRefresh(cached);
    }, c.debounceMs);

    // Max-wait fires regardless. Only armed on the first signal of
    // the current window so a steady stream of writes can't push it
    // back indefinitely.
    if (!c.maxWaitTimer) {
      c.maxWaitTimer = setTimeout(() => {
        void this._runRefresh(cached);
      }, c.maxWaitMs);
    }
  }

  private _runRefresh(cached: CachedQuery): Promise<void> {
    const c = cached.coalesce;
    if (c.debounceTimer) {
      clearTimeout(c.debounceTimer);
      c.debounceTimer = null;
    }
    if (c.maxWaitTimer) {
      clearTimeout(c.maxWaitTimer);
      c.maxWaitTimer = null;
    }
    c.lastRunAt = Date.now();

    const full = c.full;
    const root = [...c.root];
    const linked = new Set(c.linked);
    c.full = false;
    c.root.clear();
    c.linked.clear();
    c.needsFollowup = false;
    this.refreshing.add(cached);
    const run = (async () => {
      // Bound the parallel DB hits across the whole manager. Without
      // the semaphore, N distinct cached queries all hitting `onModelChange`
      // in the same tick launch N concurrent SELECTs and either queue
      // on the pool or starve unrelated handlers.
      await this.reevalSemaphore.acquire();
      try {
        let didFullReeval = full;
        if (full) {
          await this._reeval(cached);
        } else {
          if (root.length) didFullReeval = await this._refreshRoots(cached, root);
          if (!didFullReeval) await this._refreshExpand(cached, linked);
        }
      } catch (err) {
        if (!full) {
          log.warn(
            `subscriptions: targeted refresh failed for ${cached.hash}; falling back to full re-eval`,
            err,
          );
          try {
            await this._reeval(cached);
          } catch (fallbackError) {
            log.error(`subscriptions: fallback re-eval failed for ${cached.hash}:`, fallbackError);
          }
        } else {
          log.error(`subscriptions: re-eval failed for ${cached.hash}:`, err);
        }
      } finally {
        this.reevalSemaphore.release();
        this.refreshing.delete(cached);
        c.inFlight = null;
      }
      for (const { modelType, id } of c.during.splice(0)) {
        if (cached.held.has(leadKey(modelType, id))) this._refreshHeld(cached, modelType, id);
      }
      if (c.needsFollowup || this._hasPendingRefresh(cached)) {
        c.needsFollowup = false;
        this._schedule(cached);
      }
    })();
    c.inFlight = run;
    return run;
  }

  /**
   * Force path — the client drift poll (`__forceRefresh: true`).
   *
   * Runs through the SAME inFlight + semaphore protocol as the
   * debounced path. The poll is timer-driven (every client, every
   * `poll` interval), so calling `_reeval` directly here would both
   * bypass the `reevalConcurrency` cap the ManagerOptions contract
   * promises AND race a debounced re-eval mid-flight on the same
   * cached query (two concurrent `_reeval`s diff against — and swap —
   * the same `cached.result`).
   *
   * If a re-eval is already in flight, wait for it to land and run a
   * fresh one: the in-flight run's DB read may predate the drift this
   * poll is asking about. Any timers armed by a follow-up are
   * absorbed — `_runRefresh` clears them on entry.
   */
  private async _forceReeval(cached: CachedQuery): Promise<void> {
    const c = cached.coalesce;
    while (c.inFlight) await c.inFlight;
    c.full = true;
    c.root.clear();
    c.linked.clear();
    await this._runRefresh(cached);
  }

  private _teardownCoalesce(cached: CachedQuery): void {
    const c = cached.coalesce;
    if (c.debounceTimer) {
      clearTimeout(c.debounceTimer);
      c.debounceTimer = null;
    }
    if (c.maxWaitTimer) {
      clearTimeout(c.maxWaitTimer);
      c.maxWaitTimer = null;
    }
    c.needsFollowup = false;
    c.lastRunAt = 0;
    c.full = false;
    c.root.clear();
    c.linked.clear();
  }

  /** Read changed roots in one scoped query; decide membership before applying the batch. */
  private async _refreshRoots(cached: CachedQuery, ids: readonly string[]): Promise<boolean> {
    if (cached.subscribers.size === 0) return false;
    const generation = cached.generation;
    const query = cached.query
      .clone()
      .whereIn("id", [...ids])
      .clearLimit();
    const adapter = this._queryAdapter(cached.query);
    const models = adapter?.executeSubscriptionQuery
      ? await adapter.executeSubscriptionQuery(query)
      : await query.find();
    if (!this._isCurrent(cached, generation)) return false;

    const places = placesOf(models, cached.dependency.orderFields);
    const changeInSize = ids.reduce(
      (delta, id) => delta + Number(places.has(id)) - Number(cached.result.has(id)),
      0,
    );
    const limit = cached.dependency.limit;
    if (
      ids.some((id) => !this._keepsOrder(cached, cached.places.get(id), places.get(id))) ||
      (limit !== null && cached.result.size + changeInSize > limit)
    ) {
      await this._reeval(cached);
      return true;
    }

    const rows = await Promise.all(
      models.map((model) => projectForWire(model, cached.user, cached.selection)),
    );
    await this._hydrateRows(cached.query, rows, cached.expand, cached.user);
    if (!this._isCurrent(cached, generation)) return false;
    const updated = new Map(rows.map((row) => [row.id, dateSafeClone(row)]));
    const ops: DiffOp[] = [];
    for (const id of ids) {
      const previous = cached.result.get(id);
      const data = updated.get(id);
      if (!data) {
        if (previous) {
          cached.result.delete(id);
          cached.places.delete(id);
          ops.push({ op: "remove", id });
        }
      } else {
        cached.result.set(id, data);
        cached.places.set(id, places.get(id)!);
        if (!previous) ops.push({ op: "add", id, data });
        else {
          const patch = visiblePatch(fastJsonPatch.compare(previous, data));
          if (patch.length > 0) ops.push({ op: "update", id, patch });
        }
      }
    }
    if (ops.some((op) => op.op === "remove")) this._index(cached);
    else this._hold(cached, updated.values());
    cached.totalCount += changeInSize;
    if (ops.length > 0) this._emit(cached, { ops });
    return false;
  }

  /**
   * Whether a row whose place went from `before` to `after` leaves the
   * others where they are. Leaving needs only a complete result. An
   * entering row also needs no order to find its place and room under
   * the limit, else the full read decides.
   */
  private _keepsOrder(cached: CachedQuery, before?: string, after?: string): boolean {
    if (before === after) return true;
    if (before !== undefined && after !== undefined) return false;
    if (cached.result.size !== cached.totalCount) return false;
    if (before !== undefined) return true;
    const { limit, hasStableOrder } = cached.dependency;
    return !hasStableOrder && (limit === null || cached.result.size < limit);
  }

  /** Batch admission reads; only a scoped refresh can send the row. */
  private async _readRow(modelType: string, id: string): Promise<ChangedRow> {
    const [first] = this.typeIndex.get(modelType)!;
    const adapter = this._queryAdapter(first!.query);
    if (!adapter?.batchFindByType) return undefined;
    try {
      let loader = this.admissionLoaders.get(adapter);
      if (!loader) {
        loader = new RefLoader(async (type, ids) => {
          await this.reevalSemaphore.acquire();
          try {
            const fields = [...this.admissionFields.get(type)!];
            return await adapter.batchFindByType(type, ids, "subscription", fields);
          } finally {
            this.reevalSemaphore.release();
          }
        });
        this.admissionLoaders.set(adapter, loader);
      }
      const model = (await loader.load(modelType, id)) as {
        __data?: Record<string, unknown>;
      } | null;
      return model ? ((model.__data ?? model) as Record<string, unknown>) : null;
    } catch {
      return undefined;
    }
  }

  private async _count(query: QueryChain<any>): Promise<number> {
    const adapter = this._queryAdapter(query);
    return adapter?.executeSubscriptionCount
      ? adapter.executeSubscriptionCount(query)
      : query.clone().count();
  }

  /** Rehydrate affected parents together so linked rows load once per target type. */
  private async _refreshExpand(cached: CachedQuery, linked: ReadonlySet<string>): Promise<void> {
    if (cached.subscribers.size === 0 || linked.size === 0) return;
    const generation = cached.generation;
    const isStale = (row: Record<string, any>, { targetType, refField }: ResolvedExpand) =>
      linked.has(leadKey(targetType, getWireRefId(row, refField) ?? ""));
    const rows = [...cached.result.values()]
      .filter((row) => cached.expand.some((entry) => isStale(row, entry)))
      .map((row) => ({ ...row }));
    const expand = cached.expand.filter((entry) => rows.some((row) => isStale(row, entry)));
    if (rows.length === 0) return;

    await this._hydrateRows(cached.query, rows, expand, cached.user);
    if (!this._isCurrent(cached, generation)) return;
    const ops: DiffOp[] = [];
    for (const row of rows) {
      const previous = cached.result.get(row.id);
      if (!previous) continue;
      const data = dateSafeClone(row);
      const patch = visiblePatch(fastJsonPatch.compare(previous, data));
      cached.result.set(data.id, data);
      if (patch.length > 0) {
        ops.push({ op: "update", id: data.id, patch });
      }
    }
    if (ops.length > 0) this._emit(cached, { ops });
  }

  private _isCurrent(cached: CachedQuery, generation: number): boolean {
    return (
      cached.generation === generation &&
      this.queries.get(cached.hash) === cached &&
      cached.subscribers.size > 0
    );
  }

  private async _reeval(cached: CachedQuery): Promise<void> {
    if (cached.subscribers.size === 0) return;
    const generation = cached.generation;

    const { result: newResult, places, totalCount } = await this._execQuery(cached);
    if (!this._isCurrent(cached, generation)) return;
    cached.totalCount = totalCount;

    const ops: DiffOp[] = [];

    for (const [id, data] of newResult) {
      const prev = cached.result.get(id);
      if (!prev) {
        ops.push({ op: "add", id, data });
      } else {
        const patch = visiblePatch(fastJsonPatch.compare(prev, data));
        if (patch.length > 0) {
          ops.push({ op: "update", id, patch });
        }
      }
    }

    for (const id of cached.result.keys()) {
      if (!newResult.has(id)) ops.push({ op: "remove", id });
    }

    // Compute the order envelope BEFORE we swap the cached result so
    // we can compare prev order to new order. Always include `order`
    // when membership changed (any add/remove) OR when the ordering
    // of surviving ids differs. Stable updates with stable order skip
    // it so we don't waste bytes.
    //
    // Queries that opted out via `.orderBy(false)` get no order
    // envelope, ever. We still emit op-only frames when ops exist;
    // we just never compute or ship the ordered id list.
    let includeOrder = false;
    let newOrder: string[] = [];
    if (cached.emitOrder) {
      const prevOrder = [...cached.result.keys()];
      newOrder = [...newResult.keys()];
      const hasMembershipChange = ops.some((o) => o.op === "add" || o.op === "remove");
      const orderChanged = !ordersEqual(prevOrder, newOrder);
      includeOrder = hasMembershipChange || orderChanged;
    }

    cached.result = newResult;
    cached.places = places;
    this._index(cached);

    if (ops.length === 0 && !includeOrder) return;

    const envelope: QueryEmitEnvelope = includeOrder ? { ops, order: newOrder } : { ops };

    this._emit(cached, envelope);
  }

  private _emit(cached: CachedQuery, envelope: QueryEmitEnvelope): void {
    const event = `query:${cached.hash}`;
    if (this.emitToRoom) {
      // Single broadcast — Socket.IO walks the room's socket set and
      // emits to each transport in one pass. For N subscribers this
      // is O(1) emits at the manager layer instead of O(N).
      this.emitToRoom(this._roomFor(cached.hash), event, envelope);
    } else {
      for (const socketId of cached.subscribers) {
        this.emitToSocket(socketId, event, envelope);
      }
    }
  }

  // ── Query Execution ────────────────────────────────────────────────

  private async _execQuery({
    query,
    expand,
    selection,
    user,
    dependency,
  }: Pick<CachedQuery, "query" | "expand" | "selection" | "user" | "dependency">): Promise<
    Pick<CachedQuery, "result" | "places" | "totalCount">
  > {
    const cloned = query.clone();
    const adapter = this._queryAdapter(query);
    const models = adapter?.executeSubscriptionQuery
      ? await adapter.executeSubscriptionQuery(cloned)
      : await cloned.find();
    const wireRows = await Promise.all(
      models.map((model) => projectForWire(model, user, selection)),
    );

    const [totalCount] = await Promise.all([
      !dependency.hasOffset && (dependency.limit === null || models.length < dependency.limit)
        ? models.length
        : this._count(query),
      this._hydrateRows(query, wireRows, expand, user),
    ]);
    return {
      result: new Map(wireRows.map((row) => [row.id, dateSafeClone(row)])),
      places: placesOf(models, dependency.orderFields),
      totalCount,
    };
  }

  private async _hydrateRows(
    query: QueryChain<any>,
    wireRows: Record<string, any>[],
    expand: readonly ResolvedExpand[],
    user: SanitizerUser,
  ): Promise<void> {
    if (expand.length === 0 || wireRows.length === 0) return;

    // Change notifications have no request context. This loader belongs to
    // the refresh and reads the primary, as the root query does.
    const adapter = this._queryAdapter(query);
    if (!adapter?.batchFindByType) return;
    const loader = new RefLoader((type, ids) =>
      adapter.batchFindByType(type, ids, "subscription"),
    );
    await hydrateExpansions(wireRows, expand, loader, user ?? undefined);
  }

  private _queryAdapter(query: QueryChain<any>): BackendAdapter | null {
    return query.__adapter as BackendAdapter | null;
  }

  // ── Stats ──────────────────────────────────────────────────────────

  get stats() {
    let totalSubscribers = 0;
    for (const cached of this.queries.values()) totalSubscribers += cached.subscribers.size;
    return {
      queries: this.queries.size,
      subscribers: totalSubscribers,
      sockets: this.socketQueries.size,
    };
  }
}
