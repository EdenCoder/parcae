import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_RUN, rowVersion } from "@parcae/model";

import type { AuthSession } from "../auth";
import { ok } from "../helpers";
import { clearSocketHandlers, route } from "../routing/route";
import { createServer_ } from "../server";
import { QuerySubscriptionManager, type QueryListener } from "../services/subscriptions";
import { resyncQueries, serveSocket } from "../socket";

const Thing = { type: "thing", scope: { read: () => ({ allowed: true }) } };
const thing = (id: string, updatedAt = "2026-10-26T00:00:00.000Z") => {
  const data = { id, updatedAt };
  return { __data: data, sanitize: () => ({ ...data }) };
};

/** An adapter whose `thing` queries wait for `gate`, one for each `where` value. */
function fakeAdapter({ gate = Promise.resolve() as Promise<unknown>, rows = [thing("a")] } = {}) {
  const read = vi.fn(async (_query?: unknown) => {
    await gate;
    return rows;
  });
  const adapter: any = {
    modelsByType: new Map([["thing", Thing]]),
    queryFromClient: (_model: unknown, _scope: unknown, steps: unknown[]) => ({
      __modelType: "thing",
      __modelClass: Thing,
      exec: () => ({ _single: {}, toSQL: () => ({ sql: JSON.stringify(steps), bindings: [] }) }),
      find: read,
      count: async () => rows.length,
    }),
    executeSubscriptionQuery: read,
    batchFindByType: vi.fn(async () => new Map()),
    subscriptions: null,
  };
  const frames = vi.fn();
  adapter.subscriptions = new QuerySubscriptionManager(adapter, frames);
  return { adapter, frames, read, subscriptions: adapter.subscriptions as QuerySubscriptionManager };
}

const entry = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  modelType: "thing",
  steps: [{ method: "where", args: ["name", key] }],
  ...extra,
});

/** A client on a real router: `ask` sends an event and resolves with its answer. */
function connect(resolveToken: (token: string) => Promise<AuthSession | null>, adapter = fakeAdapter()) {
  const { polka, io } = createServer_({ config: { TRUSTED_ORIGINS: undefined } as any });
  const sent: Array<[string, any]> = [];
  const socket: any = Object.assign(new EventEmitter(), {
    id: "socket",
    handshake: { headers: {}, query: { answers: "json" } },
    rooms: new Set(["socket"]),
    join: (room: string) => socket.rooms.add(room),
    leave: (room: string) => socket.rooms.delete(room),
    disconnect: vi.fn(),
  });
  const receive = socket.emit.bind(socket);
  socket.emit = (event: string, payload: any) => sent.push([event, payload]);
  serveSocket(socket, { server: { polka, io }, auth: { resolveToken } as any, ...adapter });
  return {
    ...adapter,
    socket,
    polka,
    sent,
    receive,
    ask: (event: string, payload: unknown) => new Promise<any>((reply) => receive(event, payload, reply)),
    call: async (method: string, path: string, data: unknown = {}) => {
      const id = `call-${sent.length}`;
      receive("call", id, method, path, data);
      await vi.waitFor(() => expect(sent.some(([event]) => event === id)).toBe(true));
      return sent.find(([event]) => event === id)![1];
    },
  };
}

const signedIn = async (token: string): Promise<AuthSession> => ({ user: { id: token } });
const later = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
};

describe("a socket's session", () => {
  let rejections: unknown[];
  const onRejection = (reason: unknown) => rejections.push(reason);
  beforeEach(() => {
    rejections = [];
    process.on("unhandledRejection", onRejection);
  });
  afterEach(() => {
    process.off("unhandledRejection", onRejection);
    clearSocketHandlers();
  });

  it("belongs to the newest hello, however late an older one ends", async () => {
    const slow = later<AuthSession | null>();
    const client = connect((token) => (token === "slow" ? slow.promise : signedIn(token)));
    client.polka.get("/me", (req: any, res: any) => ok(res, req.session?.user.id ?? null));

    const older = client.ask("hello", { token: "slow" });
    expect(await client.ask("hello", { token: "u2" })).toEqual({ userId: "u2" });
    slow.resolve({ user: { id: "u1" } });
    expect(await older).toEqual({ userId: "u2" });
    expect((await client.call("GET", "/me")).result).toBe("u2");

    expect(await client.ask("hello", { token: null })).toEqual({ userId: null });
    expect((await client.call("GET", "/me")).result).toBeNull();
  });

  it("reads the query of a call as HTTP does, beside the data of a GET", async () => {
    const client = connect(signedIn);
    client.polka.get("/search", (req: any, res: any) => ok(res, req.query));
    await client.ask("hello", { token: null });

    const path = "/search?q=golden+hair&literal=golden%2Bhair&value=a=b?c&tag=one&tag=two";
    expect((await client.call("GET", path, { __query: [] })).result).toEqual({
      q: "golden hair",
      literal: "golden+hair",
      value: "a=b?c",
      tag: ["one", "two"],
      __query: [],
    });
  });

  it("serves nobody while the next person signs in", async () => {
    const next = later<AuthSession | null>();
    const client = connect((token) => (token === "u2" ? next.promise : signedIn(token)));
    await client.ask("hello", { token: "u1" });
    client.receive("hello", { token: "u2" });

    expect(await client.call("GET", "/me")).toMatchObject({ status: 409, code: NOT_RUN });
    expect(await client.ask("resync", { queries: [] })).toMatchObject({ success: false });
  });

  it("ends without calling the person signed out when the sign-in check fails", async () => {
    const client = connect(async () => {
      throw new Error("database is down");
    });
    const reply = vi.fn();
    client.receive("hello", { token: "u1" }, reply);

    await vi.waitFor(() => expect(client.socket.disconnect).toHaveBeenCalledWith(true));
    expect(reply).not.toHaveBeenCalled();
    expect(await client.call("GET", "/me")).toMatchObject({ status: 409 });
  });

  it("takes its live queries with it, those still being read included", async () => {
    const gate = later<void>();
    const client = connect(signedIn, fakeAdapter({ gate: gate.promise }));
    await client.ask("hello", { token: "u1" });
    const queries = Array.from({ length: 30 }, (_, index) => entry(`q${index}`));
    const resync = client.ask("resync", { queries });

    await client.ask("hello", { token: "u2" });
    gate.resolve();
    expect(await resync).toEqual({ success: false, error: "Session changed" });
    expect(client.subscriptions.stats.queries).toBe(0);
    expect([...client.socket.rooms]).toEqual(["socket"]);
  });

  it("drops what a route.on handler sends after its session ends", async () => {
    const work = later<void>();
    route.on("work", async (ctx: any) => {
      await work.promise;
      ctx.emit("done", ctx.session.user.id);
    });
    const client = connect(signedIn);
    await client.ask("hello", { token: "u1" });
    client.receive("work", {});
    await client.ask("hello", { token: "u2" });
    work.resolve();
    await new Promise((settle) => setTimeout(settle, 5));

    expect(client.sent).toEqual([]);
  });

  it("outlives a frame that no handler can read", async () => {
    const client = connect(signedIn);
    client.receive("hello", {}, "not a function");
    client.receive("resync", null, "not a function");
    client.receive("call", "disconnect");
    client.receive("call", "a", null, null);
    await new Promise((settle) => setTimeout(settle, 5));

    expect(rejections).toEqual([]);
  });

  it("reads a call's query as HTTP does, and a GET's data with it", async () => {
    const client = connect(signedIn);
    client.polka.get("/echo", (req: any, res: any) => ok(res, req.query));
    await client.ask("hello", { token: "u1" });

    const { result } = await client.call("GET", "/echo?token=a%3Db=c==&n=1+2", { deep: { x: [1] } });
    expect(result).toEqual({ token: "a=b=c==", n: "1 2", deep: { x: [1] } });
  });
});

describe("resyncQueries", () => {
  const listener = (): QueryListener => ({
    open: true,
    hashes: new Set(),
    socket: { join: vi.fn(), leave: vi.fn() },
  });

  it("refuses more entries than the limit before it reads any", async () => {
    const { adapter, read } = fakeAdapter();
    await expect(
      resyncQueries(listener(), null, [entry("a"), entry("b")], adapter, { maxEntries: 1 }),
    ).rejects.toThrow("Resync query limit exceeded (2/1)");
    expect(read).not.toHaveBeenCalled();
  });

  it("reads a few entries at a time", async () => {
    const gate = later<void>();
    const { adapter, read } = fakeAdapter({ gate: gate.promise });
    const entries = Array.from({ length: 6 }, (_, index) => entry(String(index)));
    const resync = resyncQueries(listener(), null, entries, adapter, { concurrency: 2 });
    await new Promise((settle) => setTimeout(settle, 5));
    expect(read).toHaveBeenCalledTimes(2);

    gate.resolve();
    expect((await resync)().map(({ key }) => key)).toEqual(["0", "1", "2", "3", "4", "5"]);
  });

  it("says why an entry has no answer, and still answers the others", async () => {
    const { adapter } = fakeAdapter();
    adapter.modelsByType.set("denied", { type: "denied", scope: { read: () => null } });
    const none = { hash: null, items: [], totalCount: 0 };

    const answer = await resyncQueries(
      listener(),
      null,
      [
        entry("missing", { modelType: "missing" }),
        entry("denied", { modelType: "denied" }),
        entry("broken", { steps: "not json" }),
        entry("good"),
      ] as any,
      adapter,
    );
    expect(answer()).toEqual([
      { key: "missing", ...none, error: "Forbidden" },
      { key: "denied", ...none, error: "Forbidden" },
      { key: "broken", ...none, error: "Invalid __query" },
      expect.objectContaining({ key: "good", items: [thing("a").__data], totalCount: 1 }),
    ]);
  });

  it("answers an entry that says what it holds with the order and the rows that moved", async () => {
    const rows = [thing("a"), thing("b", "2026-10-26T00:00:01.000Z")];
    const { adapter } = fakeAdapter({ rows });
    const have = { a: rowVersion(rows[0]!.__data, []), b: "older" };

    const answer = await resyncQueries(
      listener(),
      null,
      [entry("k", { subscribe: false, have })],
      adapter,
    );
    expect(answer()[0]!.ids).toEqual(["a", "b"]);
    expect(answer()[0]!.items.map((row) => row.id)).toEqual(["b"]);
  });
});
