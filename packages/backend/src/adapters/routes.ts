/**
 * Auto-CRUD Route Generator
 *
 * Generates standard REST routes from Model definitions:
 *   GET    /v1/{type}s       → list (scoped, paginated, sortable)
 *   GET    /v1/{type}s/:id   → get one (scoped)
 *   POST   /v1/{type}s       → create (scoped)
 *   PUT    /v1/{type}s/:id   → update (scoped)
 *   DELETE /v1/{type}s/:id   → delete (scoped)
 *   PATCH  /v1/{type}s/:id   → atomic JSON Patch (scoped)
 *
 * A throw goes to the server's `onError`, which answers it.
 */

import type { ModelConstructor, ScopeContext } from "@parcae/model";
import { Model, pointerSegments } from "@parcae/model";
import pluralize from "pluralize";
import { ClientError, error, json, notFound, forbidden, ok } from "../helpers";
import { route } from "../routing/route";
import type { HookAction } from "../routing/hook";
import { prepareClientQuery, runQueryStatic } from "../services/query-subscription";
import { projectForWire } from "../services/hydrate-expansions";
import { assertPatchOps, publicColumns, type BackendAdapter } from "./model";

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * After the default (100) of an application's own routes, since lower numbers match first: its
 * `/v1/sources/providers` wins over the `/v1/sources/:id` made here.
 */
const PRIORITY = { priority: 200 };

function buildScopeContext(req: any): ScopeContext {
  return {
    user: req.session?.user ?? null,
    params: req.params ?? {},
    data: req.body ?? {},
  };
}

/** The framework makes these; a client never writes them. */
const SYSTEM_FIELDS = ["id", "createdAt", "updatedAt", "type"];

/** What one write may not touch: the system fields, the model's read-only ones, and `more`. */
function readonlyFields(ModelClass: ModelConstructor, more: Iterable<string> = []): ReadonlySet<string> {
  return new Set([...SYSTEM_FIELDS, ...(ModelClass.readonlyFields ?? []), ...more]);
}

function updateReadonlyFields(ModelClass: ModelConstructor, ctx: ScopeContext): ReadonlySet<string> {
  const configured = ModelClass.updateReadonlyFields;
  return readonlyFields(ModelClass, typeof configured === "function" ? configured(ctx) : configured);
}

/** `$` names are the raw ids beside each ref, which `Model` assigns past the ref's own setter. */
const isReadonly = (field: string, deny: ReadonlySet<string>) => field.startsWith("$") || deny.has(field);

function writableFields(body: Record<string, any>, deny: ReadonlySet<string>): Record<string, any> {
  return Object.fromEntries(Object.entries(body).filter(([field]) => !isReadonly(field, deny)));
}

/**
 * `__sum` names a column outside the `__query` step list, so it misses
 * the replay's validation entirely. Gate it on the same `scope.fields`
 * set the steps were gated on — otherwise a column withheld from every
 * filter is still readable as an aggregate, which for a one-row filter
 * is just the value. Denied and non-numeric share an error, matching
 * the replay's "no existence oracle" rule.
 */
function assertNumericColumn(
  ModelClass: ModelConstructor,
  column: string,
  denied: ReadonlySet<string>,
): void {
  const type = ModelClass.__schema?.[column];
  if ((type !== "integer" && type !== "number") || denied.has(column)) {
    throw new ClientError(`Invalid numeric column "${column}"`);
  }
}

/** The parts of a row these handlers call; `adapter.query` types its rows as `any`. */
interface RouteModelRow {
  id: string;
  save(): Promise<void>;
  patch(ops: any[]): Promise<void>;
  remove(): Promise<void>;
  [field: string]: unknown;
}

/**
 * The row `id` names, by its `tmp` when no id matches: a client that made it may not know its id
 * yet. The scope gates both lookups. With `mutation`, the row comes back locked for the write.
 */
async function findByIdOrTmp(
  adapter: BackendAdapter,
  ModelClass: ModelConstructor,
  id: string,
  scopeResult: any,
  mutation?: { action: HookAction; data?: Record<string, any> },
): Promise<RouteModelRow | null> {
  const columns = mutation ? ["*"] : publicColumns(adapter.read, ModelClass);
  let item = null;
  for (const field of ["id", "tmp"]) {
    item = await adapter.query(ModelClass)
      .select(...columns)
      .where(field, id)
      .where(scopeResult)
      .first();
    if (item) break;
  }
  if (item && mutation) {
    await adapter.runHooks(item, mutation.action, "lock", { data: mutation.data });
    const locked = adapter.query(ModelClass).select("*").where("id", item.id).where(scopeResult);
    locked.exec().forUpdate();
    item = await locked.first();
  }
  return (item as RouteModelRow | null) ?? null;
}

// ─── Route Generator ─────────────────────────────────────────────────────────

/** Registers the routes of every model with a scope, and returns how many. */
export function registerModelRoutes(
  models: ModelConstructor[],
  adapter: BackendAdapter,
  version = "v1",
): number {
  let count = 0;

  for (const ModelClass of models) {
    const scope = ModelClass.scope;
    if (!scope) continue;

    const type = ModelClass.type;
    const collection = pluralize(type);
    const path = ModelClass.path ?? `/${version}/${collection}`;

    /**
     * Finds the row under `scopeResult`, locks it, and runs `write` in the same transaction. The
     * written row must still be in that scope, or its writer could give it to another owner.
     */
    const mutate = (
      req: any,
      scopeResult: any,
      mutation: { action: HookAction; data?: Record<string, any> },
      write: (row: RouteModelRow) => Promise<void>,
    ) =>
      adapter.runInTransaction(async () => {
        const row = await findByIdOrTmp(adapter, ModelClass, req.params.id, scopeResult, mutation);
        if (!row) return null;
        await write(row);
        if (mutation.action === "remove") return row;
        const kept = await adapter.query(ModelClass).select("id").where("id", row.id).where(scopeResult).first();
        if (!kept) throw new ClientError("This change moves the row out of your scope", 403);
        return row;
      });

    if (scope.read) {
      route.get(path, async (req: any, res: any) => {
        const ctx = buildScopeContext(req);
        const scopeResult = scope.read!(ctx);
        if (!scopeResult) return forbidden(res);

        const data = req.query || {};
        /** A flag is a boolean over a socket and text in a query string. */
        const flag = (name: string, value: boolean) => String(data[name]) === String(value);
        const prep = prepareClientQuery({
          ModelClass,
          scopeResult,
          rawSteps: data.__query ?? [],
          adapter,
          ctx,
        });

        if (flag("__count", true)) return ok(res, { total: await prep.query.count() });
        if (typeof data.__sum === "string" && data.__sum) {
          assertNumericColumn(ModelClass, data.__sum, prep.denied);
          return ok(res, { total: await prep.query.sum(data.__sum) });
        }

        const user = ctx.user ?? null;
        const listener = req._listener;
        if (listener && adapter.subscriptions && !flag("__subscribe", false)) {
          const { rows, hash, totalCount } = await adapter.subscriptions.subscribe({
            ...prep,
            listener,
            user,
            force: flag("__forceRefresh", true),
          });
          const items = rows();
          return ok(res, { total: items.length, totalCount, __queryHash: hash, [collection]: items });
        }
        const { items, totalCount } = await runQueryStatic(prep, user, adapter);
        ok(res, { total: items.length, totalCount, [collection]: items });
      }, PRIORITY);

      route.get(`${path}/:id`, async (req: any, res: any) => {
        const ctx = buildScopeContext(req);
        const scopeResult = scope.read!(ctx);
        if (!scopeResult) return forbidden(res);

        const item = await findByIdOrTmp(adapter, ModelClass, req.params.id, scopeResult);
        if (!item) return notFound(res, type);
        ok(res, await projectForWire(item, ctx.user));
      }, PRIORITY);
      count += 2;
    }

    if (scope.create) {
      route.post(path, async (req: any, res: any) => {
        const ctx = buildScopeContext(req);
        const scopeData = scope.create!(ctx);
        if (!scopeData) return forbidden(res);

        // The scope's own fields are denied and also merged last, so no spelling of one gets past.
        const deny = readonlyFields(ModelClass, Object.keys(scopeData));
        const item = Model.create.call(ModelClass, {
          ...writableFields(req.body || {}, deny),
          ...scopeData,
        }) as unknown as RouteModelRow;
        await item.save();
        json(res, 201, { result: await projectForWire(item, ctx.user), success: true });
      }, PRIORITY);
      count++;
    }

    if (scope.update) {
      route.put(`${path}/:id`, async (req: any, res: any) => {
        const ctx = buildScopeContext(req);
        const scopeResult = scope.update!(ctx);
        if (!scopeResult) return forbidden(res);

        const body = req.body || {};
        const mutation = { action: "save", data: { fields: Object.keys(body) } } as const;
        const item = await mutate(req, scopeResult, mutation, (row) => {
          Object.assign(row, writableFields(body, updateReadonlyFields(ModelClass, ctx)));
          return row.save();
        });
        if (!item) return notFound(res, type);
        ok(res, await projectForWire(item, ctx.user));
      }, PRIORITY);
      count++;
    }

    if (scope.delete) {
      route.delete(`${path}/:id`, async (req: any, res: any) => {
        const scopeResult = scope.delete!(buildScopeContext(req));
        if (!scopeResult) return forbidden(res);

        const item = await mutate(req, scopeResult, { action: "remove" }, (row) => row.remove());
        if (!item) return notFound(res, type);
        ok(res, { id: req.params.id });
      }, PRIORITY);
      count++;
    }

    const patchScope = scope.patch ?? scope.update;
    if (patchScope) {
      route.patch(`${path}/:id`, async (req: any, res: any) => {
        const ctx = buildScopeContext(req);
        const scopeResult = patchScope(ctx);
        if (!scopeResult) return forbidden(res);

        const data = req.body || {};
        if (!Array.isArray(data.ops) || data.ops.length === 0) {
          return error(res, 400, "ops array required");
        }
        assertPatchOps(data.ops);

        // One read-only column refuses the whole batch, so the client knows its write did not apply.
        const deny = updateReadonlyFields(ModelClass, ctx);
        for (const op of data.ops) {
          const column = pointerSegments(op.path)[0];
          if (column && isReadonly(column, deny)) {
            return error(res, 403, `Field "${column}" is read-only`);
          }
        }

        const item = await mutate(req, scopeResult, { action: "patch", data }, (row) => row.patch(data.ops));
        if (!item) return notFound(res, type);
        ok(res, await projectForWire(item, ctx.user));
      }, PRIORITY);
      count++;
    }
  }

  return count;
}
