import { afterEach, describe, expect, it, vi } from "vitest";
import type { CronEntry } from "../routing/cron";
import { PubSub } from "../services/pubsub";
import { startCrons } from "../workers";

describe("startCrons", () => {
  const pubsub = new PubSub({});
  const entry = (handler: CronEntry["handler"]): CronEntry => ({
    name: "yearly",
    pattern: "0 0 1 1 *",
    handler,
    options: { timezone: "UTC" },
  });
  afterEach(() => vi.useRealTimers());

  it("runs a time once, however late each process fires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const handler = vi.fn();
    const processes = [0, 1].flatMap(() => startCrons(pubsub, [entry(handler)], true));
    const newYear = new Date("2027-01-01T00:00:00.000Z");

    for (const [i, cron] of processes.entries()) {
      vi.setSystemTime(newYear.getTime() + i * 1500);
      await cron.trigger();
    }
    for (const cron of processes) cron.stop();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]![0].data).toMatchObject({ name: "yearly", fireDate: newYear });
  });

  it("schedules only the crons the process is given", () => {
    const handler = vi.fn();
    expect(startCrons(pubsub, [entry(handler)], new Set(["other"]))).toEqual([]);
    expect(startCrons(pubsub, [entry(handler)], false)).toEqual([]);
  });
});
