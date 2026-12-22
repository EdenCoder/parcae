/**
 * useRows: a list of rows by value keeps its rows while the values move. Each read is an ordinary
 * cache entry, so what is under test is which reads the list starts, keeps and lets go.
 */

import { EventEmitter } from "eventemitter3";
import { createElement, StrictMode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ConnectionMachine } from "../connection-machine";
import { ParcaeContext } from "../react/context";
import { __test as useQueryTest, useRows, type Rows } from "../react/useQuery";
import { SessionMachine } from "../session-machine";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class FakeClient extends EventEmitter {
  session = new SessionMachine();
  connection = new ConnectionMachine();
  isConnected = true;

  withQuerySubscriptions<T>(operation: () => Promise<T>): Promise<T> {
    return operation();
  }

  subscribe(): () => void {
    return () => {};
  }

  _emitDiagnostic(): void {}
}

interface Post {
  id: string;
  author: string;
}

/** A source whose reads the test answers, one at a time. */
function posts(rows: Post[]) {
  const reads: { column: string; values: string[]; answer: () => void }[] = [];
  const chain = (steps: { method: string; args: unknown[] }[]): any => ({
    __modelType: "post",
    __modelClass: null,
    __adapter: null,
    __steps: steps,
    orderBy: (...args: unknown[]) => chain([...steps, { method: "orderBy", args }]),
    clearLimit: () => chain([...steps, { method: "clearLimit", args: [] }]),
    find: () =>
      new Promise<Post[]>((resolve) => {
        const [column, values] = steps[0]!.args as [keyof Post, string[]];
        reads.push({
          column,
          values,
          answer: () => resolve(rows.filter((row) => values.includes(row[column]))),
        });
      }),
  });
  return {
    reads,
    whereIn: (column: string, values: string[]) =>
      chain([{ method: "whereIn", args: [column, values] }]),
  };
}

describe("useRows", () => {
  let renderer: ReactTestRenderer | null = null;
  let client: FakeClient;
  let list: Rows<Post>;

  function Probe({ from, values, column }: { from: unknown; values: string[]; column?: string }) {
    list = useRows<Post>(from as any, values, column);
    return null;
  }
  const show = async (from: ReturnType<typeof posts>, values: string[], column?: string) => {
    const tree = createElement(
      StrictMode,
      null,
      createElement(
        ParcaeContext.Provider,
        { value: client as any },
        createElement(Probe, { from, values, column }),
      ),
    );
    await act(async () => {
      if (renderer) renderer.update(tree);
      else renderer = create(tree);
    });
  };
  const answer = (from: ReturnType<typeof posts>, at: number) =>
    act(async () => from.reads[at]!.answer());
  const ids = () => list.items.value.map((row) => row.id);
  const held = () =>
    useQueryTest.entries(client as any).filter((entry) => entry.refs > 0).length;

  beforeEach(() => {
    useQueryTest.resetCache();
    client = new FakeClient();
    client.session.resolve("user");
  });

  afterEach(async () => {
    if (renderer) await act(async () => renderer?.unmount());
    renderer = null;
    useQueryTest.resetCache();
  });

  it("reads only the ids that are new, and keeps the rows it has", async () => {
    const from = posts(["a", "b", "c"].map((id) => ({ id, author: "x" })));
    await show(from, ["a", "b"]);
    expect(list.loading.value).toBe(true);
    await answer(from, 0);
    expect(from.reads.map((read) => read.values)).toEqual([["a", "b"]]);
    expect(list.loading.value).toBe(false);
    const [a, b] = list.items.value;

    await show(from, ["a", "b", "c"]);
    expect(from.reads.map((read) => read.values)).toEqual([["a", "b"], ["c"]]);
    // The list is whole only when the new read has its answer.
    expect(list.loading.value).toBe(true);
    expect(ids()).toEqual(["a", "b"]);
    await answer(from, 1);
    expect(list.loading.value).toBe(false);
    expect(ids()).toEqual(["a", "b", "c"]);
    expect(list.items.value.slice(0, 2)).toEqual([a, b]);
    expect(list.items.value[0]).toBe(a);
  });

  it("drops a row that is not wanted, and lets a read go with its last value", async () => {
    const from = posts(["a", "b", "c"].map((id) => ({ id, author: "x" })));
    await show(from, ["a", "b"]);
    await answer(from, 0);
    await show(from, ["c", "a", "b"]);
    await answer(from, 1);
    expect(ids()).toEqual(["a", "b", "c"]);
    expect(held()).toBe(2);

    await show(from, ["a"]);
    expect(ids()).toEqual(["a"]);
    expect(held()).toBe(1);
    // An id that comes back is in the read that still holds it.
    await show(from, ["a", "b"]);
    expect(ids()).toEqual(["a", "b"]);
    expect(from.reads).toHaveLength(2);

    await act(async () => renderer?.unmount());
    renderer = null;
    expect(held()).toBe(0);
  });

  it("reads rows by another column, however many each value has", async () => {
    const from = posts([
      { id: "1", author: "ann" },
      { id: "2", author: "ann" },
      { id: "3", author: "ben" },
    ]);
    await show(from, ["ann"], "author");
    await answer(from, 0);
    expect(ids()).toEqual(["1", "2"]);
    await show(from, ["ann", "ben"], "author");
    await answer(from, 1);
    expect(from.reads.map((read) => [read.column, read.values])).toEqual([
      ["author", ["ann"]],
      ["author", ["ben"]],
    ]);
    expect(ids()).toEqual(["1", "2", "3"]);
  });
});
