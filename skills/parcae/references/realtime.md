# Realtime Reference

`useQuery()` lists stay live. A client asks a query over its socket; a committed row change makes
the server read what changed, and every socket on that query gets the add, remove and patch
operations. The client only applies them.

- **`QuerySubscriptionManager`** (`services/subscriptions.ts`): the live queries, their refreshes
  and the frames they send. `services/query-dependency.ts` decides which changes reach a query.
- **`ChangeBus`** (`services/change-bus.ts`): one Postgres `LISTEN` connection a process.
- **Change triggers** (`services/change-triggers.ts`): the notification on every model table.
- **`serveSocket`** (`socket.ts`): one client connection, with its session.
- **`useQuery()`** (`packages/sdk/src/react/useQuery.ts`): the client's cache.

---

## PubSub and locks

Source: `packages/backend/src/services/pubsub.ts`

Events and locks for the app, shared by every process through Redis, or kept in this process when
there is no Redis URL. Realtime model changes do not use it.

`pubsub.building` resolves when Redis is connected. A `rediss://` URL uses TLS and does not check the
certificate.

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
const isFirst = await pubsub.tryLock(`digest:${day}`, 60_000); // free again after 60 s
```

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

The bus names the table, and only `pluralize(type)` leads from a type to its table, so the app keeps
the reverse map rather than guess it: `settings` is its own plural.

---

## Live queries

Source: `packages/backend/src/services/subscriptions.ts`

Everyone who asks the same thing shares one cached result. The same thing means the same SQL and
bindings, the same user, the same `.expand()` and `select`, and the same choice about order. Its
hash names the Socket.IO room and event, `query:<hash>`.

A socket may hold `PARCAE_MAX_SUBSCRIPTIONS_PER_SOCKET` live queries, 500 by default. The next one
answers 429: only a client that loops gets there.

### What a change costs

A changed row reaches the queries that show it or link to it, and those whose first equality or
`whereIn` it can match. No other query hears of it.

- A row that no query shows is read once for all of them, and goes on only to those whose own steps
  admit it.
- An update to a row that a query shows reads that one row, through the query's own scope.
- The whole query runs again when one row cannot tell the answer: an offset, a limit without a
  stable order, raw SQL order, an order by `updatedAt` or by a private or JSON field, or a row whose
  place in the order moved.
- A change to a linked row reads that row again for the parents that show it.
- A failed read is tried again each second until one lands, so a list is late and never wrong.

Changes wait 25 ms for more, and 100 ms at most. A hot model can wait longer:

```typescript
class Asset extends Model {
  static realtime = { debounceMs: 250, maxWaitMs: 1000 };
}
```

`PARCAE_REEVAL_CONCURRENCY` (8) refreshes read the database at once. They all read the primary,
since a replica may not have the change yet.

### Frames

```typescript
interface QueryEmitEnvelope {
  ops: Array<
    | { op: "add"; id: string; data: Record<string, any> }
    | { op: "remove"; id: string }
    | { op: "update"; id: string; patch: Operation[] } // RFC 6902
  >;
  order?: string[]; // every id in order, when rows came, left or moved
}
```

A patch that only moves `updatedAt` is not sent. A query with `.orderBy(false)` never sends `order`.

---

## The socket

Source: `packages/backend/src/socket.ts`

| Event               | Payload → answer                                                                  |
| ------------------- | --------------------------------------------------------------------------------- |
| `hello`             | `{ token }` → `{ userId }`, null when nobody is signed in                          |
| `call`              | `(requestId, method, path, data, idempotencyKey?)` → the route's answer, on `requestId` |
| `resync`            | `{ queries: [{ key, modelType, steps, subscribe?, have? }] }` → `{ success, results }` |
| `unsubscribe:query` | the hash                                                                          |

Each other event goes to its `route.on(event)` handlers.

A `call` runs through the HTTP router, so one route serves both. Its request carries the socket's
session, and the auth middleware leaves that alone.

Every `hello` starts a new session and ends the last one: its live queries stop, its rooms empty,
and an answer computed for it is dropped. When the auth provider fails, nobody knows who this is,
which is not the same as signed out, so the socket disconnects and the client tries again.

### Resync

After a reconnect the client sends all its live queries in one `resync`. `have` maps each row it
holds to its version, `rowVersion(row, refs)`: the row's `updatedAt` and that of each linked row.
The answer then carries every id in order (`ids`) and only the rows that differ (`items`). An entry
the server refuses comes back with an `error`. A write that does not move `updatedAt`, such as raw
SQL, stays unseen by a resync.

A socket that connected with `answers=json` gets objects. Any other gets them packed with
`compress-json` and `pako`, which the phone builds already in the stores expect.

### List answers

```jsonc
{
  "result": {
    "total": 12,        // the rows in this answer
    "totalCount": 137,  // the matching rows, whatever the limit
    "__queryHash": "a1b2c3d4e5f60718", // over a socket only
    "<pluralize(type)>": []
  },
  "success": true
}
```

`__count: true` answers `{ "result": { "total" }, "success": true }`.

---

## The client's cache

Source: `packages/sdk/src/react/useQuery.ts`

One entry for each user, model and list of steps, shared by every component that asks it.

- A frame is applied as it arrives. A row keeps its object and a list keeps its array until its
  members or their order change, so `===` tells React what to draw again.
- `addOptimistic(item)` shows a row until the server's row with the same `id` or `tmp` arrives.
- `poll` (ms, default 0 for never) asks the server to read the query again, which repairs the list
  for everyone on it. It waits while the tab is hidden or the socket is down.
- An entry stays for 60 s after its last reader leaves, still live, so going back is instant. After
  a reconnect an entry without a reader keeps its rows and reads again when it is next shown.
- A failed read is tried again after 1, 3 and 10 s.
- When the person changes, the entries of the last one go.
- `prefetch(client, chain)` fills an entry before a component asks.
