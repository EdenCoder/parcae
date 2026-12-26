# Realtime Reference

Parcae's realtime stack keeps `useQuery()` result sets live. A client subscribes to a
query; committed Postgres row changes refresh the affected cached row or expansion when
safe, with a full scoped query fallback for membership and ordering changes. The server
emits surgical add/remove/update ops to every subscribed socket. Diffing, coalescing, and
ordering are all **server-side**; the client just applies the ops it receives.

The pieces:

- **`QuerySubscriptionManager`** (`services/subscriptions.ts`) — owns cached queries,
  targeted refreshes, full re-evals, diffing, coalescing, and the wire envelope.
- **`ChangeBus`** (`services/change-bus.ts`) — one dedicated Postgres LISTEN connection per
  server process.
- **Change triggers** (`services/change-triggers.ts`) — transactional row notifications for
  every framework-managed model table.
- **Socket.IO RPC bridge** (`app.ts` `io.on("connection")` + `socket-fake-res.ts`) — pipes
  socket frames through the same Polka HTTP handler as REST, plus the `hello`/`resync` protocol.
- **`useQuery()`** (`packages/sdk/src/react/useQuery.ts`) — the client cache, ops application,
  and reconnect resync.

---

## PubSub and locks

Source: `packages/backend/src/services/pubsub.ts`

Redis-backed application event bus and distributed lock. Falls back to an in-process
`eventemitter3` `EventEmitter` when no Redis URL is configured. Realtime
model changes do not use this service.

### Architecture

- 2 ioredis connections: `redisRead` (subscriber), `redisWrite` (publisher and locks).
- `emit(event, ...args)` publishes `JSON.stringify([event, ...args])` to a single `"events"`
  Redis channel; the read connection re-emits onto a local `EventEmitter`. With no Redis it
  routes straight to the local `EventEmitter`.
- `rediss://` URLs enable TLS (`rejectUnauthorized: false`).
- Constructor returns immediately; `pubsub.building` is a promise that resolves when the Redis
  connections are up.

```typescript
const off = pubsub.on("some:event", (a, b) => { /* ... */ });
pubsub.emit("some:event", a, b);
off(); // unsubscribe
```

### Distributed Locking

```typescript
const unlock = await pubsub.lock(`processing:${id}`); // timeout default 5000ms
try {
  // ... exclusive work
} finally {
  await unlock();
}
```

- `timeout` is both the longest wait and the longest hold. A wait that runs out throws
  `lock "<key>" timed out in queue`. The hold is not renewed.
- The lock is the Redis key itself; its waiters queue in the list `parcae:waiting:<key>`,
  first come, first served across every process.
- A release gives the lock to the next waiter in the same script and tells its process on
  `parcae:lock:<process>`. It passes over a waiter whose process no longer listens.
- Waiters also ask once a second, for a holder that died without a release.
- Without Redis the queue is in this process, and a hold does not run out.

### Try-lock (non-blocking)

```typescript
const won = await pubsub.tryLock(`cron:tick:${ts}`, 60_000); // SET NX EX
if (won) { /* only one contender per key+window runs */ }
```

`SET NX EX` semantics with Redis (auto-released on TTL); a per-key expiry `Map` in the
in-process fallback. Useful for cron dedup.

---

## ChangeBus

Source: `packages/backend/src/services/change-bus.ts`, `services/change-triggers.ts`

Each server process opens a dedicated `pg.Client`, executes `LISTEN parcae_change`, validates
notifications, and forwards them to its local `QuerySubscriptionManager`. PostgreSQL fans the
same committed notification to every listening instance; Redis is not involved.

`parcae_change_notify()` is installed as an `AFTER INSERT OR UPDATE OR DELETE FOR EACH ROW`
trigger on every framework-managed model table when `ENSURE_SCHEMA=true`. With schema
management disabled, server startup performs a read-only catalog verification and fails with
migration guidance when a trigger is missing. Models with `static managed = false` must install
an equivalent trigger in their own migration.

### Change shape

```typescript
type ChangeOp = "insert" | "update" | "delete";

interface Change {
  table: string;     // DB table name == pluralize(Model.type)
  op: ChangeOp;
  id: string;
}
```

No row values or column names travel on the channel. Subscribers query through the original scope
and sanitizer, which keeps payloads small and preserves authorization, and the trigger never
reads a row's JSON values.

### Transaction and reconnect semantics

PostgreSQL queues `NOTIFY` until commit, so rolled-back writes emit nothing. The adapter never
publishes model changes, and there are no request ids, echo suppression, or transaction buffers.

Notifications are non-durable. The bus reconnects with bounded exponential backoff; after a
successful reconnect it calls `subscriptions.refreshAll()` so every local cache converges after
the connection gap. Stopping the app cancels pending connects and reconnect timers.

### Wiring (in `app.ts`)

At boot, `app.ts` records the exact `pluralize(type) → type` mapping (reverse pluralization is
not safe for types such as `settings`). The listener passes complete change metadata to the
manager:

```typescript
changeBus.on((change) => {
  const modelType = modelTypeByTable.get(change.table);
  if (!modelType) return;
  subscriptions.onModelChange(modelType, change);
});
changeBus.onReconnect(() => subscriptions.refreshAll());
```

---

## QuerySubscriptionManager

Source: `packages/backend/src/services/subscriptions.ts`

The heart of realtime list updates. Caches each distinct query once and shares it across all
sockets that ask for it (subscribers are a ref-counted `Set<socketId>`).

### Subscription hash

A subscription is keyed by `hashFrom(query.exec().toSQL(), expand)`:

- SHA-256 of `JSON.stringify({ sql, bindings, expand })`, truncated to **16 hex chars**.
- `sql` + `bindings` come from the query chain's `toSQL()`.
- `expand` is a sorted key derived from `.expand(...)` projections (per-ref projection field
  lists are sorted so caller argument order doesn't matter). A `.find()` and a
  `.find().expand("file")` therefore hash differently and never share a cache entry.

Clients subscribe to the Socket.IO event `query:${hash}`.

### Subscribe

`subscribe({ socketId, query, expand?, steps? }, { force? })` → `{ hash, items }`.

1. Compute the hash. Enforce the per-socket cap **before** the cache lookup (see below).
2. Cache hit → add the socket to `subscribers`; if `steps` carry `.orderBy(false)` the
   channel's `emitOrder` is turned off for everyone (one opt-out poisons the channel).
   `force: true` runs an inline full re-eval so a drift-poll re-query converges in one round trip.
3. Cache miss → execute the query, sanitize rows, store them in a `Map<id, row>` (iteration
   order is the DB return order), index by model type, and (if any `.expand(...)`) index by
   each expanded target type.
4. Join the Socket.IO room `query:${hash}` (room-aware backend).
5. Return `{ hash, items: [...cached.result.values()] }`.

### Per-socket subscription cap

`DEFAULT_MAX_SUBSCRIPTIONS_PER_SOCKET = 500` distinct hashes per socket. Hitting it logs a
warning and silently returns an empty result for the new query (a runaway-render loop or an
attack — not a legitimate case). Sized for SPA navigation given the SDK's ~60s GC keep-warm.
Overridable via `ManagerOptions.maxSubscriptionsPerSocket` /
`PARCAE_MAX_SUBSCRIPTIONS_PER_SOCKET`.

### On model change → coalesced targeted refresh

One index leads from a changed row to its queries: by row id to those that show the row or
link to it, and by `field=value` to those whose first equality or `whereIn` a new row can
match. Other queries of the type are not touched. `onModelChange(modelType, change)` then
routes work as follows:

- A changed row that no query shows is read once for all of them; only a query whose own
  steps admit it goes on.
- A safe UPDATE fetches only `change.id` through the original scoped query, on the primary.
  If the row remains in the cache, only that row is sanitized, expanded, diffed, and emitted.
- Offsets, limited queries without stable ordering, opaque SQL ordering and an order by
  `updatedAt`, private or JSON fields always run a full re-eval.
- A targeted row whose order values differ from those of the last read runs a full re-eval, and
  so does one that enters or leaves where the manager cannot place it.
- Expanded-target changes rehydrate only cached parents whose raw ref id equals `change.id`.
- Any targeted-read failure logs a warning and falls back to a full re-eval.
- `refreshAll()` schedules full re-evaluation of every cache after LISTEN reconnect.

Refresh work is **coalesced server-side** per cached query (not debounced on the client):

- `DEFAULT_DEBOUNCE_MS = 25` — trailing debounce, reset on every incoming change.
- `DEFAULT_MAX_WAIT_MS = 100` — armed on the first change of a window, never reset, so a
  sustained write loop still flushes at most every `maxWaitMs`.
- While a refresh is in flight, follow-up changes set a `needsFollowup` flag rather than
  queueing parallel runs; one extra cycle runs afterward.
- Both windows at `0` fire synchronously (used by tests and by callers turning coalescing off).

Per-Model override:

```typescript
class Asset extends Model {
  static realtime = { debounceMs: 250, maxWaitMs: 1000 }; // coalesce hot tables harder
}
```

Either field may be set independently; defaults fill the rest.

A `Semaphore` (default `reevalConcurrency: 8`, env `PARCAE_REEVAL_CONCURRENCY`) bounds how
many targeted/full refresh operations hit the primary at once, so a write-storm on a hot table
can't launch N parallel SELECTs.

### Diff + wire envelope

Full re-evaluation executes the query on the primary, sanitizes rows into a new `Map<id, row>`,
and diffs against the cached result. Targeted refreshes produce the same operation shape:

```typescript
type DiffOp =
  | { op: "add"; id: string; data: Record<string, any> }
  | { op: "remove"; id: string }
  | { op: "update"; id: string; patch: Operation[] }; // RFC 6902 JSON Patch
```

- **add** — id present in the new result, absent before; carries the full row.
- **remove** — id present before, absent now.
- **update** — id in both, with a `fast-json-patch` `compare()` **RFC 6902 JSON Patch** of
  only the changed fields. `stripVolatilePatchOps` filters out **every** op whose path ends
  in `updatedAt` (not just when it's the sole op), so a pure timestamp touch reduces to an
  empty patch and doesn't emit.

The emitted envelope is:

```typescript
interface QueryEmitEnvelope {
  ops: DiffOp[];
  order?: string[]; // ordered id list, present only when membership or order changed
}
```

`order` is included whenever membership changed (any add/remove) **or** the order of
surviving ids differs from the previous order, letting ordered queries place freshly-added
rows in the right slot client-side. Queries that opted out via `.orderBy(false)`
(`emitOrder === false`) never get an `order` field. A frame with no ops and no order change
is suppressed entirely.

### Emit fan-out

With a room-aware backend, each refresh broadcasts once via `emitToRoom("query:${hash}", ...)`
(Socket.IO walks the room's socket set) — O(1) emits regardless of subscriber count. Without
rooms it falls back to one `emitToSocket(socketId, ...)` per subscriber. In `app.ts` these
map to `io.to(room).emit(...)` / `io.to(socketId).emit(...)`.

### Expand hydration

Subscriptions read the root and its expanded rows from the primary. Each refresh
uses a local `RefLoader` with `batchFindByType(type, ids, "subscription")`.
Server code uses its own request loader for full records.

### Teardown

`unsubscribe(socketId, hash)` / `unsubscribeAll(socketId)` remove the socket, leave the room,
and — when the last subscriber leaves — tear down coalescing timers and drop the cached query
from all indexes. `disconnect` calls `unsubscribeAll`.

---

## Client query pipeline

Source: `packages/backend/src/services/query-subscription.ts`

Two helpers consolidate the "client `__query` steps → subscribed/hydrated result" pipeline so
the HTTP LIST handler and the socket `resync` handler share one code path:

- **`prepareClientQuery({ ModelClass, scopeResult, rawSteps, modelByType, adapter })`** →
  `{ query, expandResolved, selection, steps, denied }`. Pure step manipulation: normalises raw
  steps (array or JSON string) and peels `.expand(...)` off the SQL replay.
- **`runQuerySubscription({ prep, socketId, user, adapter, force? })`** →
  `{ items, hash, totalCount }` from `adapter.subscriptions.subscribe(...)`, which counts and
  hydrates too.

Consolidating these fixed a reconnect bug where `resync` served un-expanded rows
(`.expand("file")` projections snapping to `null` on every reconnect).

### LIST response shape

The auto-CRUD LIST route (`adapters/routes.ts`) returns, for a socket-bound request:

```jsonc
{
  "result": {
    "total": 12,              // items.length on this page
    "totalCount": 137,        // filter-matched count, ignoring limit/offset
    "__queryHash": "a1b2c3d4e5f60718",
    "<pluralize(type)>": [ /* items */ ]   // e.g. "projectAssets": [...]
  },
  "success": true
}
```

The collection key is `pluralize(type)` (the same `pluralize()` used for routes and table
names) — **not** `type + "s"`. The non-socket fetch fallback returns the same shape minus
`__queryHash` (no subscription). A `__count: true` request short-circuits to
`{ result: { total }, success: true }`.

---

## Socket.IO RPC Bridge

Source: `packages/backend/src/app.ts` (`server.io.on("connection")`), `socket-fake-res.ts`

Socket calls are piped through Polka's HTTP handler using fake req/res objects, so socket and
REST traffic run through the *same* middleware, auth, auto-CRUD, and custom routes — one route
definition serves both transports.

```typescript
socket.on("call", async (requestId, method, path, data) => {
  const fakeReq = {
    method: method.toUpperCase(),
    url: path,
    headers: { ...socket.handshake.headers, "content-type": "application/json" },
    body: data,
    query: mergedQuery,        // URL query merged with `data` for GET
    _socketQuery: mergedQuery, // real query stashed; Polka clobbers req.query
    session: socketSession,    // per-socket session from the `hello` handshake
    _socketRpc: true,          // marker: skip auth-middleware token resolution
    _socketId: socket.id,      // LIST handler keys the subscription on this
    _parsedUrl: { pathname, query: qs || "", _raw: path },
  };
  const fakeRes = createSocketFakeRes(socket, requestId);
  server.polka.handler(fakeReq, fakeRes);
});
```

`createSocketFakeRes(socket, requestId)` returns a minimal Node `res`:

- `writeHead` / `end` are **idempotent** and honour `writableEnded`, so a step-up gate that
  calls `error(res, 403, …)` (setting `writableEnded`, which `onAuthenticatedRequest`
  middleware checks) can't be clobbered by a downstream handler.
- `end(body)` parses the JSON body and emits the answer on `requestId`. A socket that
  connected with `answers=json` gets the object itself, which the WebSocket compresses
  (`perMessageDeflate`); any other socket (a store build from before) gets it
  compressed with `compress-json` and gzipped with `pako`.

### Socket connection / handshake flow

1. Client connects via Socket.IO.
2. Client emits **`hello`** with `{ token }` (once per (re)connection; reconnects get a fresh
   `hello` automatically).
3. Server calls `authAdapter.resolveToken(token)` and binds the result to a per-socket
   `socketSession` (a closure variable, not `socket.session`). A missing/failed token leaves
   it `null` (anonymous).
4. Server acks `{ userId }` — the resolved user id, or `null` when anonymous.
5. The SDK's session machine transitions to `authenticated` / `anonymous`.

(There is no `authenticate` event and no `auth.ready` gate — that was old behavior.)

### Reconnect / resync

On reconnect, the SDK fires `_onResyncRequired(client)`, which batches **every** live
`useQuery` cache entry (`refs > 0`, has a chain) into **one** `resync` RPC:

```typescript
client.resync([{ key, modelType, steps, queryHash }, ...]);
```

The server's `resync` handler:

1. Installs a request-scoped context (`runWithRequestContext` with a fresh `RefLoader`) so
   expansion hydration works outside an HTTP request.
2. For each entry, re-runs `ModelClass.scope.read(...)`, then `prepareClientQuery` +
   `runQuerySubscription` against the **new** socket id — re-evaluating each query and
   re-binding its subscription on the reconnected socket.
3. Acks `{ success: true, results: [{ key, hash, items, totalCount }] }`.

The client reconciles each result back into its cache and, if the hash changed, disposes the
old `query:${oldHash}` listener and subscribes to the new one. This is what re-hydrates
`.expand(...)` projections after a reconnect.

Other socket events on the connection: `unsubscribe:query` (`{ hash }` →
`subscriptions.unsubscribe`), `disconnect` (`subscriptions.unsubscribeAll`), and any
`route.on(event)` custom Socket.IO handlers.

---

## Client-side: `useQuery()`

Source: `packages/sdk/src/react/useQuery.ts`

A module-level `Map` cache, keyed by `${modelType}:${userId ?? "anon"}:${JSON.stringify(steps)}`.
Entries are ref-counted and shared across components issuing the same query.

### Lifecycle

1. **Fetch** — `doFetch` calls `chain.find()`. The result array carries `__queryHash` and
   `__totalCount`. Items are reconciled into the entry (`SYM_SERVER_MERGE` updates existing
   model instances in place; membership changes flip the array identity).
2. **Subscribe** — once a `__queryHash` arrives (and differs from the entry's current hash),
   the entry subscribes to `query:${hash}`.
3. **Apply ops** — each incoming envelope is **applied synchronously** (no client-side
   debounce). `normalizeOpsPayload` accepts either a bare `ops` array or a `{ ops, order? }`
   envelope; `applyOps` coalesces add/update/remove and merges each `update`'s JSON Patch into
   its row through `SYM_SERVER_PATCH`, which copies only the paths it changes. Update-only
   frames keep the row instances and the array identity (so order-insensitive consumers skip
   the re-render). When `order` is present, `reorderByIds` re-sequences the array.
4. **Render** — `entry.version++` + `notify()` replace the entry's state signal, which
   `useQuery` reads with `useSyncExternalStore`. The hook returns
   `{ items, loading, error, total, refetch, addOptimistic, removeOptimistic, onOps }`.

### Optimistic updates

`addOptimistic(item)` / `removeOptimistic(item)` maintain a per-entry `optimistic` array
merged with server items by `id` and `tmp`. When a server `add` op carries a matching `tmp`,
the optimistic instance is reconciled into the real row (`drainOptimistic`).

### Drift poll

`options.poll` (default `60_000`ms, `0` to disable) periodically refetches with
`withForceRefresh()` (→ `__forceRefresh: true`), which makes the server re-execute the cached
query against the DB and emit any drift ops to **all** subscribers on that hash. Paused while
the tab is hidden or the transport is disconnected.

### Cache management

- Ref-counted; `GC_DELAY = 60_000`ms after the last subscriber unmounts before the entry is
  disposed and deleted (cheap back-navigation; keeps subscriptions warm).
- `_purgeCacheForUser(prevUserId)` drops every entry keyed for a previous user on a session
  transition (sign-out / user switch).
- Failed fetches retry up to `MAX_RETRIES = 3` times with `[1s, 3s, 10s]` backoff.
- `prefetch(client, chain)` warms an entry outside React.
