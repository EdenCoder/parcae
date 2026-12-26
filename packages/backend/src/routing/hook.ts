/**
 * @parcae/backend — hook
 *
 * Model lifecycle hooks. Mirrors the route API pattern.
 *
 * @example
 * ```typescript
 * hook.after(Post, "save", async ({ model, lock, enqueue }) => {
 *   const unlock = await lock(`post:index:${model.id}`);
 *   try {
 *     await model.refresh();
 *     // ...
 *   } finally {
 *     unlock();
 *   }
 * });
 *
 * hook.before(Post, "remove", async ({ model }) => {
 *   // cleanup before deletion
 * });
 *
 * // With options
 * hook.after(Post, "patch", handler, { async: true, priority: 200 });
 * ```
 *
 * @example Compensating actions for external side effects via `ctx.onError`
 *
 * When a before-hook performs an external side effect (Clerk user create,
 * S3 upload, Stripe subscription, etc.) and the subsequent save fails, the
 * external resource would otherwise leak. Register a cleanup with
 * `ctx.onError(fn)` co-located with the side effect. Cleanups run in LIFO
 * order if any later before-hook, the DB write, or an after-hook throws.
 * Cleanup failures are logged but never replace the original error.
 *
 * ```typescript
 * hook.before(Patient, "create", async ({ model, onError }) => {
 *   const clerkUser = await clerkClient.users.createUser({ ... });
 *   onError(() => clerkClient.users.deleteUser(clerkUser.id));
 *   model.id = clerkUser.id;
 * });
 * ```
 *
 * `onError` is a no-op when called from an `async: true` hook — those run
 * outside the caller's error path, so compensation is meaningless there.
 */

import type { Model, ModelConstructor, WithRefs } from "@parcae/model";
import type { enqueue, lock } from "../services/context";

// ─── Types ───────────────────────────────────────────────────────────────────

export type HookTiming = "lock" | "before" | "after";
export type HookAction = "save" | "patch" | "remove" | "create";

export type HookHandler<M extends Model = any> = (ctx: HookContext<M>) => Promise<void> | void;

export interface HookContext<M extends Model = any> {
  /** The row, with its `$ref` accessors. */
  model: WithRefs<M>;
  /** The action being performed. */
  action: HookAction;
  /** Mutation inputs; after save/patch, `result` is the persisted acknowledgement. */
  data?: Record<string, any>;
  lock: typeof lock;
  enqueue: typeof enqueue;
  /** The authenticated user (if any). */
  user?: { id: string; [key: string]: any } | null;
  /**
   * Register a compensating action for this operation. Runs in LIFO order if
   * any later before-hook, the DB write, or an after-hook throws. Use this
   * to roll back external side effects (Clerk users, S3 uploads, Stripe
   * subscriptions, Slack messages, etc.) when a subsequent step fails.
   *
   * Errors from cleanups are logged but never replace the original error.
   *
   * No-op when called from a hook registered with `{ async: true }` — those
   * run fire-and-forget, outside the caller's error path. A warning is
   * logged in that case.
   *
   * Database writes need no compensation: a write and its hooks that are not
   * async share one transaction. Use `onError` for external side effects only.
   */
  onError: (fn: () => Promise<void> | void) => void;
}

export interface HookOptions {
  /** Invariants run even when optional lifecycle hooks are disabled. */
  always?: boolean;
  /** Whether the hook runs asynchronously (doesn't block the response). Default: false. */
  async?: boolean;
  /** Hook priority (lower = runs first). Default: 100. */
  priority?: number;
}

export interface HookEntry {
  modelType: string;
  modelClass: ModelConstructor;
  timing: HookTiming;
  actions: HookAction[];
  async: boolean;
  always: boolean;
  priority: number;
  handler: HookHandler;
}

// ─── Global Hook Registry ────────────────────────────────────────────────────

const registeredHooks: HookEntry[] = [];

export function getHooks(): HookEntry[] {
  return [...registeredHooks].sort((a, b) => a.priority - b.priority);
}

export function getHooksFor(
  modelType: string,
  timing: HookTiming,
  action: HookAction,
): HookEntry[] {
  return registeredHooks
    .filter(
      (h) =>
        h.modelType === modelType &&
        h.timing === timing &&
        h.actions.includes(action),
    )
    .sort((a, b) => a.priority - b.priority);
}

/** Whether a write must wait for hooks, which run inside its transaction. */
export function isHooked(modelType: string, action: HookAction): boolean {
  return registeredHooks.some(
    (hook) => hook.modelType === modelType && !hook.async && hook.actions.includes(action),
  );
}

export function clearHooks(): void {
  registeredHooks.length = 0;
}

// ─── Registration ────────────────────────────────────────────────────────────

function register(
  modelClass: ModelConstructor,
  timing: HookTiming,
  action: HookAction,
  handler: HookHandler,
  options: HookOptions = {},
): HookEntry {
  // The adapter dispatches "create" for a new row and "save" for a re-save. A "save" hook means
  // "whenever this row is written", so it runs on both.
  const actions: HookAction[] = action === "save" ? ["save", "create"] : [action];

  const entry: HookEntry = {
    modelType: modelClass.type,
    modelClass,
    timing,
    actions,
    async: options.async ?? false,
    always: options.always ?? false,
    priority: options.priority ?? 100,
    handler,
  };

  registeredHooks.push(entry);
  return entry;
}

// ─── Hook API ────────────────────────────────────────────────────────────────

type Register = <M extends Model>(
  modelClass: ModelConstructor<M>,
  action: HookAction,
  handler: HookHandler<M>,
  options?: HookOptions,
) => HookEntry;

export interface HookApi {
  /** Acquire aggregate locks before the mutation locks its own row. */
  lock: Register;
  /** Runs before the write. */
  before: Register;
  /** Runs after the write. */
  after: Register;
}

export const hook: HookApi = {
  lock: (modelClass, action, handler, options) =>
    register(modelClass, "lock", action, handler, options),
  before: (modelClass, action, handler, options) =>
    register(modelClass, "before", action, handler, options),
  after: (modelClass, action, handler, options) =>
    register(modelClass, "after", action, handler, options),
};
