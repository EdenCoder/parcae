/** A list keeps its rows for a while after its last reader leaves, and must be live again for the next one. */

import { EventEmitter } from "eventemitter3";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ParcaeContext } from "../react/context";
import { __test as useQueryTest, useLive, type Live } from "../react/useQuery";
import { ConnectionMachine } from "../connection-machine";
import { SessionMachine } from "../session-machine";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeClient extends EventEmitter {
  session = new SessionMachine();
  connection = new ConnectionMachine();
  isConnected = true;
  resync = vi.fn(async () => []);
  subscribe = vi.fn((_event: string, _handler: unknown) => () => {});
  withQuerySubscriptions = <T,>(operation: () => Promise<T>) => operation();
  _emitDiagnostic(): void {}
}

let client: FakeClient;
let list: Live<{ id: string }>;
const find = vi.fn();
const chain: any = { __modelType: "post", __steps: [], find };

function Probe() {
  list = useLive(chain);
  return null;
}

let renderer: ReactTestRenderer;
const show = () =>
  act(async () => {
    renderer = create(
      createElement(ParcaeContext.Provider, { value: client as any }, createElement(Probe)),
    );
  });
const hide = () => act(async () => renderer.unmount());
const answer = (hash: string, ...ids: string[]) =>
  find.mockResolvedValueOnce(Object.assign(ids.map((id) => ({ id })), { __queryHash: hash }));
const ids = () => list.items.value.map((row) => row.id);

beforeEach(() => {
  useQueryTest.resetCache();
  find.mockReset();
  client = new FakeClient();
  client.session.resolve("user");
});
afterEach(hide);

it("shows the rows it has at once, with no new read, while the connection holds", async () => {
  answer("h1", "a");
  await show();
  await hide();
  await show();
  expect(ids()).toEqual(["a"]);
  expect(find).toHaveBeenCalledTimes(1);
});

it("reads again when the connection dropped while nobody was looking", async () => {
  answer("h1", "a");
  await show();
  await hide();
  useQueryTest.onResyncRequired(client as any);
  expect(client.resync).not.toHaveBeenCalled();

  answer("h2", "a", "b");
  await show();
  expect(ids()).toEqual(["a", "b"]);
  expect(client.subscribe.mock.calls.map(([event]) => event)).toEqual(["query:h1", "query:h2"]);
});
