import { Model, type PatchOp } from "@parcae/model";
import { afterEach, beforeEach, expect, it } from "vitest";

import { BackendAdapter } from "../adapters/model";
import {
  createPostgresTestDatabase,
  describePostgres,
  type PostgresTestDatabase,
} from "./postgres-test";

class Doc extends Model {
  static type = "jsonDoc" as const;
  static __schema = { camelCase: "json", meta: "json", tags: "json", title: "string" } as const;
  camelCase: any = {};
  meta: any = {};
  tags: string[] = [];
  title = "";
}

const add = (path: string, value: unknown): PatchOp => ({ op: "add", path, value });
const replace = (path: string, value: unknown): PatchOp => ({ op: "replace", path, value });
const remove = (path: string): PatchOp => ({ op: "remove", path });

describePostgres("JSON column patches", () => {
  let database: PostgresTestDatabase;
  let adapter: BackendAdapter;

  beforeEach(async () => {
    database = await createPostgresTestDatabase();
    adapter = new BackendAdapter({ read: database.db, write: database.db });
    await adapter.ensureTable(Doc);
  });

  afterEach(() => database.close());

  const insert = (row: Record<string, unknown>) =>
    database.db("jsonDocs").insert({ id: "d1", data: "{}", ...row });
  const load = async () => (await adapter.findById(Doc, "d1"))!;
  const stored = () => database.db("jsonDocs").first();

  it.each([
    ["makes missing parents, an array before an index", {}, [add("/meta/a/shots/0/panel", 1)], { a: { shots: [{ panel: 1 }] } }],
    ["makes a missing array for an append", {}, [add("/meta/a/list/-", 1)], { a: { list: [1] } }],
    ["keeps the parent the same batch added", {}, [add("/meta/a", { id: "a", in: {} }), add("/meta/a/in/b", 1)], { a: { id: "a", in: { b: 1 } } }],
    ["keeps what a missing parent got from an earlier op", {}, [add("/meta/a/0/x", 1), add("/meta/a/1/x", 2)], { a: [{ x: 1 }, { x: 2 }] }],
    ["adds under a parent that a root replace dropped", { a: { b: 1 } }, [replace("/meta", { z: 1 }), add("/meta/a/c", 2)], { z: 1, a: { c: 2 } }],
    ["adds under a parent the batch removed", { a: { b: { c: 1 } } }, [remove("/meta/a/b"), add("/meta/a/b/d", 2)], { a: { b: { d: 2 } } }],
    ["keeps removed siblings removed", { s: { a: { n: 1 }, b: { n: 2 } } }, [remove("/meta/s/a"), replace("/meta/s/b/n", 3)], { s: { b: { n: 3 } } }],
    ["removes nothing where there is nothing", { a: 1 }, [remove("/meta/q/w"), add("/meta/q/x", 2)], { a: 1, q: { x: 2 } }],
    ["sets a numeric key that an object has", { m: { "1": "a" } }, [add("/meta/m/1", "b")], { m: { "1": "b" } }],
    ["shifts array elements on insert", { l: [1, 3] }, [add("/meta/l/1", 2), add("/meta/l/-", 4)], { l: [1, 2, 3, 4] }],
  ])("%s", async (_name, before, ops, after) => {
    await insert({ meta: JSON.stringify(before) });
    await adapter.patch(await load(), ops as PatchOp[]);
    expect((await stored()).meta).toEqual(after);
  });

  it("makes an array of an empty column on its first append", async () => {
    await insert({ tags: null });
    await adapter.patch(await load(), [add("/tags/-", "one")]);
    expect((await stored()).tags).toEqual(["one"]);
    await adapter.patch(await load(), [remove("/tags"), add("/tags/-", "two")]);
    expect((await stored()).tags).toEqual(["two"]);
  });

  it("empties a column on remove, and writes into one that holds a JSON null", async () => {
    await insert({ meta: "{}" });
    await adapter.patch(await load(), [remove("/meta")]);
    expect((await stored()).meta).toBeNull();
    await adapter.patch(await load(), [replace("/meta", null)]);
    await adapter.patch(await load(), [add("/meta/a/b", 1)]);
    expect((await stored()).meta).toEqual({ a: { b: 1 } });
  });

  it("keeps what another writer added under a parent both of them needed", async () => {
    await insert({ meta: "{}" });
    const [one, two] = [await load(), await load()];
    await Promise.all([
      adapter.patch(one, [add("/meta/list/x", 1)]),
      adapter.patch(two, [add("/meta/list/y", 2)]),
    ]);
    expect((await stored()).meta).toEqual({ list: { x: 1, y: 2 } });
  });

  it("reads escaped pointers and quoted keys as they are", async () => {
    await insert({ camelCase: "{}" });
    await adapter.patch(await load(), [replace('/camelCase/a,b/{c}/d"e/f~1g~0', true)]);
    expect((await stored()).camelCase).toEqual({ "a,b": { "{c}": { 'd"e': { "f/g~": true } } } });
  });

  it("tests the row, not the loaded copy, and then writes nothing", async () => {
    await insert({ title: "before" });
    const model = await load();
    await database.db("jsonDocs").update({ title: "changed" });
    const ops: PatchOp[] = [{ op: "test", path: "/title", value: "before" }, replace("/title", "after")];
    await expect(adapter.patch(model, ops)).rejects.toThrow("patch test failed at /title");
    expect((await stored()).title).toBe("changed");
  });

  it("drops the copy of a field that `data` held before the field had a column", async () => {
    await insert({ title: "old", data: JSON.stringify({ title: "older", other: 1 }) });
    await adapter.patch(await load(), [replace("/title", "new")]);
    expect(await stored()).toMatchObject({ title: "new", data: { other: 1 } });
  });

  it.each(["copy", "move"] as const)("refuses %s", async (op) => {
    await insert({ title: "t" });
    const ops: PatchOp[] = [{ op, from: "/title", path: "/meta/leak" }];
    await expect(adapter.patch(await load(), ops)).rejects.toThrow(`unsupported op "${op}"`);
  });
});
