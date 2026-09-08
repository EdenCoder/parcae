import { describe, expect, it, vi } from "vitest";
import knex from "knex";
import { BackendAdapter } from "../adapters/model";

// Compile the actual PostgreSQL expression without opening a database connection.
describe("incrementMany", () => {
  it("uses one bounded UPDATE and leaves ordinary increments unchanged", async () => {
    const db = knex({ client: "pg" });
    const update = vi.fn().mockResolvedValue(undefined);
    const increment = vi.fn().mockResolvedValue(undefined);
    const write = Object.assign(
      vi.fn(() => ({ whereIn: vi.fn(() => ({ update, increment })) })),
      { raw: db.raw.bind(db) },
    );
    const adapter = new BackendAdapter({ read: write, write } as any);
    vi.spyOn(adapter as any, "_withTransaction").mockImplementation((fn: any) => fn());
    const model = { type: "scene" } as any;

    await adapter.incrementMany(model, ["s1"], "oCount", -1, 0);
    const expression = update.mock.calls[0]![0].oCount.toSQL();
    expect(expression.sql).toBe('GREATEST("oCount" + ?, ?)');
    expect(expression.bindings).toEqual([-1, 0]);
    expect(increment).not.toHaveBeenCalled();

    await adapter.incrementMany(model, ["s1"], "viewCount", 1);
    expect(increment).toHaveBeenCalledWith("viewCount", 1);
    await adapter.incrementMany(model, [], "viewCount", 1);
    expect(increment).toHaveBeenCalledTimes(1);
    await db.destroy();
  });
});
