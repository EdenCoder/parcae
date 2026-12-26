/**
 * A lock serves its waiters first come, first served, and a waiter that gives
 * up leaves the queue. Without PARCAE_TEST_REDIS_URL only the locks of one
 * process are checked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PubSub } from "../services/pubsub";
import { log } from "../logger";
import { _clearServices, lock } from "../services/context";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each(process.env.PARCAE_TEST_REDIS_URL ? ["", process.env.PARCAE_TEST_REDIS_URL] : [""])(
  "PubSub.lock on %j",
  (url) => {
    const unhandled = vi.fn();
    let here: PubSub;
    let there: PubSub;
    let key: string;

    beforeEach(async () => {
      key = `lock-test:${Math.random()}`;
      here = new PubSub({ url });
      there = url ? new PubSub({ url }) : here;
      await Promise.all([here.building, there.building]);
      process.on("unhandledRejection", unhandled);
    });

    afterEach(async () => {
      process.off("unhandledRejection", unhandled);
      await Promise.all([here.close(), there.close()]);
      expect(unhandled).not.toHaveBeenCalled();
    });

    it("serves waiters one at a time, first come, first served", async () => {
      const turns: number[] = [];
      let holders = 0;
      const first = await here.lock(key);
      const waiters = [there, here, there, here].map(async (pubsub, turn) => {
        await wait(turn * 20);
        const unlock = await pubsub.lock(key);
        expect(++holders).toBe(1);
        turns.push(turn);
        await wait(5);
        holders--;
        await unlock();
      });
      await wait(120);
      expect(turns).toEqual([]);
      await first();
      await Promise.all(waiters);
      expect(turns).toEqual([0, 1, 2, 3]);
    });

    it("rejects a waiter that runs out of time, and serves the next", async () => {
      const unlock = await here.lock(key);
      await expect(there.lock(key, 30)).rejects.toThrow(/timed out in queue/);
      const next = there.lock(key);
      await unlock();
      await (await next)();
    });

    it("keeps keys apart", async () => {
      const unlock = await here.lock(key);
      await (await there.lock(`${key}:other`, 100))();
      await unlock();
    });
  },
);

describe("PubSub failures", () => {
  it("observes Redis publish rejection instead of leaking an unhandled promise", async () => {
    const pubsub = new PubSub();
    const failure = new Error("publish failed");
    const publish = vi.fn().mockRejectedValue(failure);
    (pubsub as any).redisWrite = { publish };
    const logged = vi.spyOn(log, "error").mockImplementation(() => {});

    pubsub.emit("change", { id: "x" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(publish).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      'PubSub publish failed for "change":',
      failure,
    );
    logged.mockRestore();
  });

  it("attempts to close every Redis client when one quit fails", async () => {
    const pubsub = new PubSub();
    const clients = [
      {
        quit: vi.fn(() => {
          throw new Error("quit failed");
        }),
        disconnect: vi.fn(),
      },
      { quit: vi.fn().mockResolvedValue(undefined), disconnect: vi.fn() },
    ];
    (pubsub as any).redisRead = clients[0];
    (pubsub as any).redisWrite = clients[1];

    await expect(pubsub.close()).rejects.toThrow(
      "Failed to close PubSub Redis clients",
    );
    for (const client of clients) {
      expect(client.quit).toHaveBeenCalledTimes(1);
    }
    expect(clients[0]!.disconnect).toHaveBeenCalledTimes(1);
    expect(clients[1]!.disconnect).not.toHaveBeenCalled();
  });
});

describe("global lock context", () => {
  it("fails explicitly before app services are installed", async () => {
    _clearServices();
    await expect(lock("before-start")).rejects.toThrow(
      "services are not initialized",
    );
  });
});
