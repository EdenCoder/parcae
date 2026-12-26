/** A live-query manager over test queries, with its sockets known by name. */

import { QuerySubscriptionManager, type QueryListener } from "../services/subscriptions";
import type { Change } from "../services/change-bus";

type ManagerOptions = ConstructorParameters<typeof QuerySubscriptionManager>[2];
type SubscribeOptions = Parameters<QuerySubscriptionManager["subscribe"]>[0];
type NamedOptions = Omit<SubscribeOptions, "listener" | "steps"> & {
  socketId: string;
  steps?: SubscribeOptions["steps"];
};

/** Runs a query's own `find` and `count`; `overrides` replaces a read. */
function readsOf(overrides: Record<string, unknown>) {
  return {
    executeSubscriptionQuery: async (query: any) =>
      (await query.find()).map((model: any) => ({
        sanitize: model.sanitize,
        __data: model.__data ?? (model.id ? model : model.sanitize()),
      })),
    executeSubscriptionCount: (query: any) => query.count(),
    batchFindByType: async () => {
      throw new Error("not readable here");
    },
    ...overrides,
  } as any;
}

export function createTestManager(
  onFrame: (socketId: string, event: string, data: any) => void = () => {},
  options: ManagerOptions & { adapter?: any } = {},
) {
  const { adapter = {}, ...pace } = options;
  const rooms = new Map<string, Set<string>>();
  const listeners = new Map<string, QueryListener>();
  const manager = new QuerySubscriptionManager(
    typeof adapter.write === "function" ? adapter : readsOf(adapter),
    (channel, envelope) => {
      for (const socketId of rooms.get(channel) ?? []) onFrame(socketId, channel, envelope);
    },
    pace,
  );
  const listenerOf = (socketId: string): QueryListener => {
    let listener = listeners.get(socketId);
    if (!listener?.open) {
      listener = {
        open: true,
        hashes: new Set(),
        socket: {
          join: (room) => rooms.set(room, (rooms.get(room) ?? new Set()).add(socketId)),
          leave: (room) => rooms.get(room)?.delete(socketId),
        },
      };
      listeners.set(socketId, listener);
    }
    return listener;
  };
  return {
    async subscribe({ socketId, steps = [], ...rest }: NamedOptions) {
      const { rows, ...answer } = await manager.subscribe({
        ...rest,
        steps,
        listener: listenerOf(socketId),
      });
      return { ...answer, rows, items: rows() };
    },
    unsubscribe: (socketId: string, hash: string) => manager.unsubscribe(listenerOf(socketId), hash),
    close: (socketId: string) => manager.close(listenerOf(socketId)),
    /** Without a change, everything may have changed. */
    onModelChange: (type: string, change?: Change) =>
      change ? manager.onModelChange(type, change) : manager.refreshAll(),
    refreshAll: () => manager.refreshAll(),
    get stats() {
      return manager.stats;
    },
  };
}

export type TestManager = ReturnType<typeof createTestManager>;
