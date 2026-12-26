import { Model } from "@parcae/model";
import { afterEach, beforeEach, expect, it } from "vitest";

import { BackendAdapter } from "../adapters/model";
import { registerModelRoutes } from "../adapters/routes";
import { ClientError } from "../helpers";
import { clearRoutes, getRoutes } from "../routing/route";
import {
  createPostgresTestDatabase,
  describePostgres,
  type PostgresTestDatabase,
} from "./postgres-test";

const owned = (ctx: any) => (qb: any) => qb.where("user", ctx.user.id);

class OwnedNote extends Model {
  static type = "ownedNote" as const;
  static scope = { update: owned, delete: owned };
  title = "";
  user = "";
}

OwnedNote.__schema = { title: "string", user: "string" };

describePostgres("a write stays in its writer's scope", () => {
  let database: PostgresTestDatabase;

  const stored = () => database.db("ownedNotes").where({ id: "n1" }).first("title", "user");
  const send = async (method: string, body?: object) => {
    const route = getRoutes().find((entry) => entry.method === method)!;
    const res = { status: 0, writeHead(status: number) { this.status = status; return this; }, end() {} };
    await route.handler({ session: { user: { id: "ana" } }, params: { id: "n1" }, body }, res as any);
    return res.status;
  };

  beforeEach(async () => {
    clearRoutes();
    database = await createPostgresTestDatabase();
    await database.db.schema.createTable("ownedNotes", (table) => {
      table.string("id").primary();
      table.string("title");
      table.string("user");
      table.dateTime("createdAt");
      table.dateTime("updatedAt");
      table.string("tmp");
      table.jsonb("data");
    });
    await database.db("ownedNotes").insert({ id: "n1", title: "before", user: "ana", data: "{}" });
    registerModelRoutes([OwnedNote], new BackendAdapter({ read: database.db, write: database.db }));
  });

  afterEach(async () => {
    clearRoutes();
    await database.close();
  });

  it("refuses a write that gives the row to someone else, and keeps nothing of it", async () => {
    await expect(send("PUT", { title: "after", user: "ben" })).rejects.toThrow(ClientError);
    await expect(
      send("PATCH", {
        ops: [
          { op: "replace", path: "/title", value: "after" },
          { op: "replace", path: "/user", value: "ben" },
        ],
      }),
    ).rejects.toThrow(ClientError);
    expect(await stored()).toEqual({ title: "before", user: "ana" });
  });

  it("lets the writer change and remove their own row", async () => {
    expect(await send("PUT", { title: "put" })).toBe(200);
    expect(await send("PATCH", { ops: [{ op: "replace", path: "/title", value: "patch" }] })).toBe(200);
    expect(await stored()).toEqual({ title: "patch", user: "ana" });
    expect(await send("DELETE")).toBe(200);
    expect(await stored()).toBeUndefined();
  });
});
