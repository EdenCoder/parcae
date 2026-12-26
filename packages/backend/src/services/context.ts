import { AsyncLocalStorage } from "node:async_hooks";
import type { BulkJobOptions, Job, JobsOptions } from "bullmq";
import { log } from "../logger";
/**
 * @parcae/backend — Global service context
 *
 * Populated by createApp() at startup. Provides access to queue, pubsub,
 * and lock from anywhere in the application.
 *
 * @example
 * ```typescript
 * import { enqueue, lock } from "@parcae/backend";
 *
 * // Enqueue a job (deduped by jobId)
 * await enqueue("post:index", { postId: "abc" }, { jobId: "abc" });
 *
 * // Distributed lock
 * const unlock = await lock("resource:abc");
 * try { ... } finally { await unlock(); }
 * ```
 */

import type { QueueService } from "./queue";
import type { PubSub } from "./pubsub";
import type { RefLoader } from "./ref-loader";
import type { RuntimeFlags } from "../config";

// ─── Request context (per-request user via AsyncLocalStorage) ────────────────

interface RequestContext {
  user: { id: string; [key: string]: any } | null;
  /**
   * Per-request batcher for `BackendAdapter.findById`. Created in
   * `app.ts`'s per-request middleware so every `post.user` /
   * `comment.author` ref access on the backend coalesces into a
   * single `WHERE id IN (...)` lookup per type per microtask. Absent
   * when no `app.start()`-installed middleware ran (background jobs,
   * tests instantiating BackendAdapter directly) — `findById` then
   * falls back to its direct per-id query. See `./ref-loader.ts`.
   */
  refLoader?: RefLoader | null;
}

const _requestContext = new AsyncLocalStorage<RequestContext>();

/** Run a callback with request context (user) available to all downstream code. */
export function runWithRequestContext<T>(
  ctx: RequestContext,
  fn: () => T,
): T {
  return _requestContext.run(ctx, fn);
}

/** Get the current request's user, if available. */
export function getRequestUser(): {
  id: string;
  [key: string]: any;
} | null {
  return _requestContext.getStore()?.user ?? null;
}

/**
 * True when the caller is running inside a request scope — the Polka
 * middleware installed by `app.start()` wraps every HTTP request
 * (auto-CRUD routes and custom controllers alike), and the socket query
 * path wraps each batched entry.
 *
 * Useful to distinguish client-originated work from background work
 * (jobs, workers, boot sweeps, scripts) without threading a flag through
 * every call site.
 */
export function isRequestContext(): boolean {
  return _requestContext.getStore() !== undefined;
}

/**
 * Get the request-scoped `RefLoader`, if any. Returns `null` when the
 * call is outside an `app.start()`-installed request scope (jobs,
 * tests). Consumers should fall through to direct queries on null —
 * the loader exists for batching, not correctness.
 */
export function getRefLoader(): RefLoader | null {
  return _requestContext.getStore()?.refLoader ?? null;
}

// ─── Global context (set by createApp at startup) ────────────────────────────

let _queue: QueueService | null = null;
let _pubsub: PubSub | null = null;
let _io: any = null;
// Default: hooks run, server runs, jobs and crons do not. Mirrors
// `resolveRuntimeFlags` defaults so adapter callers see sensible behaviour
// if startup never ran (mainly: unit tests that instantiate BackendAdapter
// directly).
let _flags: RuntimeFlags = {
  server: true,
  hooks: true,
  jobs: false,
  crons: false,
};

/**
 * Install the service registry. createApp() calls this during start();
 * test harnesses that invoke controllers or jobs without an app install
 * in-process services here (`new QueueService()` + `new PubSub()`, no
 * Redis) so lock() has real single-process semantics instead of
 * throwing.
 */
export function _setServices(queue: QueueService, pubsub: PubSub): void {
  _queue = queue;
  _pubsub = pubsub;
}

/** @internal — called by createApp() after server creation */
export function _setIo(io: any): void {
  _io = io;
}

/** @internal — called by createApp() once flags are resolved. */
export function _setRuntimeFlags(flags: RuntimeFlags): void {
  _flags = flags;
}

/** Clears app-owned globals after failed startup, shutdown, or a test. */
export function _clearServices(): void {
  _queue = null;
  _pubsub = null;
  _io = null;
  _flags = {
    server: true,
    hooks: true,
    jobs: false,
    crons: false,
  };
}

/**
 * Read the resolved per-process runtime flags.
 *
 * Returns the same object the framework consulted during startup. Useful
 * for code that needs to branch on `RUN_SERVER` / `RUN_HOOKS` / `RUN_JOBS`
 * outside of `app.ts` (e.g. the model adapter's hook dispatch).
 *
 * Defaults to `{ server: true, hooks: true, jobs: false }` if `createApp()`
 * hasn't run yet — keeps direct `BackendAdapter` instantiation in tests sane.
 */
export function getRuntimeFlags(): RuntimeFlags {
  return _flags;
}

// ─── enqueue() ───────────────────────────────────────────────────────────────

/** BullMQ keeps a job ID until removal. Use deduplication for work that can repeat after completion. */
export async function enqueue(
  name: string,
  data: any,
  options: JobsOptions = {},
): Promise<Job | false> {
  const queue = _queue?.forJob(name);
  if (!queue) {
    log.warn(`[parcae] enqueue("${name}"): queue not available`);
    return false;
  }
  return queue.add(name, data, options);
}

export async function enqueueMany(
  name: string,
  items: readonly { data: any; options?: BulkJobOptions }[],
): Promise<Job[]> {
  if (!items.length) return [];
  const queue = _queue?.forJob(name);
  if (!queue) {
    log.warn(`[parcae] enqueueMany("${name}"): queue not available`);
    return [];
  }
  return queue.addBulk(items.map(({ data, options }) => ({ name, data, opts: options })));
}

// ─── lock() ──────────────────────────────────────────────────────────────────

/**
 * Wait for a lock, at most `ttl` ms, and hold it until the returned release or
 * for `ttl` ms. Without Redis it reaches this process only and has no `ttl`
 * once held.
 *
 * ```typescript
 * import { lock } from "@parcae/backend";
 *
 * const unlock = await lock("resource:abc", 120000);
 * try {
 *   // exclusive access
 * } finally {
 *   await unlock();
 * }
 * ```
 */
export async function lock(
  key: string,
  ttl: number = 120000,
): Promise<() => Promise<void>> {
  if (!_pubsub) {
    throw new Error(
      `[parcae] lock("${key}"): services are not initialized; call app.start() first`,
    );
  }

  return _pubsub.lock(key, ttl);
}

// ─── getQueue() / getPubSub() — escape hatches ──────────────────────────────

/** Get the raw QueueService instance. */
export function getQueue(): QueueService | null {
  return _queue;
}

/** Get the raw PubSub instance. */
export function getPubSub(): PubSub | null {
  return _pubsub;
}

/** Get the Socket.IO server instance. */
export function getIo(): any {
  return _io;
}
