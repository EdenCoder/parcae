import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const dbs: any[] = [];
  const pubsubs: any[] = [];
  const queues: any[] = [];
  const buses: any[] = [];
  const servers: any[] = [];
  let listenError: Error | null = null;

  const knex = vi.fn(() => {
    const db = { destroy: vi.fn(async () => {}) };
    dbs.push(db);
    return db;
  });

  const PubSub = vi.fn().mockImplementation(function () {
    const pubsub = {
      building: Promise.resolve(),
      close: vi.fn(async () => {}),
      on: vi.fn(() => () => {}),
      emit: vi.fn(),
      tryLock: vi.fn(async () => true),
    };
    pubsubs.push(pubsub);
    return pubsub;
  });

  const QueueService = vi.fn().mockImplementation(function () {
    const queue = {
      building: Promise.resolve(),
      close: vi.fn(async () => {}),
      get: vi.fn(() => null),
      queueNameFor: vi.fn((name: string) => `parcae-${name}`),
      createWorker: vi.fn(),
    };
    queues.push(queue);
    return queue;
  });

  const ChangeBus = vi.fn().mockImplementation(function () {
    const bus = {
      on: vi.fn(() => vi.fn()),
      onReconnect: vi.fn(() => vi.fn()),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    buses.push(bus);
    return bus;
  });

  const createServer_ = vi.fn(() => {
    const polka: any = {};
    for (const method of ["use", "all", "get", "post", "put", "patch", "delete"]) {
      polka[method] = vi.fn(() => polka);
    }
    polka.handler = vi.fn();
    const io = {
      close: vi.fn((callback?: () => void) => callback?.()),
      on: vi.fn(),
      to: vi.fn(() => ({ emit: vi.fn() })),
      sockets: { sockets: new Map() },
    };
    const httpServer = {
      close: vi.fn((callback?: (err?: Error) => void) => callback?.()),
    };
    const server = { polka, io, httpServer };
    servers.push(server);
    return server;
  });

  const listenServer = vi.fn(async () => {
    if (listenError) throw listenError;
  });

  class BackendAdapter {
    engine = "postgres";
    modelsByType = new Map<string, any>();
    subscriptions: any = null;
    registerModels(models: any[]) {
      for (const model of models) this.modelsByType.set(model.type, model);
    }
    async detectEngine() {}
    async ensureAllTables() {}
    async ensureChangeTriggers() {}
    async verifyChangeTriggers() {}
    async batchFindByType() {
      return new Map();
    }
  }

  return {
    dbs,
    pubsubs,
    queues,
    buses,
    servers,
    knex,
    PubSub,
    QueueService,
    ChangeBus,
    BackendAdapter,
    createServer_,
    listenServer,
    setListenError(error: Error | null) {
      listenError = error;
    },
    reset() {
      dbs.length = 0;
      pubsubs.length = 0;
      queues.length = 0;
      buses.length = 0;
      servers.length = 0;
      listenError = null;
      knex.mockClear();
      PubSub.mockClear();
      QueueService.mockClear();
      ChangeBus.mockClear();
      createServer_.mockClear();
      listenServer.mockClear();
    },
  };
});

vi.mock("knex", () => ({ default: mocks.knex }));
vi.mock("../schema/generate", () => ({
  generateSchemas: vi.fn(async () => ({ schemas: new Map(), cached: true })),
}));
vi.mock("../adapters/model", () => ({ BackendAdapter: mocks.BackendAdapter }));
vi.mock("../adapters/routes", () => ({ registerModelRoutes: vi.fn(() => 0) }));
vi.mock("../services/pubsub", () => ({ PubSub: mocks.PubSub }));
// Spread the real module so app.ts's other imports from it (the orphan
// scan's warning formatter) resolve while QueueService stays a double.
vi.mock("../services/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/queue")>()),
  QueueService: mocks.QueueService,
  addJobIfNotExists: vi.fn(),
}));
vi.mock("../services/change-bus", () => ({ ChangeBus: mocks.ChangeBus }));
vi.mock("../server", () => ({
  createServer_: mocks.createServer_,
  listenServer: mocks.listenServer,
}));

import {
  createApp,
  createSocketSessionController,
  indexModelTypesByTable,
  mountAuthRoutes,
  normalizeModels,
  resyncQueries,
} from "../app";
import type { AuthSession } from "../auth";
import { Model } from "@parcae/model";
import { QuerySubscriptionManager } from "../services/subscriptions";
import { log } from "../logger";
import { getPubSub, getQueue } from "../services/context";
import { rowVersion } from "@parcae/model";

const claim = Symbol.for("@parcae/backend/app-start-claimed");

describe("application lifecycle", () => {
  beforeEach(() => {
    mocks.reset();
    delete (globalThis as any)[claim];
    vi.stubEnv("DATABASE_URL", "postgres://unused/test");
    vi.stubEnv("ENSURE_SCHEMA", "false");
  });

  afterEach(() => {
    delete (globalThis as any)[claim];
    delete (globalThis as any).__parcae_adapter;
    vi.unstubAllEnvs();
  });

  it("cleans every acquired resource when listen startup fails", async () => {
    const bindError = Object.assign(new Error("address in use"), {
      code: "EADDRINUSE",
    });
    mocks.setListenError(bindError);
    const app = createApp({ models: [] });
    const start = app.start({ port: 4000 });
    const stop = app.stop();

    await expect(start).rejects.toBe(bindError);
    await expect(stop).resolves.toBeUndefined();
    expect(mocks.servers[0]!.io.close).toHaveBeenCalledTimes(1);
    expect(mocks.servers[0]!.httpServer.close).toHaveBeenCalledTimes(1);
    expect(mocks.buses[0]!.start).toHaveBeenCalledTimes(1);
    expect(mocks.buses[0]!.stop).toHaveBeenCalledTimes(1);
    expect(mocks.queues[0]!.close).toHaveBeenCalledTimes(1);
    expect(mocks.pubsubs[0]!.close).toHaveBeenCalledTimes(1);
    expect(mocks.dbs[0]!.destroy).toHaveBeenCalledTimes(1);
    expect(getQueue()).toBeNull();
    expect(getPubSub()).toBeNull();
    await expect(app.start()).rejects.toThrow('lifecycle state is "failed"');
    await expect(createApp({ models: [] }).start()).rejects.toThrow(
      "app startup is one-shot",
    );
  });

  it("decodes socket URL queries like HTTP while preserving structured GET data", async () => {
    const useAdapter = vi.spyOn(Model, "use").mockImplementation(() => {});
    const app = createApp({ models: [] });
    try {
      await app.start({ port: 4000 });
      const server = mocks.servers[0]!;
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const socket = {
        id: "socket-query",
        handshake: { headers: {} },
        rooms: new Set(["socket-query"]),
        on: (event: string, handler: (...args: unknown[]) => unknown) =>
          handlers.set(event, handler),
        emit: vi.fn(),
      };
      server.io.on.mock.calls.find(
        ([event]: [string]) => event === "connection",
      )![1](socket);
      await handlers.get("hello")!({ token: null });
      const structured = {
        __query: [{ method: "where", args: [{ active: true }] }],
      };
      const path =
        "/v1/performers/search?q=golden+hair&literal=golden%2Bhair&value=a=b?c&encoded=a%3Db&tag=one&tag=two";
      await handlers.get("call")!("request", "GET", path, structured);

      expect(server.polka.handler).toHaveBeenCalledWith(
        expect.objectContaining({
          url: path,
          query: {
            q: "golden hair",
            literal: "golden+hair",
            value: "a=b?c",
            encoded: "a=b",
            tag: ["one", "two"],
            ...structured,
          },
          _parsedUrl: {
            pathname: "/v1/performers/search",
            query: path.slice(path.indexOf("?") + 1),
            _raw: path,
          },
        }),
        expect.anything(),
      );
    } finally {
      await app.stop();
      useAdapter.mockRestore();
    }
  });

  it("notifies committed model changes and reconnects without letting application errors interrupt subscriptions", async () => {
    class CatalogRecord extends Model {
      static type = "catalogRecord";
    }
    const useAdapter = vi.spyOn(Model, "use").mockImplementation(() => {});
    const dispatch = vi.spyOn(QuerySubscriptionManager.prototype, "onModelChange");
    const reconnect = vi.spyOn(QuerySubscriptionManager.prototype, "refreshAll");
    const warnings = vi.spyOn(log, "warn").mockImplementation(() => {});
    const onModelChange = vi.fn((modelType: string | null) => {
      if (modelType === null) expect(reconnect).toHaveBeenCalledOnce();
      else expect(dispatch).toHaveBeenCalled();
      throw new Error("application listener failed");
    });
    const app = createApp({ models: [CatalogRecord], onModelChange });
    try {
      await app.start({ port: 4000 });
      const bus = mocks.buses[0]!;
      const changed = bus.on.mock.calls[0]![0] as (change: {
        table: string; op: string; id: string; changedFields: string[];
      }) => void;
      const change = { table: "catalogRecords", op: "insert", id: "record", changedFields: [] };
      expect(() => changed(change)).not.toThrow();
      expect(() => changed({ ...change, op: "delete" })).not.toThrow();
      changed({ ...change, table: "unregistered" });
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(dispatch).toHaveBeenCalledWith("catalogRecord", change);
      expect(() => bus.onReconnect.mock.calls[0]![0]()).not.toThrow();
      expect(onModelChange.mock.calls).toEqual([["catalogRecord"], ["catalogRecord"], [null]]);
      expect(warnings).toHaveBeenCalledTimes(3);
    } finally {
      await app.stop();
      useAdapter.mockRestore();
      dispatch.mockRestore();
      reconnect.mockRestore();
      warnings.mockRestore();
    }
  });

  it("mounts auth at the exact base path and its wildcard once each", () => {
    const handler = vi.fn();
    const app = { all: vi.fn() };
    mountAuthRoutes(app, { basePath: "/webhooks/clerk", handler });

    const calls = app.all.mock.calls;
    expect(calls.map((call: any[]) => call[0])).toEqual([
      "/webhooks/clerk",
      "/webhooks/clerk/*",
    ]);
    expect(calls[0]![1]).toBe(calls[1]![1]);
  });
});

describe("socket hello session ordering", () => {
  it("keeps the newest resolved token when an older hello finishes last", async () => {
    let release!: (session: any) => void;
    const slow = new Promise<any>((resolve) => {
      release = resolve;
    });
    const auth = {
      resolveToken: vi.fn((token: string) =>
        token === "slow"
          ? slow
          : Promise.resolve({ user: { id: "u2", role: "admin" } }),
      ),
    };
    const subscriptions = { unsubscribeAll: vi.fn() };
    const controller = createSocketSessionController(
      "socket",
      auth as any,
      subscriptions,
    );
    const staleCallback = vi.fn();

    const stale = controller.hello({ token: "slow" }, staleCallback);
    await controller.hello({ token: "new" });
    release({ user: { id: "u1", role: "member" } });
    await stale;

    expect(controller.session).toEqual({
      user: { id: "u2", role: "admin" },
    });
    expect(staleCallback).toHaveBeenCalledWith({ userId: "u2" });
    // Every hello is an auth boundary: subscriptions drop before each
    // token resolution, so both hellos unsubscribe.
    expect(subscriptions.unsubscribeAll).toHaveBeenCalledTimes(2);
  });

  it("does not let a stale token overwrite a newer signout", async () => {
    let release!: (session: any) => void;
    const auth = {
      resolveToken: vi.fn(
        () =>
          new Promise<any>((resolve) => {
            release = resolve;
          }),
      ),
    };
    const controller = createSocketSessionController("socket", auth as any, {
      unsubscribeAll: vi.fn(),
    });

    const stale = controller.hello({ token: "slow" });
    await controller.hello({ token: null });
    release({ user: { id: "u1" } });
    await stale;

    expect(controller.session).toBeNull();
  });

  it("unsubscribes old claims before accepting changed claims", async () => {
    const sessions = new Map([
      ["member", { user: { id: "u1", role: "member" } }],
      ["admin", { user: { id: "u1", role: "admin" } }],
    ]);
    const auth = {
      resolveToken: vi.fn(async (token: string) => sessions.get(token) ?? null),
    };
    let controller: ReturnType<typeof createSocketSessionController>;
    const observed: Array<AuthSession | null> = [];
    controller = createSocketSessionController("socket", auth as any, {
      unsubscribeAll: () => observed.push(controller.session),
    });

    await controller.hello({ token: "member" });
    await controller.hello({ token: "member" });
    await controller.hello({ token: "admin" });

    // Every hello drops subscriptions at the boundary, after the prior
    // session is already cleared: no RPC or subscription can be served
    // as the old claims while the new token resolves.
    expect(observed).toEqual([null, null, null]);
    expect(controller.session).toEqual({ user: { id: "u1", role: "admin" } });
  });
});

describe("model discovery normalization", () => {
  it("dedupes re-exported constructors and rejects distinct type collisions", () => {
    class Project {
      static type = "project";
    }
    class OtherProject {
      static type = "project";
    }

    expect(normalizeModels([Project as any, Project as any])).toEqual([Project]);
    expect(() =>
      normalizeModels([Project as any, OtherProject as any]),
    ).toThrow('same type "project"');
  });

  it("maps plural table names back to the exact declared model type", () => {
    const index = indexModelTypesByTable([
      { type: "settings" } as any,
      { type: "category" } as any,
    ]);

    expect(index.get("settings")).toBe("settings");
    expect(index.get("categories")).toBe("category");
  });
});

describe("resyncQueries limits", () => {
  it("rejects oversized resync batches before doing query work", async () => {
    await expect(
      resyncQueries(
        "socket",
        null,
        [
          { key: "a", modelType: "thing", steps: [] },
          { key: "b", modelType: "thing", steps: [] },
        ],
        {} as any,
        { maxEntries: 1 },
      ),
    ).rejects.toThrow("Resync query limit exceeded (2/1)");
  });

  it("processes resync queries with bounded concurrency", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inFlight = 0;
    let peak = 0;
    const makeQuery = () => {
      const query: any = {
        find: async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await gate;
          inFlight--;
          return [];
        },
        count: async () => 0,
      };
      return query;
    };
    const Thing = {
      type: "thing",
      scope: { read: () => ({ allowed: true }) },
    };
    const adapter = {
      modelsByType: new Map([["thing", Thing]]),
      queryFromClient: vi.fn(() => makeQuery()),
      batchFindByType: vi.fn(async () => new Map()),
      subscriptions: null,
    };
    const entries = Array.from({ length: 6 }, (_, index) => ({
      key: String(index),
      modelType: "thing",
      steps: [],
      subscribe: false,
    }));

    const resync = resyncQueries("socket", null, entries, adapter as any, {
      concurrency: 2,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(peak).toBe(2);
    release();
    expect((await resync)()).toHaveLength(6);
    expect(peak).toBe(2);
  });

  it("returns explicit empty results for missing and denied models", async () => {
    const Denied = {
      type: "denied",
      scope: { read: () => null },
    };
    const NoRead = { type: "noRead", scope: {} };
    const adapter = {
      modelsByType: new Map([
        ["denied", Denied],
        ["noRead", NoRead],
      ]),
      batchFindByType: vi.fn(async () => new Map()),
      subscriptions: null,
    };

    const answer = await resyncQueries(
      "socket",
      null,
      [
        { key: "missing-key", modelType: "missing", steps: [] },
        { key: "no-read-key", modelType: "noRead", steps: [] },
        { key: "denied-key", modelType: "denied", steps: [] },
      ],
      adapter as any,
    );
    expect(answer()).toEqual([
      { key: "missing-key", hash: null, items: [], totalCount: 0 },
      { key: "no-read-key", hash: null, items: [], totalCount: 0 },
      { key: "denied-key", hash: null, items: [], totalCount: 0 },
    ]);
  });

  it("answers an entry that says what it holds with the order and the rows that moved", async () => {
    const rows = [
      { id: "a", updatedAt: "2026-10-26T00:00:00.000Z" },
      { id: "b", updatedAt: "2026-10-26T00:00:01.000Z" },
    ];
    const Thing = { type: "thing", scope: { read: () => ({ allowed: true }) } };
    const adapter = {
      modelsByType: new Map([["thing", Thing]]),
      queryFromClient: vi.fn(() => ({ find: async () => rows, count: async () => 2 })),
      batchFindByType: vi.fn(async () => new Map()),
      subscriptions: null,
    };

    const answer = await resyncQueries(
      "socket",
      null,
      [
        {
          key: "k",
          modelType: "thing",
          steps: [],
          subscribe: false,
          have: { a: rowVersion(rows[0]!, []), b: "older" },
        },
      ],
      adapter as any,
    );
    const [result] = answer();

    expect(result!.ids).toEqual(["a", "b"]);
    expect(result!.items.map((row) => row.id)).toEqual(["b"]);
  });
});
