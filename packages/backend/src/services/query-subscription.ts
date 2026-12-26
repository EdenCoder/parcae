/**
 * HTTP lists and socket resync share query preparation, scopes and expansions.
 * The subscription manager owns live rows and their count. Static responses
 * execute the prepared query and its count directly.
 */

import type { ModelConstructor, QueryChain, QueryStep, ScopeContext } from "@parcae/model";
import { extractExpandFields, stripExpandSteps } from "@parcae/model";
import type { BackendAdapter } from "../adapters/model";
import { ClientError } from "../helpers";
import { RefLoader } from "./ref-loader";
import { deniedFields } from "./field-policy";
import { pickSelection, type Selection } from "./derived-fields";
import {
  hydrateExpansions,
  parseExpandSpecs,
  projectForWire,
  validateExpandSpecs,
  type ResolvedExpand,
} from "./hydrate-expansions";

export interface PrepareClientQueryOptions {
  /** Model whose `scope.read` already gated the caller. */
  ModelClass: ModelConstructor;
  /** Predicate returned by `ModelClass.scope.read(ctx)`. */
  scopeResult: Record<string, any>;
  /** Raw `__query` payload from the client — array or JSON string. */
  rawSteps: unknown;
  adapter: BackendAdapter;
  /** Forwarded to `queryFromClient` for the `scope.fields` policy. */
  ctx?: ScopeContext;
}

export interface PreparedClientQuery {
  query: QueryChain<any>;
  /** The refs to embed in each row, which SQL does not read. */
  expand: readonly ResolvedExpand[];
  /** What the read's `select` sends, kept on each row after `sanitize()`. */
  selection: Selection;
  /** The steps `query` replays. */
  steps: QueryStep[];
  /**
   * Columns `scope.fields` withholds from this caller. The step replay
   * already enforces it; exposed so aggregate routes (`__sum`), which
   * take a column outside the step list, gate on the same set instead
   * of validating independently.
   */
  denied: ReadonlySet<string>;
}

/** `__query` arrives as an array over a socket and as JSON in an HTTP query string. */
function parseSteps(rawSteps: unknown): QueryStep[] {
  let steps = rawSteps;
  try {
    if (typeof steps === "string") steps = JSON.parse(steps);
  } catch {
    throw new ClientError("Invalid __query");
  }
  const isStep = (step: any): step is QueryStep =>
    typeof step?.method === "string" && Array.isArray(step.args);
  if (!Array.isArray(steps) || !steps.every(isStep)) throw new ClientError("Invalid __query");
  return steps;
}

/**
 * Force `id` into every client `.select(...)` projection. Rows
 * hydrated without their id get a FRESH generated one per read
 * (`Model` constructor falls back to `generateId()`), so clients that
 * later target the row by id (save / remove / patch) hit phantom ids
 * the DB never stored. The ordered columns come too, though never on the
 * wire: the subscription manager tells by them that a row has moved.
 */
function ensureKeysSelected(steps: readonly QueryStep[]): QueryStep[] {
  const ordered = steps
    .filter(({ method }) => method === "orderBy")
    .map(({ args }) => args[0])
    .filter((field) => typeof field === "string" && !field.includes("."));
  return steps.map((step) =>
    step.method === "select" && step.args.length
      ? { method: "select", args: [...new Set(["id", ...ordered, ...step.args.flat()])] }
      : step,
  );
}

export function prepareClientQuery({
  ModelClass,
  scopeResult,
  rawSteps,
  adapter,
  ctx,
}: PrepareClientQueryOptions): PreparedClientQuery {
  const sent = parseSteps(rawSteps);
  const specs = parseExpandSpecs(extractExpandFields(sent));
  const expand = validateExpandSpecs(specs, ModelClass, adapter.modelsByType);
  const picked = pickSelection(ModelClass, stripExpandSteps(sent));
  const steps = ensureKeysSelected(picked.steps);
  return {
    query: adapter.queryFromClient(ModelClass, scopeResult, steps, ctx),
    expand,
    selection: picked.selection,
    steps,
    denied: deniedFields(ModelClass, ctx),
  };
}

/** Reads a prepared query once, with no subscription: its rows as they go on the wire, and their count. */
export async function runQueryStatic(
  { query, expand, selection }: PreparedClientQuery,
  user: { id: string } | null,
  adapter: BackendAdapter,
): Promise<{ items: any[]; totalCount: number }> {
  const [rows, totalCount] = await Promise.all([query.find(), query.count()]);
  const items = await Promise.all(rows.map((row) => projectForWire(row, user, selection)));
  // A loader of its own: the request's loader hands server code whole rows, never projected ones.
  const loader = new RefLoader((type, ids) => adapter.batchFindByType(type, ids, "client"));
  await hydrateExpansions(items, expand, loader, user);
  return { items, totalCount };
}
