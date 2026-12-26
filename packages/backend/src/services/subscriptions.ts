/**
 * Live queries. Everyone who asks the same thing shares one cached result. A changed row is read
 * again on its own when that can tell what the result holds now, and with the whole query when it
 * cannot; what moved goes out as add, remove and patch operations.
 */

import { createHash } from "node:crypto";
import fastJsonPatch, { type Operation } from "fast-json-patch";
import {
  dateSafeClone,
  orderEmissionDisabled,
  SESSION_BOUNDARY_ERRORS,
  type QueryChain,
  type QueryStep,
} from "@parcae/model";

import type { BackendAdapter } from "../adapters/model";
import { ClientError } from "../helpers";
import { log } from "../logger";
import type { Change } from "./change-bus";
import { selectionKey, WHOLE, type Selection } from "./derived-fields";
import {
  getWireRefId,
  hydrateExpansions,
  projectForWire,
  type ResolvedExpand,
} from "./hydrate-expansions";
import { ANY_ROW, dependencyOf, leadPart, type QueryDependency } from "./query-dependency";
import { RefLoader } from "./ref-loader";

// ─── Types ───────────────────────────────────────────────────────────────────

type DiffOp =
  | { op: "add"; id: string; data: Row }
  | { op: "remove"; id: string }
  | { op: "update"; id: string; patch: Operation[] };

type Row = Record<string, any>;
type User = { id: string; [claim: string]: unknown } | null;

/** What a live query sends on `query:{hash}`. */
export interface QueryEmitEnvelope {
  ops: DiffOp[];
  /** Every id in order, when rows came, left or moved. */
  order?: string[];
}

/** One session on one socket. What it hears stops when it closes, and the socket's next session is another one. */
export interface QueryListener {
  readonly socket: { join(room: string): unknown; leave(room: string): unknown };
  /** The queries it hears or waits for, by hash. */
  readonly hashes: Set<string>;
  open: boolean;
}

interface QueryIdentity {
  hash: string;
  query: QueryChain<any>;
  /** Who `sanitize()` makes the rows for. */
  user: User;
  expand: readonly ResolvedExpand[];
  /** What its `select` sends, kept on every row it sends. */
  selection: Selection;
  /** False when the query carries `.orderBy(false)`. */
  emitOrder: boolean;
}

interface CachedQuery extends QueryIdentity {
  modelType: string;
  dependency: QueryDependency;
  /** In the order the database gave them. */
  result: Map<string, Row>;
  /** What each row in `result` is ordered by; a row whose value moved needs a full read. */
  places: Map<string, string>;
  /** Matching rows, with those past the limit. */
  totalCount: number;
  listeners: Set<QueryListener>;
  /** The keys in `leads` that lead here. */
  held: Set<string>;
  /** Settles with the first read. */
  ready: Promise<void>;
  /** What changed since the last read began. */
  pending: {
    full: boolean;
    /** The changed rows of the query's own type, by id. */
    root: Set<string>;
    /** The changed linked rows, as `leadKey`s. */
    linked: Set<string>;
    /** Changes that came while a read was in flight, which may predate them. */
    during: { modelType: string; id: string }[];
    inFlight: Promise<void> | null;
    /** The last read failed, so the result is stale until one lands. */
    failed: boolean;
    lastRunAt: number;
    /** When the first change of this window came. */
    since: number | null;
    timer: ReturnType<typeof setTimeout> | undefined;
  };
  pace: Pace;
}

interface SubscriptionOptions {
  listener: QueryListener;
  query: QueryChain<any>;
  /** The steps `query` replays. */
  steps: readonly QueryStep[];
  user?: User;
  expand?: readonly ResolvedExpand[];
  selection?: Selection;
  /** Read the database again, and send every listener what had drifted. */
  force?: boolean;
}

/** A change waits for `debounceMs` of quiet, but never longer than `maxWaitMs`. */
interface Pace {
  debounceMs: number;
  maxWaitMs: number;
}

interface ManagerOptions extends Partial<Pace> {
  /** How many refreshes read the database at once. */
  reevalConcurrency?: number;
  /** How many live queries one socket may hold: past it, a client is looping. */
  maxSubscriptionsPerSocket?: number;
}

/** A failed read is tried again this often, until one lands. */
const RETRY: Pace = { debounceMs: 1_000, maxWaitMs: 1_000 };

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Two queries share a result only when all of this is the same. */
function hashOf(
  { sql, bindings }: { sql: string; bindings: readonly unknown[] },
  { expand, selection, user, emitOrder }: Omit<QueryIdentity, "hash" | "query">,
): string {
  const expandKey = expand
    .map(({ refField, projection }) =>
      projection ? `${refField}.{${[...projection].sort()}}` : refField,
    )
    .sort();
  const identity = { sql, bindings, expandKey, selection: selectionKey(selection), user, emitOrder };
  const inKeyOrder = (_key: string, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value;
  return createHash("sha256").update(JSON.stringify(identity, inKeyOrder)).digest("hex").slice(0, 16);
}

/** The room of a query's listeners, and the event they hear. */
const channelOf = (hash: string): string => `query:${hash}`;

/** A row by its id, or the rows of one field value. */
const leadKey = (type: string, part: string): string => `${type}\0${part}`;

function addTo<K, V>(sets: Map<K, Set<V>>, key: K, value: V): void {
  const set = sets.get(key);
  if (set) set.add(value);
  else sets.set(key, new Set([value]));
}

/** By id, the values that each row is ordered by. */
function placesOf(models: readonly any[], orderFields: ReadonlySet<string>): Map<string, string> {
  return new Map(
    models.map(({ __data: row }) => [row.id, JSON.stringify([...orderFields].map((field) => row[field]))]),
  );
}

/**
 * How `id` went from `before` to `after`. A patch that only moves `updatedAt` shows a reader
 * nothing, so it is not sent. Any other patch keeps it, so a client's copy stays the version a
 * resync compares (`rowVersion`).
 */
function diffRow(id: string, before: Row | undefined, after: Row | undefined): DiffOp[] {
  if (!after) return before ? [{ op: "remove", id }] : [];
  if (!before) return [{ op: "add", id, data: after }];
  const patch = fastJsonPatch.compare(before, after);
  return patch.every(({ path }) => path.endsWith("/updatedAt")) ? [] : [{ op: "update", id, patch }];
}

/** Lets `free` pieces of work run at once; the others wait their turn. */
class Semaphore {
  private readonly waiting: Array<() => void> = [];
  constructor(private free: number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

function assertOpen({ open }: QueryListener): void {
  if (!open) throw new ClientError(SESSION_BOUNDARY_ERRORS.changed, 409);
}

// ─── Manager ─────────────────────────────────────────────────────────────────

export class QuerySubscriptionManager {
  /** Every query somebody hears or waits for. */
  private readonly queries = new Map<string, CachedQuery>();
  private readonly byType = new Map<string, Set<CachedQuery>>();
  /** From a changed row to the queries that show it, or that a row like it can enter. */
  private readonly leads = new Map<string, Set<CachedQuery>>();
  private readonly reading = new Set<CachedQuery>();
  /** The columns that decide which queries a row can enter, by type. */
  private readonly admissionFields = new Map<string, Set<string>>();
  private readonly admissionLoader: RefLoader;
  private readonly refreshes: Semaphore;
  private readonly pace: Pace;
  private readonly maxPerSocket: number;

  constructor(
    private readonly adapter: BackendAdapter,
    /** Sends to everyone in the room `channel`. */
    private readonly emit: (channel: string, envelope: QueryEmitEnvelope) => void,
    {
      debounceMs = 25,
      maxWaitMs = 100,
      reevalConcurrency = 8,
      maxSubscriptionsPerSocket = 500,
    }: ManagerOptions = {},
  ) {
    this.pace = { debounceMs, maxWaitMs };
    this.maxPerSocket = maxSubscriptionsPerSocket;
    this.refreshes = new Semaphore(reevalConcurrency);
    this.admissionLoader = new RefLoader((type, ids) =>
      this.refreshes.run(() =>
        adapter.batchFindByType(type, ids, "subscription", [...this.admissionFields.get(type)!]),
      ),
    );
  }

  // ── Listeners ──────────────────────────────────────────────────────

  /**
   * Joins `listener` to the query's room. Call `rows` as the answer goes out: every frame sent
   * before is in it, and every later one reaches the socket after it.
   */
  async subscribe({
    listener,
    query,
    steps,
    user = null,
    expand = [],
    selection = WHOLE,
    force = false,
  }: SubscriptionOptions): Promise<{ hash: string; rows: () => Row[]; totalCount: number }> {
    assertOpen(listener);
    const compiled = query.exec().toSQL();
    const shape = {
      user: user && dateSafeClone(user),
      expand,
      selection,
      emitOrder: !orderEmissionDisabled(steps),
    };
    const hash = hashOf(compiled, shape);

    const isNew = !listener.hashes.has(hash);
    if (isNew && listener.hashes.size >= this.maxPerSocket) {
      log.warn(`A socket asked for more than ${this.maxPerSocket} live queries; refused ${query.__modelType}`);
      throw new ClientError(`This connection already has ${this.maxPerSocket} live queries`, 429);
    }
    const known = this.queries.get(hash);
    const cached =
      known ?? this._open({ hash, query, ...shape }, dependencyOf(query, steps, compiled.sql));
    cached.listeners.add(listener);
    listener.hashes.add(hash);

    try {
      await cached.ready;
      if (known && force) await this._readAgain(cached);
      // Rows past the limit come and go unseen, so a kept count can be old.
      const totalCount =
        known && !force ? await this._countAll(cached, cached.result.size) : cached.totalCount;
      assertOpen(listener);
      if (listener.hashes.has(hash)) listener.socket.join(channelOf(hash));
      return { hash, rows: () => [...cached.result.values()], totalCount };
    } catch (err) {
      if (isNew) this.unsubscribe(listener, hash);
      throw err;
    }
  }

  unsubscribe(listener: QueryListener, hash: string): void {
    if (!listener.hashes.delete(hash)) return;
    listener.socket.leave(channelOf(hash));
    const cached = this.queries.get(hash);
    cached?.listeners.delete(listener);
    if (cached?.listeners.size === 0) this._drop(cached);
  }

  /** Ends the session: what it still waits for never joins. */
  close(listener: QueryListener): void {
    listener.open = false;
    for (const hash of listener.hashes) this.unsubscribe(listener, hash);
  }

  private _open(identity: QueryIdentity, dependency: QueryDependency): CachedQuery {
    const { query } = identity;
    const cached: CachedQuery = {
      ...identity,
      modelType: query.__modelType,
      dependency,
      result: new Map(),
      places: new Map(),
      totalCount: 0,
      listeners: new Set(),
      held: new Set(),
      ready: Promise.resolve(),
      pending: {
        full: false,
        root: new Set(),
        linked: new Set(),
        during: [],
        inFlight: null,
        failed: false,
        lastRunAt: 0,
        since: null,
        timer: undefined,
      },
      pace: { ...this.pace, ...query.__modelClass?.realtime },
    };
    this.queries.set(cached.hash, cached);
    addTo(this.byType, cached.modelType, cached);
    for (const field of ["id", ...dependency.filter.fields]) {
      addTo(this.admissionFields, cached.modelType, field);
    }
    // Before the first read, so that a change during it is heard.
    this._index(cached);
    cached.ready = this._run(cached, async () => this._keep(cached, await this._read(cached))).catch((err) => {
      this._drop(cached);
      throw err;
    });
    return cached;
  }

  private _drop(cached: CachedQuery): void {
    if (!this._isLive(cached)) return;
    clearTimeout(cached.pending.timer);
    this.queries.delete(cached.hash);
    this.byType.get(cached.modelType)!.delete(cached);
    this._release(cached);
    for (const listener of cached.listeners) listener.hashes.delete(cached.hash);
  }

  /** False once nobody hears it; the same query is then another cache. */
  private _isLive(cached: CachedQuery): boolean {
    return this.queries.get(cached.hash) === cached;
  }

  // ── From a change to the queries it can touch ──────────────────────

  private _lead(cached: CachedQuery, type: string, part: string): void {
    const key = leadKey(type, part);
    cached.held.add(key);
    addTo(this.leads, key, cached);
  }

  /** Lead changes of `rows`, and of the rows they link to, to this query. */
  private _hold(cached: CachedQuery, rows: Iterable<Row>): void {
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

  /** Route one committed Postgres row change to the queries it can touch. */
  onModelChange(modelType: string, change: Change): void {
    const { id } = change;
    for (const cached of this.reading) cached.pending.during.push({ modelType, id });
    for (const cached of this.leads.get(leadKey(modelType, id)) ?? []) {
      this._markHeld(cached, modelType, id);
      this._schedule(cached);
    }
    if (this.byType.get(modelType)?.size) void this._admit(modelType, change);
  }

  /** The connection that hears changes was down, so any of them may have been missed. */
  refreshAll(): void {
    for (const cached of this.queries.values()) {
      cached.pending.full = true;
      this._schedule(cached);
    }
  }

  /** The query shows the changed row, as its own row or as a linked one. */
  private _markHeld(cached: CachedQuery, modelType: string, id: string): void {
    if (cached.modelType === modelType && cached.result.has(id)) cached.pending.root.add(id);
    if (cached.expand.some((entry) => entry.targetType === modelType)) {
      cached.pending.linked.add(leadKey(modelType, id));
    }
  }

  /**
   * One read of a changed row serves every query that does not show it. A row
   * a query's own steps turn away cannot enter it, and only an offset can feel
   * such a row move. A row that cannot be read gets the scoped read in each.
   */
  private async _admit(modelType: string, { op, id }: Change): Promise<void> {
    const row = op === "delete" ? null : await this._readRow(modelType, id);
    for (const cached of this._openTo(modelType, row)) {
      if (cached.result.has(id)) continue;
      const { hasOffset, filter } = cached.dependency;
      if (hasOffset || row === undefined || (row !== null && filter.admits(row))) {
        cached.pending.root.add(id);
        this._schedule(cached);
      }
    }
  }

  /** The changed row's admission columns: null once deleted, undefined when the read fails. */
  private async _readRow(type: string, id: string): Promise<Row | null | undefined> {
    try {
      const model = (await this.admissionLoader.load(type, id)) as { __data: Row } | null;
      return model && model.__data;
    } catch {
      return undefined;
    }
  }

  /** The queries that `row` can enter. */
  private *_openTo(modelType: string, row: Row | null | undefined): Iterable<CachedQuery> {
    if (row === undefined) {
      yield* this.byType.get(modelType)!;
      return;
    }
    yield* this.leads.get(leadKey(modelType, ANY_ROW)) ?? [];
    for (const [field, value] of Object.entries(row ?? {}))
      yield* this.leads.get(leadKey(modelType, leadPart(field, value))) ?? [];
  }

  // ── Refreshes ──────────────────────────────────────────────────────

  /** The first change after a quiet while is read at once; those close behind it wait and share a read. */
  private _schedule(cached: CachedQuery): void {
    const { pending } = cached;
    if (pending.inFlight || !this._isLive(cached)) return;
    if (!pending.full && !pending.root.size && !pending.linked.size) return;
    const { debounceMs, maxWaitMs } = pending.failed ? RETRY : cached.pace;
    // `_refresh` reports its own failure and stays pending.
    const refresh = () => void this._refresh(cached).catch(() => {});
    const now = Date.now();
    if (now - pending.lastRunAt >= debounceMs) return refresh();
    pending.since ??= now;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(refresh, Math.min(debounceMs, pending.since + maxWaitMs - now));
  }

  /** One read at a time. A change during it may be newer than what it saw, so that is looked at after. */
  private _run(cached: CachedQuery, read: () => Promise<void>): Promise<void> {
    const { pending } = cached;
    this.reading.add(cached);
    pending.inFlight = read().finally(() => {
      this.reading.delete(cached);
      pending.inFlight = null;
      for (const { modelType, id } of pending.during.splice(0)) {
        if (cached.held.has(leadKey(modelType, id))) this._markHeld(cached, modelType, id);
      }
      this._schedule(cached);
    });
    return pending.inFlight;
  }

  /** Reads what changed, and all of it when that cannot tell what the query holds now. */
  private _refresh(cached: CachedQuery): Promise<void> {
    const { pending } = cached;
    const { full, root, linked } = pending;
    clearTimeout(pending.timer);
    Object.assign(pending, { full: false, failed: false, root: new Set(), linked: new Set() });
    pending.since = null;
    pending.lastRunAt = Date.now();
    return this._run(cached, () =>
      this.refreshes.run(async () => {
        if (!this._isLive(cached)) return;
        try {
          if (full || !(await this._refreshRows(cached, root, linked))) await this._refreshAll(cached);
        } catch (err) {
          pending.full = pending.failed = true;
          log.error(`Live query ${cached.hash} (${cached.modelType}) could not refresh and tries again:`, err);
          throw err;
        }
      }),
    );
  }

  /** Resolves with a read that began after this call. */
  private async _readAgain(cached: CachedQuery): Promise<void> {
    while (cached.pending.inFlight) await cached.pending.inFlight.catch(() => {});
    cached.pending.full = true;
    await this._refresh(cached);
  }

  private async _refreshAll(cached: CachedQuery): Promise<void> {
    const read = await this._read(cached);
    if (!this._isLive(cached)) return;
    const { result: before, emitOrder } = cached;
    const { result } = read;
    // Kept and sent in one step: an answer that left between them would hold these ops already.
    this._keep(cached, read);
    const ids = new Set([...result.keys(), ...before.keys()]);
    const ops = [...ids].flatMap((id) => diffRow(id, before.get(id), result.get(id)));
    const order = [...result.keys()];
    const had = [...before.keys()];
    const moved = order.length !== had.length || order.some((id, index) => id !== had[index]);
    this._send(cached, emitOrder && moved ? { ops, order } : { ops });
  }

  /** Reads only the changed rows; false when they cannot tell what the query holds now. */
  private async _refreshRows(
    cached: CachedQuery,
    root: ReadonlySet<string>,
    linked: ReadonlySet<string>,
  ): Promise<boolean> {
    try {
      if (root.size && !(await this._refreshRoots(cached, [...root]))) return false;
      if (linked.size) await this._refreshLinked(cached, linked);
      return true;
    } catch (err) {
      log.warn(`Live query ${cached.hash} (${cached.modelType}) reads whole; its changed rows failed:`, err);
      return false;
    }
  }

  private _needsFullRead({ dependency, result, totalCount }: CachedQuery): boolean {
    const { hasOffset, hasOpaqueOrder, hasStableOrder, orderFields } = dependency;
    if (hasOffset || hasOpaqueOrder) return true;
    // Every save moves it, so reading the row first would be one read more.
    if (orderFields.has("updatedAt")) return true;
    // An unordered result its limit cuts cannot tell which rows the limit keeps.
    return result.size !== totalCount && !hasStableOrder;
  }

  /** Reads the changed rows in one scoped query; decides membership before it applies any. */
  private async _refreshRoots(cached: CachedQuery, ids: readonly string[]): Promise<boolean> {
    if (this._needsFullRead(cached)) return false;
    const { result, places, dependency } = cached;
    const models = await this.adapter.executeSubscriptionQuery(
      cached.query.clone().whereIn("id", [...ids]).clearLimit(),
    );
    const placesNow = placesOf(models, dependency.orderFields);
    const growth = ids.reduce(
      (sum, id) => sum + Number(placesNow.has(id)) - Number(result.has(id)),
      0,
    );
    if (ids.some((id) => !this._keepsOrder(cached, places.get(id), placesNow.get(id)))) return false;
    if (dependency.limit !== null && result.size + growth > dependency.limit) return false;

    const rows = await this._toWire(cached, models);
    if (!this._isLive(cached)) return true;
    const ops = ids.flatMap((id) => {
      const before = result.get(id);
      const after = rows.get(id);
      if (after) {
        result.set(id, after);
        places.set(id, placesNow.get(id)!);
      } else {
        result.delete(id);
        places.delete(id);
      }
      return diffRow(id, before, after);
    });
    if (ops.some(({ op }) => op === "remove")) this._index(cached);
    else this._hold(cached, rows.values());
    cached.totalCount += growth;
    this._send(cached, { ops });
    return true;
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

  /** Embeds the changed linked rows again, in the rows that link to them. */
  private async _refreshLinked(cached: CachedQuery, linked: ReadonlySet<string>): Promise<void> {
    const isStale = (row: Row, { targetType, refField }: ResolvedExpand) =>
      linked.has(leadKey(targetType, getWireRefId(row, refField) ?? ""));
    const rows = [...cached.result.values()]
      .filter((row) => cached.expand.some((entry) => isStale(row, entry)))
      .map((row) => ({ ...row }));
    const expand = cached.expand.filter((entry) => rows.some((row) => isStale(row, entry)));
    await this._embed(rows, expand, cached.user);
    if (!this._isLive(cached)) return;
    const ops = rows.flatMap((row) => {
      const before = cached.result.get(row.id);
      const after = dateSafeClone(row);
      cached.result.set(row.id, after);
      return diffRow(row.id, before, after);
    });
    this._send(cached, { ops });
  }

  private _send(cached: CachedQuery, envelope: QueryEmitEnvelope): void {
    if (envelope.ops.length || envelope.order) this.emit(channelOf(cached.hash), envelope);
  }

  // ── Reads ──────────────────────────────────────────────────────────

  private async _read(cached: CachedQuery): Promise<Pick<CachedQuery, "result" | "places" | "totalCount">> {
    const { query, dependency } = cached;
    const models = await this.adapter.executeSubscriptionQuery(query);
    const [result, totalCount] = await Promise.all([
      this._toWire(cached, models),
      this._countAll(cached, models.length),
    ]);
    return { result, totalCount, places: placesOf(models, dependency.orderFields) };
  }

  private _keep(cached: CachedQuery, read: Awaited<ReturnType<typeof this._read>>): void {
    Object.assign(cached, read);
    if (this._isLive(cached)) this._index(cached);
  }

  /** A result shorter than its limit is whole, so it counts itself. */
  private async _countAll({ query, dependency }: CachedQuery, size: number): Promise<number> {
    const { hasOffset, limit } = dependency;
    if (!hasOffset && (limit === null || size < limit)) return size;
    return this.adapter.executeSubscriptionCount(query);
  }

  /** `models` as `cached` sends them, by id. */
  private async _toWire(cached: CachedQuery, models: readonly any[]): Promise<Map<string, Row>> {
    const { user, selection, expand } = cached;
    const rows = await Promise.all(models.map((model) => projectForWire(model, user, selection)));
    await this._embed(rows, expand, user);
    return new Map(rows.map((row) => [row.id, dateSafeClone(row)]));
  }

  /** A change has no request, so its linked rows come from the primary, as the query's own rows do. */
  private _embed(
    rows: Row[],
    expand: readonly ResolvedExpand[],
    user: User,
  ): Promise<void> {
    const loader = new RefLoader((type, ids) =>
      this.adapter.batchFindByType(type, ids, "subscription"),
    );
    return hydrateExpansions(rows, expand, loader, user);
  }

  get stats(): { queries: number; subscribers: number; sockets: number } {
    const listeners = [...this.queries.values()].flatMap((cached) => [...cached.listeners]);
    return {
      queries: this.queries.size,
      subscribers: listeners.length,
      sockets: new Set(listeners).size,
    };
  }
}
