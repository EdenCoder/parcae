import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const dbs: any[] = [];
  const pubsubs: any[] = [];
  const queues: any[] = [];
  const buses: any[] = [];
  const servers: any[] = [];
  let listenError: Error | null = null;

  const knex = vi.fn(() => {
    const db = { on: vi.fn(), destroy: vi.fn(async () => {}) };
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
      close: vi.fn(async () => {}),
      forJob: vi.fn(),
      getConnection: vi.fn(() => null),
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
}));
vi.mock("../services/change-bus", () => ({ ChangeBus: mocks.ChangeBus }));
vi.mock("../server", () => ({
  createServer_: mocks.createServer_,
  listenServer: mocks.listenServer,
}));

import { Model } from "@parcae/model";
import { createApp, indexModelTypesByTable, mountAuthRoutes } from "../app";
import { normalizeModels } from "../discovery";
import { getPubSub, getQueue } from "../services/context";
import { QuerySubscriptionManager } from "../services/subscriptions";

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

  it("tells the app of each committed change and of a gap in them", async () => {
    vi.spyOn(Model, "use").mockImplementation(() => {});
    const heard: unknown[] = [];
    vi.spyOn(QuerySubscriptionManager.prototype, "onModelChange").mockImplementation((type) => void heard.push(["live", type]));
    vi.spyOn(QuerySubscriptionManager.prototype, "refreshAll").mockImplementation(() => void heard.push(["live", null]));
    class CatalogRecord extends Model {
      static type = "catalogRecord" as const;
    }
    const app = createApp({
      models: [CatalogRecord],
      onModelChange: (type) => void heard.push(["app", type]),
    });
    try {
      await app.start({ port: 4000 });
      const [bus] = mocks.buses;
      const change = bus.on.mock.calls[0][0];
      change({ table: "catalogRecords", op: "insert", id: "a" });
      change({ table: "unknown", op: "insert", id: "a" });
      bus.onReconnect.mock.calls[0][0]();
      // The live queries come first, so an app that throws does not stop them.
      expect(heard).toEqual([["live", "catalogRecord"], ["app", "catalogRecord"], ["live", null], ["app", null]]);
    } finally {
      await app.stop();
      vi.restoreAllMocks();
    }
  });

  it("mounts auth at the exact base path and its wildcard once each", () => {
    const handler = vi.fn();
    const app = { all: vi.fn() };
    mountAuthRoutes(app, { basePath: "/webhooks/auth", handler });

    const calls = app.all.mock.calls;
    expect(calls.map((call: any[]) => call[0])).toEqual([
      "/webhooks/auth",
      "/webhooks/auth/*",
    ]);
    expect(calls[0]![1]).toBe(calls[1]![1]);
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
