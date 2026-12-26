/** The services and the request that code reaches from anywhere: `enqueue`, `lock`, who asks. */

import { AsyncLocalStorage } from "node:async_hooks";
import type { BulkJobOptions, Job, JobsOptions } from "bullmq";
import { log } from "../logger";
import type { QueueService } from "./queue";
import type { PubSub } from "./pubsub";
import type { RefLoader } from "./ref-loader";
import type { RuntimeFlags } from "../config";

// ─── Request context (per-request user via AsyncLocalStorage) ────────────────

interface RequestContext {
  user: { id: string; [key: string]: any } | null;
  /** Reads the linked rows of one request together; absent in jobs and tests, which read one by one. */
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

/** Whether a client's request asked for this work. False in a job, a cron or a script. */
export function isRequestContext(): boolean {
  return _requestContext.getStore() !== undefined;
}

export function getRefLoader(): RefLoader | null {
  return _requestContext.getStore()?.refLoader ?? null;
}

// ─── Global context (set by createApp at startup) ────────────────────────────

let _queue: QueueService | null = null;
let _pubsub: PubSub | null = null;
let _io: any = null;
/** What runs before a start decides it, as in a test of the adapter alone. */
const DEFAULT_FLAGS: RuntimeFlags = { server: true, hooks: true, jobs: false, crons: false };
let _flags = DEFAULT_FLAGS;

/**
 * createApp() calls this at start. A test that runs a job or a controller without an app gives it
 * `new QueueService()` and `new PubSub()`; with no Redis they work in this process only.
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
  _flags = DEFAULT_FLAGS;
}

/** What this process runs: its server, hooks, jobs and crons. */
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
