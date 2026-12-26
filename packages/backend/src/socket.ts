/**
 * One client connection: `hello` signs it in, `call` runs an HTTP route over it, `resync` restores
 * its live queries after a reconnect, and `route.on()` handlers hear its other events. What is
 * computed for one session never reaches the next.
 */

import type { Socket } from "socket.io";
import { NOT_RUN, rowVersion, SESSION_BOUNDARY_ERRORS, type ScopeContext } from "@parcae/model";
import type { BackendAdapter } from "./adapters/model";
import type { AuthAdapter, AuthSession } from "./auth";
import { ClientError, json, respondWithError } from "./helpers";
import { log } from "./logger";
import { getSocketHandlers, runSocketChain } from "./routing/route";
import type { ServerContext } from "./server";
import { runWithRequestContext } from "./services/context";
import { prepareClientQuery, runQueryStatic } from "./services/query-subscription";
import { RefLoader } from "./services/ref-loader";
import type { QueryListener, QuerySubscriptionManager } from "./services/subscriptions";
import { createSocketFakeRes } from "./socket-fake-res";
import {
  SocketSessionRoomManager,
  createSessionFencedEmitter,
  createSessionFencedSocket,
} from "./socket-session-facade";

// ─── Resync ──────────────────────────────────────────────────────────────────

interface ResyncEntry {
  key: string;
  modelType: string;
  steps: unknown[];
  subscribe?: boolean;
  /** The rows the client holds, by id, at their `rowVersion`. */
  have?: Record<string, string>;
}

interface ResyncResult {
  key: string;
  hash: string | null;
  items: any[];
  totalCount: number;
  /** Every id in the result, in order, when the entry said what it holds; `items` are then the rest. */
  ids?: string[];
  /** Why the entry has no answer. */
  error?: string;
}

interface ResyncOptions {
  maxEntries?: number;
  concurrency?: number;
}

async function resyncEntry(
  listener: QueryListener,
  user: AuthSession["user"] | null,
  { key, modelType, steps, subscribe, have }: ResyncEntry,
  adapter: BackendAdapter,
): Promise<() => ResyncResult> {
  const failed = (error: string) => () => ({ key, hash: null, items: [], totalCount: 0, error });
  try {
    const ModelClass = adapter.modelsByType.get(modelType);
    const ctx: ScopeContext = { user, params: {}, data: {} };
    const scopeResult = ModelClass?.scope?.read?.(ctx);
    if (!ModelClass || !scopeResult) return failed("Forbidden");

    const prep = prepareClientQuery({ ModelClass, scopeResult, rawSteps: steps, adapter, ctx });
    const refs = [...new Set(prep.expand.map((entry) => entry.refField))].sort();
    const answer = (hash: string | null, rows: any[], totalCount: number): ResyncResult => {
      if (!have) return { key, hash, items: rows, totalCount };
      const items = rows.filter((row) => have[row.id] !== rowVersion(row, refs));
      return { key, hash, items, totalCount, ids: rows.map((row) => row.id) };
    };

    const { subscriptions } = adapter;
    if (subscribe === false || !subscriptions) {
      const { items, totalCount } = await runQueryStatic(prep, user, adapter);
      return () => answer(null, items, totalCount);
    }
    const { hash, rows, totalCount } = await subscriptions.subscribe({ ...prep, listener, user });
    return () => answer(hash, rows(), totalCount);
  } catch (err) {
    if (err instanceof ClientError) return failed(err.message);
    throw err;
  }
}

/**
 * Subscribes every entry, then resolves with the answer. A subscribed entry's rows are read from its
 * cached query when the answer is called, so call it as the ack goes out: each frame sent before is
 * in it, and each later one reaches the socket after it.
 */
export async function resyncQueries(
  listener: QueryListener,
  session: AuthSession | null,
  entries: ResyncEntry[],
  adapter: BackendAdapter,
  { maxEntries = 100, concurrency = 8 }: ResyncOptions = {},
): Promise<() => ResyncResult[]> {
  if (entries.length > maxEntries) {
    throw new ClientError(`Resync query limit exceeded (${entries.length}/${maxEntries})`);
  }
  const user = session?.user ?? null;
  const answers: Array<() => ResyncResult> = [];
  const waiting = entries.entries();
  const drain = async () => {
    for (const [index, entry] of waiting) {
      const refLoader = new RefLoader((type, ids) => adapter.batchFindByType(type, ids));
      answers[index] = await runWithRequestContext({ user, refLoader }, () =>
        resyncEntry(listener, user, entry, adapter),
      );
    }
  };
  await Promise.all(Array.from({ length: concurrency }, drain));
  return () => answers.map((answer) => answer());
}

// ─── Connection ──────────────────────────────────────────────────────────────

type Reply = ((answer: Record<string, unknown>) => void) | undefined;

export interface SocketServices {
  server: Pick<ServerContext, "polka" | "io">;
  adapter: BackendAdapter;
  subscriptions: QuerySubscriptionManager;
  auth: AuthAdapter | null;
  resync?: ResyncOptions;
}

/** One stretch of a socket as one person, or as nobody. The next `hello` ends it and starts another. */
class SocketSession implements QueryListener {
  open = true;
  readonly hashes = new Set<string>();
  readonly isOpen = () => this.open;
  constructor(
    readonly socket: Socket,
    readonly auth: AuthSession | null,
  ) {}
}

export function serveSocket(
  socket: Socket,
  { server, adapter, subscriptions, auth, resync }: SocketServices,
): void {
  const rooms = new SocketSessionRoomManager(socket as any);
  /** Null until a `hello` is answered, and while the next one is. */
  let session: SocketSession | null = null;
  let hellos = 0;

  const endSession = () => {
    hellos++;
    if (session) subscriptions.close(session);
    session = null;
  };

  /** A frame is whatever the client sent. One that a handler cannot read must not end the process. */
  const on = (event: string, handler: (...args: any[]) => unknown) =>
    socket.on(event, async (...args: any[]) => {
      try {
        await handler(...args);
      } catch (err) {
        log.error(`[socket] ${event} failed:`, err);
      }
    });

  on("hello", async (payload: { token?: string | null } | null, reply: Reply) => {
    endSession();
    const hello = hellos;
    try {
      await rooms.clearForBoundary();
      const found = auth && payload?.token ? await auth.resolveToken(payload.token) : null;
      // An older hello that ends late must not undo a newer one.
      if (hello === hellos) session = new SocketSession(socket, found);
    } catch (err) {
      // Nobody knows who this is, which is not the same as signed out. The client connects again.
      endSession();
      socket.disconnect(true);
      throw err;
    }
    reply?.({ userId: session?.auth?.user.id ?? null });
  });

  on(
    "call",
    (requestId: string, method: string, path: string, data: any, idempotencyKey?: string) => {
      const asked = session;
      if (!asked) {
        return json(createSocketFakeRes(socket, requestId), 409, {
          result: null,
          success: false,
          error: "Socket session is not reconciled",
          code: NOT_RUN,
        });
      }
      const res = createSocketFakeRes(socket, requestId, asked.isOpen);
      try {
        const verb = method.toUpperCase();
        const req = {
          method: verb,
          url: path,
          headers: {
            ...socket.handshake.headers,
            "content-type": "application/json",
            ...(typeof idempotencyKey === "string" && { "idempotency-key": idempotencyKey }),
          },
          body: data,
          session: asked.auth,
          _socketRpc: true,
          _listener: asked,
          _socketQuery: verb === "GET" ? data : undefined,
        };
        server.polka.handler(req as any, res);
      } catch (err) {
        log.error(`[socket] ${method} ${path} failed:`, err);
        respondWithError(res, err);
      }
    },
  );

  on("resync", async (payload: { queries?: ResyncEntry[] } | null, reply: Reply) => {
    const asked = session;
    if (!asked) return reply?.({ success: false, error: SESSION_BOUNDARY_ERRORS.notReconciled });
    const entries = Array.isArray(payload?.queries) ? payload.queries : [];
    let answer: () => Record<string, unknown>;
    try {
      const results = await resyncQueries(asked, asked.auth, entries, adapter, resync);
      answer = () => ({ success: true, results: results() });
    } catch (err) {
      log.error("[socket] resync failed:", err);
      const error = err instanceof ClientError ? err.message : "Resync failed";
      answer = () => ({ success: false, error });
    }
    reply?.(asked.open ? answer() : { success: false, error: SESSION_BOUNDARY_ERRORS.changed });
  });

  for (const { event, middlewares, handler } of getSocketHandlers()) {
    on(event, async (data: any) => {
      const asked = session;
      if (!asked) {
        socket.emit("error", { event, message: SESSION_BOUNDARY_ERRORS.notReconciled });
        return;
      }
      const fenced = createSessionFencedSocket(socket as any, asked.isOpen, rooms);
      try {
        await runSocketChain(middlewares, handler, {
          socket: fenced,
          io: createSessionFencedEmitter(server.io as any, asked.isOpen, rooms),
          data,
          session: asked.auth,
          socketId: socket.id,
          emit: (name, ...args) => void fenced.emit(name, ...args),
        });
      } catch (err) {
        const known = err instanceof ClientError;
        if (!known) log.error(`[socket] ${event} failed:`, err);
        fenced.emit("error", {
          event,
          status: known ? err.status : 500,
          message: known ? err.message : "An error occurred",
        });
      }
    });
  }

  on("unsubscribe:query", (hash: string) => session && subscriptions.unsubscribe(session, hash));

  on("disconnect", () => {
    endSession();
    return rooms.clearForBoundary();
  });
}
