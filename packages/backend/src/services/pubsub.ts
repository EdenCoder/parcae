/**
 * PubSub — Redis-backed cross-process events + distributed locking.
 *
 * Optional — if REDIS_URL not set, events and locks stay in this process.
 */

import Client from "ioredis";
import { generateId } from "@parcae/model";
// Pure-userland EventEmitter. Using `eventemitter3` instead of Node's
// built-in `events` module sidesteps an esbuild/tsx CJS-interop bug that
// mangles `import { EventEmitter } from "events"` into a broken
// `import_events.EventEmitter` namespace reference at runtime in some
// consumer setups.
import EventEmitter from "eventemitter3";
import { log } from "../logger";

// Namespaced Redis channel so multiple apps sharing one Redis
// instance don't cross-contaminate each other's pub/sub traffic.
const REDIS_CHANNEL = "parcae:events";

// Prefix of each process's own channel, where a released lock names its next holder.
const GRANT_CHANNEL = "parcae:lock:";

/** How often a waiter asks again: a holder that died released nothing. */
const LOCK_POLL_MS = 1000;

/** Outlives the poll, so only a queue without live waiters expires. */
const LOCK_QUEUE_TTL_MS = 10 * LOCK_POLL_MS;

/**
 * KEYS: lock, queue. ARGV: entry, ttl. 1 when the entry holds the lock, else 0
 * and the entry has its place in the queue.
 */
const TAKE_LOCK = `
local holder = redis.call('GET', KEYS[1])
if holder == ARGV[1] then return 1 end
if not holder then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  redis.call('LREM', KEYS[2], 1, ARGV[1])
  return 1
end
if not redis.call('LPOS', KEYS[2], ARGV[1]) then
  redis.call('RPUSH', KEYS[2], ARGV[1])
end
redis.call('PEXPIRE', KEYS[2], ${LOCK_QUEUE_TTL_MS})
return 0`;

/**
 * KEYS: lock, queue. ARGV: entry, waiting or holding. The lock passes to the
 * first entry whose process still listens; PUBLISH counts its listeners.
 */
const FREE_LOCK = `
redis.call('LREM', KEYS[2], 1, ARGV[1])
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return end
while true do
  local next = redis.call('LPOP', KEYS[2])
  if not next then return redis.call('DEL', KEYS[1]) end
  local process, ttl = string.match(next, '^([^:]+):(%d+):')
  if redis.call('PUBLISH', '${GRANT_CHANNEL}' .. process, next) > 0 then
    return redis.call('SET', KEYS[1], next, 'PX', ttl)
  end
end`;

export interface PubSubConfig {
  /** Redis URL. If not provided, falls back to in-process events only. */
  url?: string;
}

export class PubSub {
  private readonly __id = generateId();
  private __events = new EventEmitter();
  /** Wakes each entry waiting here for a lock. */
  private __grants = new Map<string, () => void>();
  /** Without Redis: the entries of each lock, its holder first. */
  private __queues = new Map<string, string[]>();
  private redisRead: Client | null = null;
  private redisWrite: Client | null = null;

  public building: Promise<void>;

  constructor(config: PubSubConfig = {}) {
    this.building = config.url
      ? this.buildRedis(config.url)
      : Promise.resolve();
  }

  private async buildRedis(url: string): Promise<void> {
    const isTLS = url.startsWith("rediss://");
    const opts = isTLS ? { tls: { rejectUnauthorized: false } } : {};

    log.info(`PubSub connecting to Redis (TLS=${isTLS})...`);
    const t0 = Date.now();

    this.redisRead = new Client(url, opts);
    this.redisWrite = new Client(url, opts);

    for (const [name, client] of [
      ["read", this.redisRead],
      ["write", this.redisWrite],
    ] as const) {
      (client as Client).on("connect", () =>
        log.info(`PubSub redis:${name} connected (${Date.now() - t0}ms)`),
      );
      (client as Client).on("error", (err) =>
        log.warn(`PubSub redis:${name} error: ${err.message}`),
      );
      (client as Client).on("ready", () =>
        log.info(`PubSub redis:${name} ready (${Date.now() - t0}ms)`),
      );
    }

    log.info("PubSub subscribing to events channel...");
    await this.redisRead.subscribe(REDIS_CHANNEL, GRANT_CHANNEL + this.__id);
    log.info(`PubSub subscribed (${Date.now() - t0}ms)`);

    this.redisRead.on("message", (channel: string, message: string) => {
      if (channel !== REDIS_CHANNEL) {
        this.__grants.get(message)?.();
        return;
      }
      try {
        const parsed = JSON.parse(message);
        this.__events.emit(parsed[0], ...parsed.slice(1));
      } catch {}
    });
  }

  // ── Pub/Sub ──────────────────────────────────────────────────────────

  emit(event: string, ...args: any[]): void {
    if (this.redisWrite) {
      void this.redisWrite
        .publish(REDIS_CHANNEL, JSON.stringify([event, ...args]))
        .catch((err) => {
          log.error(`PubSub publish failed for "${event}":`, err);
        });
    } else {
      // In-process fallback
      this.__events.emit(event, ...args);
    }
  }

  on(event: string, handler: (...args: any[]) => void): () => void {
    this.__events.on(event, handler);
    return () => {
      this.__events.off(event, handler);
    };
  }

  // ── Distributed Lock ─────────────────────────────────────────────────

  /**
   * Waits its turn for `key`, at most `timeout` ms, and holds it until the
   * returned release, or for `timeout` ms in Redis. Turns are first come,
   * first served across every process.
   */
  async lock(
    key: string,
    timeout = 5000,
  ): Promise<() => Promise<void>> {
    // The entry carries what FREE_LOCK needs to hand the lock over.
    const entry = `${this.__id}:${timeout}:${generateId()}`;
    const deadline = Date.now() + timeout;
    let wake!: () => void;
    const granted = new Promise<true>((resolve) => (wake = () => resolve(true)));
    this.__grants.set(entry, wake);

    try {
      while (!(await this.__take(key, entry, timeout))) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`lock "${key}" timed out in queue`);
        const poll = new Promise<false>((resolve) => {
          setTimeout(() => resolve(false), Math.min(left, LOCK_POLL_MS)).unref();
        });
        if (await Promise.race([granted, poll])) break;
      }
    } catch (error) {
      // The queue must not hand the lock to a caller that has left.
      await this.__free(key, entry).catch(() => {});
      throw error;
    } finally {
      this.__grants.delete(entry);
    }
    return () => this.__free(key, entry).catch(() => {});
  }

  private async __take(key: string, entry: string, ttlMs: number): Promise<boolean> {
    if (this.redisWrite) {
      return (await this.redisWrite.eval(TAKE_LOCK, 2, key, `parcae:waiting:${key}`, entry, ttlMs)) === 1;
    }
    const queue = this.__queues.get(key) ?? [];
    if (!queue.includes(entry)) queue.push(entry);
    this.__queues.set(key, queue);
    return queue[0] === entry;
  }

  private async __free(key: string, entry: string): Promise<void> {
    if (this.redisWrite) {
      await this.redisWrite.eval(FREE_LOCK, 2, key, `parcae:waiting:${key}`, entry);
      return;
    }
    const queue = this.__queues.get(key) ?? [];
    const place = queue.indexOf(entry);
    if (place < 0) return;
    queue.splice(place, 1);
    if (!queue.length) this.__queues.delete(key);
    else if (place === 0) this.__grants.get(queue[0]!)?.();
  }

  // ── Try-lock (non-blocking) ──────────────────────────────────────────

  /**
   * Attempt to acquire a single-shot lock without waiting. Returns `true`
   * if this caller won the key, `false` if someone else already holds it.
   *
   * Uses `SET NX EX` semantics — the key is auto-released when the TTL
   * elapses. Falls back to in-process state when no Redis is configured.
   */
  async tryLock(key: string, ttlMs: number): Promise<boolean> {
    if (this.redisWrite) {
      const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
      const result = await this.redisWrite.set(
        key,
        "1",
        "EX",
        ttlSeconds,
        "NX",
      );
      return result === "OK";
    }

    // In-process fallback.
    if (this.__held(key) !== null) return false;
    this.__hold(key, "1", ttlMs);
    return true;
  }

  /** Stores `value` under `key` for `ttlMs`. */
  async remember(key: string, value: string, ttlMs: number): Promise<void> {
    if (this.redisWrite) {
      await this.redisWrite.set(key, value, "PX", ttlMs);
      return;
    }
    this.__hold(key, value, ttlMs);
  }

  /** The value stored under `key`; a claim `tryLock` holds reads as "1". Null when none. */
  async recall(key: string): Promise<string | null> {
    if (this.redisWrite) return this.redisWrite.get(key);
    return this.__held(key);
  }

  private __tryLocks = new Map<string, { value: string; until: number }>();

  private __held(key: string): string | null {
    const held = this.__tryLocks.get(key);
    return held && held.until > Date.now() ? held.value : null;
  }

  private __hold(key: string, value: string, ttlMs: number): void {
    const now = Date.now();
    this.__tryLocks.set(key, { value, until: now + ttlMs });
    if (this.__tryLocks.size > 1024) {
      for (const [k, held] of this.__tryLocks) {
        if (held.until <= now) this.__tryLocks.delete(k);
      }
    }
  }

  // ── Cleanup ──────────────────────────────────────────────────────────

  async close(): Promise<void> {
    const clients = Array.from(
      new Set(
        [this.redisRead, this.redisWrite].filter(
          (client): client is Client => client !== null,
        ),
      ),
    );
    this.redisRead = null;
    this.redisWrite = null;
    this.__events.removeAllListeners();
    this.__tryLocks.clear();

    const results = await Promise.allSettled(
      clients.map(async (client) => {
        try {
          await client.quit();
        } catch (err) {
          try {
            client.disconnect();
          } catch {}
          throw err;
        }
      }),
    );
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length > 0) {
      throw new AggregateError(failures, "Failed to close PubSub Redis clients");
    }
  }
}
