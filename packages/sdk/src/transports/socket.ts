/**
 * One Socket.IO connection. Each connect says `hello` with the token, and the server's answer tells
 * who the session is; a disconnect does not change that. After it, `resync-required` asks the
 * readers to restore their live queries. A call waits for the line until it goes out; once out, a
 * GET or a write with an idempotency key goes again when the wire drops, and any other goes once.
 */

import SocketIO from "socket.io-client";
import pako from "pako";
import { decompress } from "compress-json";
import { EventEmitter } from "eventemitter3";
import ShortId from "short-unique-id";
import type { Transport, RequestOptions } from "@parcae/model";
import { REQUEST_TIMEOUT_MS, SESSION_BOUNDARY_ERRORS } from "@parcae/model";
import { SessionMachine } from "../session-machine";
import { ConnectionMachine } from "../connection-machine";
import { log } from "../log";

const WATCHDOG_STALE_MS = 8_000;
const WATCHDOG_BACKOFF_CAP_MS = 60_000;
/** A call this old is lost, whatever else the wire answers. */
const RPC_STARVATION_MS = 30_000;
const KICK_FLOOR_MS = 2_000;

const uid = new ShortId({ length: 10 });

/** Errors that mean the wire dropped, not that the session ended. */
const wireLoss = new WeakMap<Error, "connect" | "disconnect" | "request-disconnect">();

/** A dispatched request lost its reply when the socket disconnected. */
export function isDisconnectError(error: unknown): boolean {
  return error instanceof Error && wireLoss.get(error) === "request-disconnect";
}

export interface SocketTransportConfig {
  url: string;
  version?: string;
  path?: string;
  /** The current token, read before every `hello`; null for nobody. */
  getToken: () => Promise<string | null>;
  /** Default `["websocket"]`; `["polling"]` where there is no WebSocket. */
  transports?: ("websocket" | "polling")[];
  /** Headers of the handshake, which the backend gives to every request of this socket. A browser sends none. */
  extraHeaders?: Record<string, string>;
  /** How long a `hello` may take, in ms. */
  handshakeTimeout?: number;
  /** `false` dials only on `reconnect()`, for a server render whose session stays `pending`. Default `true`. */
  autoConnect?: boolean;
  /**
   * While the app is active, a connection that is down, waits for its `hello` or answers no call
   * for this long is built again, with a growing pause. 0 never does. Default 8000 ms.
   */
  watchdogStaleMs?: number;
}

/** Point-in-time technical snapshot of the transport, for diagnostics. */
export interface TransportDiagnostics {
  connectionStatus: "idle" | "connecting" | "connected" | "disconnected";
  sessionStatus: "pending" | "anonymous" | "authenticated" | "terminated";
  msSinceHelloAttempt: number | null;
  msSinceHelloAck: number | null;
  subscriptionCount: number;
  recoveryAttempts: number;
  /** In-flight `call` RPCs plus in-flight resyncs. */
  pendingCallCount: number;
  /** Age of the oldest in-flight RPC/resync, null when none pending. */
  msSinceOldestPendingCall: number | null;
}

export interface SessionRefreshOptions {
  /** Clear the prior identity immediately, including while disconnected. */
  reset?: boolean;
}

/** Wire shape for a single `resync` entry. */
export interface ResyncEntry {
  key: string;
  modelType: string;
  steps: unknown[];
  /** `false` reads the rows once and registers no live query. */
  subscribe?: boolean;
  /** The rows this client holds, by id, at their `rowVersion`. */
  have?: Record<string, string>;
}

/** Wire shape for a single resolved entry coming back from the server. */
export interface ResyncResult {
  key: string;
  /** The live query's name; null when the entry has none. */
  hash: string | null;
  items: any[];
  totalCount: number;
  /** Every id in the result, in order, when the entry said what it holds; `items` are then the rest. */
  ids?: string[];
  /** Why the server refuses the entry; it then has no rows. */
  error?: string;
}

interface PendingWaiter {
  cleanup: () => void;
  reject: (error: Error) => void;
  /** When a resync went out. The watchdog does not count the other waits. */
  sentAt?: number;
}

/** The reason in an answer that refuses. */
const refusalOf = (response: any): string | undefined => response?.error || response?.message || undefined;

export class SocketTransport extends EventEmitter implements Transport {
  public session = new SessionMachine();
  public connection = new ConnectionMachine();

  private socket: any;
  private url: string;
  private version: string;
  private getToken: () => Promise<string | null>;
  private inflight = new Map<string, Promise<any>>();
  private pendingCalls = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      reject: (error: Error) => void;
      sentAt: number;
      /** It set its own timeout, so the watchdog leaves it alone. */
      watchdogExempt?: boolean;
    }
  >();
  private pendingWaiters = new Set<PendingWaiter>();
  private handshakeTimeout: number;
  private sessionGeneration = 0;
  private activeHandshake: {
    generation: number;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private isDisposed = false;
  private helloGeneration = -1;
  private helloState: "idle" | "pending" | "resolved" | "rejected" = "idle";
  /** Settles when the most recent `hello` attempt settles. */
  private helloReady: Promise<void> = Promise.resolve();
  /** The token the server validated at the last resolved hello. */
  private confirmedHelloToken: string | null = null;
  /**
   * False from the start of a session change until the server confirms the next one. A frame that
   * comes between belongs to the last person, and nobody hears it.
   */
  private sessionReadyForEvents = false;
  private watchdogStaleMs: number;
  private watchdogActive = true;
  private watchdogSuspended = false;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogUnhealthySince: number | null = null;
  private watchdogRecoveries = 0;
  private lastRpcResponseAt: number | null = null;
  private rpcStallRecoveryPending = false;
  private lastHelloAttemptAt: number | null = null;
  private lastHelloAckAt: number | null = null;
  private subscriptions = new Map<
    string,
    Map<(...args: any[]) => void, (...args: any[]) => void>
  >();
  private pendingQueries = 0;

  constructor(config: SocketTransportConfig) {
    super();
    this.url = config.url;
    this.version = config.version ?? "v1";
    this.getToken = config.getToken;
    this.handshakeTimeout = config.handshakeTimeout ?? REQUEST_TIMEOUT_MS;
    this.watchdogStaleMs = config.watchdogStaleMs ?? WATCHDOG_STALE_MS;

    const socketPath = config.path ?? "/ws";
    const transports = config.transports ?? ["websocket"];
    const extraHeaders = config.extraHeaders;
    const autoConnect = config.autoConnect ?? true;
    this.socket = SocketIO(this.url, {
      path: socketPath,
      transports,
      withCredentials: true,
      autoConnect,
      // RPC answers come as plain objects, which the WebSocket compresses.
      query: { answers: "json" },
      ...(extraHeaders ? { extraHeaders } : {}),
    });

    if (autoConnect) this.connection.connecting();
    // A connection-less (SSR) transport must never be dialed by the
    // watchdog; `reconnect()` lifts the suspension when it dials.
    this.watchdogSuspended = !autoConnect;

    this.socket.on("connect", () => {
      if (this.isDisposed) return;
      void this._handshake().catch(() => {});
      this.connection.connected();
      this.emit("connected");
      this._scheduleWatchdog();
    });

    this.socket.on("disconnect", (reason?: string) => {
      // Critical: disconnect does NOT touch session.
      // Session is identity; identity outlives any single socket.
      this._handleSocketDisconnect(reason);
    });

    this.socket.on("connect_error", (err: Error) => {
      wireLoss.set(err, "connect");
      this._advanceGeneration(err);
      this.connection.disconnected(err);
      this.emit("error", err);
    });

    this.socket.on("error", (err: Error) => {
      this.emit("error", err);
    });

    if (this.socket.connected) {
      void this._handshake().catch(() => {});
      this.connection.connected();
    }
    this._scheduleWatchdog();
  }

  // ── Watchdog ─────────────────────────────────────────────────────
  //
  // A phone can stop the network under the socket without a word: no error, no timer, for ever. A
  // disconnect and a connect build a new engine under the same socket, and its listeners stay.

  private _oldestPendingAt(): number | null {
    let oldest: number | null = null;
    for (const { sentAt, watchdogExempt } of this.pendingCalls.values()) {
      if (watchdogExempt) continue;
      if (oldest === null || sentAt < oldest) oldest = sentAt;
    }
    for (const { sentAt } of this.pendingWaiters) {
      if (sentAt === undefined) continue;
      if (oldest === null || sentAt < oldest) oldest = sentAt;
    }
    return oldest;
  }

  /**
   * A path that is half dead passes pings and drops answers. The oldest call then waits a full
   * window with no answer to anything after it. A server that answers other calls is only slow, but
   * not for ever: past `RPC_STARVATION_MS` the answer is lost. A call that set its own timeout knows
   * how long it takes, and does not count.
   */
  private _rpcStalled(): boolean {
    const oldest = this._oldestPendingAt();
    if (oldest === null) return false;
    const age = Date.now() - oldest;
    if (age < this.watchdogStaleMs) return false;
    if (age >= RPC_STARVATION_MS) return true;
    return this.lastRpcResponseAt === null || this.lastRpcResponseAt <= oldest;
  }

  private _noteRpcResponse(): void {
    this.lastRpcResponseAt = Date.now();
    if (this.rpcStallRecoveryPending) {
      this.rpcStallRecoveryPending = false;
      this.emit("rpc:recovered");
    }
  }

  private _stallReason(): "connect-stalled" | "hello-stalled" | "rpc-stalled" {
    if (!this.socket.connected) return "connect-stalled";
    if (!this.sessionReadyForEvents) return "hello-stalled";
    return "rpc-stalled";
  }

  private _watchdogHealthy(): boolean {
    return (
      this.socket.connected &&
      this.sessionReadyForEvents &&
      !this._rpcStalled()
    );
  }

  private _watchdogEligible(): boolean {
    return (
      this.watchdogStaleMs > 0 &&
      this.watchdogActive &&
      !this.watchdogSuspended &&
      !this.isDisposed &&
      this.session.state.status !== "terminated"
    );
  }

  private _scheduleWatchdog(): void {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (!this._watchdogEligible()) {
      this.watchdogUnhealthySince = null;
      return;
    }
    if (this._watchdogHealthy()) {
      this.watchdogUnhealthySince = null;
      this.watchdogRecoveries = 0;
      // Look again when the oldest call would count as stalled, and then as lost.
      const oldest = this._oldestPendingAt();
      if (oldest !== null) {
        const next =
          Date.now() - oldest < this.watchdogStaleMs
            ? this.watchdogStaleMs
            : RPC_STARVATION_MS;
        const delay = Math.max(oldest + next - Date.now(), 50);
        this.watchdogTimer = setTimeout(() => {
          this.watchdogTimer = null;
          this._watchdogTick();
        }, delay);
      }
      return;
    }
    if (this.watchdogUnhealthySince === null) {
      // A stalled call was in trouble from the start, not from when it was noticed.
      const oldest = this._oldestPendingAt();
      this.watchdogUnhealthySince =
        this._rpcStalled() && oldest !== null ? oldest : Date.now();
    }
    const backoff = Math.min(
      this.watchdogStaleMs * 2 ** this.watchdogRecoveries,
      WATCHDOG_BACKOFF_CAP_MS,
    );
    const delay = Math.max(
      this.watchdogUnhealthySince + backoff - Date.now(),
      50,
    );
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      this._watchdogTick();
    }, delay);
  }

  private _watchdogTick(): void {
    if (!this._watchdogEligible() || this._watchdogHealthy()) {
      this._scheduleWatchdog();
      return;
    }
    this._recoverStuckTransport(this._stallReason());
  }

  private _recoverStuckTransport(
    reason: "connect-stalled" | "hello-stalled" | "rpc-stalled",
  ): void {
    if (reason === "rpc-stalled") {
      this.rpcStallRecoveryPending = true;
    }
    this.watchdogRecoveries++;
    this.emit("watchdog:recover", {
      reason,
      attempt: this.watchdogRecoveries,
      diagnostics: this.diagnostics(),
    });
    log.warn(`watchdog: recovering (${reason})`);
    this.watchdogUnhealthySince = Date.now();
    try {
      this.socket.disconnect();
    } catch {
      log.warn("watchdog: teardown failed");
    }
    try {
      this.socket.connect();
    } catch {
      log.warn("watchdog: reconnect failed");
    }
    this._scheduleWatchdog();
  }

  /** Consumer's foreground signal. The watchdog only runs while active. */
  setActive(active: boolean): void {
    if (this.watchdogActive === active) return;
    this.watchdogActive = active;
    // Measure staleness from re-activation, not from however long the
    // app sat backgrounded with the socket legitimately idle.
    if (active) this.watchdogUnhealthySince = null;
    this._scheduleWatchdog();
  }

  /** The app is back, or the network is: try again now, not at the end of the pause. */
  kick(): void {
    this.watchdogRecoveries = 0;
    if (
      this._watchdogEligible() &&
      !this._watchdogHealthy() &&
      this.watchdogUnhealthySince !== null &&
      Date.now() - this.watchdogUnhealthySince >= KICK_FLOOR_MS
    ) {
      this._recoverStuckTransport(this._stallReason());
      return;
    }
    this._scheduleWatchdog();
  }

  diagnostics(): TransportDiagnostics {
    const oldestPending = this._oldestPendingAt();
    let pendingResyncCount = 0;
    for (const { sentAt } of this.pendingWaiters) {
      if (sentAt !== undefined) pendingResyncCount++;
    }
    return {
      connectionStatus: this.connection.state.status,
      sessionStatus: this.session.state.status,
      msSinceHelloAttempt:
        this.lastHelloAttemptAt === null
          ? null
          : Date.now() - this.lastHelloAttemptAt,
      msSinceHelloAck:
        this.lastHelloAckAt === null
          ? null
          : Date.now() - this.lastHelloAckAt,
      subscriptionCount: this.subscriptions.size,
      recoveryAttempts: this.watchdogRecoveries,
      pendingCallCount: this.pendingCalls.size + pendingResyncCount,
      msSinceOldestPendingCall:
        oldestPending === null ? null : Date.now() - oldestPending,
    };
  }

  // ── Hello / resync handshake ─────────────────────────────────────

  private _handshake(fresh = false): Promise<void> {
    if (this.isDisposed) return Promise.reject(new Error("Transport disposed"));
    if (!this.socket.connected) {
      return Promise.reject(new Error("Cannot handshake while disconnected"));
    }

    if (
      !fresh &&
      this.helloGeneration === this.sessionGeneration &&
      (this.helloState === "pending" || this.helloState === "resolved")
    ) {
      return this.helloReady;
    }
    if (fresh) this._advanceGeneration(new Error("Hello superseded"));
    const generation = this.sessionGeneration;
    this.helloGeneration = generation;
    this.helloState = "pending";
    this.sessionReadyForEvents = false;
    this.lastHelloAttemptAt = Date.now();
    this.inflight.clear();

    let resolveHello!: () => void;
    let rejectHello!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveHello = resolve;
      rejectHello = reject;
    });
    // Fetch callers still receive the rejection; this handler only
    // prevents an unobserved reconnect handshake from becoming global.
    void ready.catch(() => {});
    this.helloReady = ready;
    this.activeHandshake = {
      generation,
      reject: rejectHello,
      timer: null,
    };
    this.activeHandshake.timer = setTimeout(() => {
      this._rejectHandshake(generation, new Error("Hello timeout"));
    }, this.handshakeTimeout);

    void this.getToken().then(
      (token) => {
        const active = this.activeHandshake;
        if (!active || active.generation !== generation) return;
        if (!this.socket.connected) {
          this._rejectHandshake(
            generation,
            new Error("Disconnected before hello"),
          );
          return;
        }

        const t0 = performance.now();
        this.socket.emit("hello", { token }, (response: any) => {
          const current = this.activeHandshake;
          if (!current || current.generation !== generation) return;
          if (!response || response.success === false) {
            this._rejectHandshake(
              generation,
              new Error(refusalOf(response) ?? "Missing hello acknowledgement"),
            );
            return;
          }

          if (current.timer) clearTimeout(current.timer);
          this.activeHandshake = null;
          this.helloState = "resolved";
          const userId = response.userId ?? null;
          const ms = (performance.now() - t0).toFixed(0);
          log.debug(
            `hello: ${userId ? `userId=${userId}` : "anonymous"} (${ms}ms)`,
          );
          this.lastHelloAckAt = Date.now();
          this.session.resolve(userId);
          this.confirmedHelloToken = token;
          this.sessionReadyForEvents = true;
          this._scheduleWatchdog();
          resolveHello();
          this.emit("resync-required");
        });
      },
      (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        log.warn(`hello: token resolution failed (${error.message})`);
        this._rejectHandshake(generation, error);
      },
    );

    return ready;
  }

  private _rejectHandshake(generation: number, error: Error): void {
    const active = this.activeHandshake;
    if (!active || active.generation !== generation) return;
    if (active.timer) clearTimeout(active.timer);
    this.activeHandshake = null;
    this.helloState = "rejected";
    active.reject(error);
    this.emit("error", error);
  }

  private _advanceGeneration(error: Error): void {
    this.sessionGeneration++;
    this.inflight.clear();
    this.helloState = "rejected";
    this.sessionReadyForEvents = false;
    this._rejectPending(error);
    const active = this.activeHandshake;
    if (!active) return;
    if (active.timer) clearTimeout(active.timer);
    this.activeHandshake = null;
    active.reject(error);
  }

  private _handleSocketDisconnect(reason?: string): void {
    if (this.connection.state.status === "disconnected") return;
    const error = new Error(
      reason ? `Disconnected: ${reason}` : "Disconnected",
    );
    wireLoss.set(error, "disconnect");
    this._advanceGeneration(error);
    this.connection.disconnected();
    this.emit("disconnected");
    this._scheduleWatchdog();
  }

  private _trackWaiter(
    reject: (error: Error) => void,
    cleanup: () => void,
    sentAt?: number,
  ): () => void {
    const waiter: PendingWaiter = { reject, cleanup, sentAt };
    this.pendingWaiters.add(waiter);
    return () => {
      if (!this.pendingWaiters.delete(waiter)) return;
      cleanup();
    };
  }

  private _rejectPending(error: Error): void {
    let requestError = error;
    if (this.pendingCalls.size && wireLoss.get(error) === "disconnect") {
      requestError = new Error(error.message);
      wireLoss.set(requestError, "request-disconnect");
    }
    for (const [id, call] of this.pendingCalls) {
      clearTimeout(call.timer);
      this.socket.off(id);
      call.reject(requestError);
    }
    this.pendingCalls.clear();
    for (const waiter of [...this.pendingWaiters]) {
      this.pendingWaiters.delete(waiter);
      waiter.cleanup();
      waiter.reject(error);
    }
  }

  /** Send `event` and wait for its answer; the wait ends with the session or the wire. */
  private _ask(event: string, payload: object, name: string, timeoutMs: number, sentAt?: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        release();
        reject(new Error(`${name} timeout`));
      }, timeoutMs);
      const release = this._trackWaiter(reject, () => clearTimeout(timeout), sentAt);
      this.socket.emit(event, payload, (response: any) => {
        this._noteRpcResponse();
        release();
        if (response && response.success !== false) resolve(response);
        else reject(new Error(refusalOf(response) ?? `${name} failed`));
      });
    });
  }

  /** The current rows of every entry, in one round trip; the subscribed ones are live again. */
  async resync(entries: ResyncEntry[]): Promise<ResyncResult[]> {
    if (entries.length === 0) return [];
    await this.helloReady;
    const answer = this._ask("resync", { queries: entries }, "resync", REQUEST_TIMEOUT_MS, Date.now());
    this._scheduleWatchdog();
    const results: ResyncResult[] = (await answer).results ?? [];
    for (const result of results) this._trackQuery(result.hash);
    return results;
  }

  // ── Public API ───────────────────────────────────────────────────

  /** A fresh hello reads the current token. Explicit identity changes reset immediately;
   * an offline reset stays pending until reconnect confirms the new or anonymous session. */
  async refreshSession(options: SessionRefreshOptions = {}): Promise<{ userId: string | null }> {
    if (options.reset) {
      this.confirmedHelloToken = null;
      // Work queued for the old identity must not run as the next one, even offline. A plain
      // token refresh leaves it waiting for the next hello, which reads the new token.
      this._advanceGeneration(new Error("Hello superseded"));
    }
    const ready = this._handshake(true);
    if (options.reset || this.session.state.status === "terminated") {
      this.session.reset();
    }
    await ready;
    return { userId: this.session.state.userId };
  }

  /** The token the server validated at the last hello, null before the first
   * one and after sign-out. The authorization baseline for rotation
   * comparisons: it can never run ahead of the server's session. */
  lastConfirmedToken(): string | null {
    return this.confirmedHelloToken;
  }

  /** Explicit sign-out. Marks the session terminated and drops the socket auth. */
  async terminateSession(): Promise<void> {
    this.confirmedHelloToken = null;
    this.session.terminate();
    this._advanceGeneration(new Error(SESSION_BOUNDARY_ERRORS.terminated));
    this._scheduleWatchdog();
    if (this.socket.connected) {
      await this._ask("hello", { token: null }, "Session termination", this.handshakeTimeout);
    }
  }

  get isConnected(): boolean {
    return this.connection.state.status === "connected";
  }

  private _assertCanRequest(): void {
    if (this.isDisposed) throw new Error("Transport disposed");
    if (this.session.state.status === "terminated") {
      throw new Error(SESSION_BOUNDARY_ERRORS.terminated);
    }
  }

  private _waitForConnection(): Promise<void> {
    if (this.socket.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const settle = (done: () => void) => () => {
        release();
        done();
      };
      const onConnect = settle(resolve);
      const onError = (error: Error) => settle(() => reject(error))();
      const timeout = setTimeout(() => onError(new Error("Connection timeout")), REQUEST_TIMEOUT_MS);
      const release = this._trackWaiter(reject, () => {
        clearTimeout(timeout);
        this.socket.off("connect", onConnect);
        this.socket.off("connect_error", onError);
      });
      this.socket.once("connect", onConnect);
      this.socket.once("connect_error", onError);
    });
  }

  // ── Request/Response ─────────────────────────────────────────────

  /**
   * Waits for the line however long it is down; its time starts when it goes out. A GET, or a write
   * with an idempotency key, goes again when the wire drops its answer. Any other write goes out
   * once: the server may have done the work.
   */
  private async fetch(
    method: string,
    path: string,
    data: any = {},
    options?: RequestOptions,
  ): Promise<any> {
    const read = method.toUpperCase() === "GET";
    const repeatable = read || !!options?.idempotencyKey;
    let deadline: number | undefined;
    let session: number | undefined;
    let attempt = options;
    for (;;) {
      try {
        this._assertCanRequest();
        if (!this.socket.connected) await this._waitForConnection();
        await this.helloReady;
        this._assertCanRequest();
        session ??= this.session.state.version;
        if (this.session.state.version !== session) {
          throw new Error(SESSION_BOUNDARY_ERRORS.changed);
        }
        deadline ??= Date.now() + (options?.timeout ?? REQUEST_TIMEOUT_MS);
        if (!read) return await this._call(method, path, data, attempt);
        const key = `${this.sessionGeneration}:${path}:${JSON.stringify(data)}`;
        let request = this.inflight.get(key);
        if (!request) {
          request = this._call(method, path, data, attempt);
          this.inflight.set(key, request);
          const forget = () => this.inflight.delete(key);
          request.then(forget, forget);
        }
        return await request;
      } catch (error) {
        if (!wireLoss.has(error as Error)) throw error;
        if (deadline === undefined) continue;
        if (!repeatable || Date.now() >= deadline) throw error;
        attempt = { ...options, timeout: deadline - Date.now() };
      }
    }
  }

  private _call(
    method: string,
    path: string,
    data: any,
    options?: RequestOptions,
  ): Promise<any> {
    const id = uid.rnd();
    const t0 = performance.now();
    const fullPath = `/${this.version}${path}`;
    const timeoutMs = options?.timeout ?? REQUEST_TIMEOUT_MS;
    log.debug(`→ ${method.toUpperCase()} ${fullPath}`);

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.socket.off(id);
        this.pendingCalls.delete(id);
        this._scheduleWatchdog();
        log.debug(
          `✗ ${method.toUpperCase()} ${fullPath} timeout (${(timeoutMs / 1000).toFixed(0)}s)`,
        );
        reject(new Error(`RPC timeout: ${method} ${path}`));
      }, timeoutMs);
      this.pendingCalls.set(id, {
        timer: timeout,
        reject,
        sentAt: Date.now(),
        watchdogExempt: options?.timeout !== undefined,
      });

      this.socket.once(id, (msg: any) => {
        // Any response frame proves the wire is alive.
        this._noteRpcResponse();
        clearTimeout(timeout);
        this.pendingCalls.delete(id);
        this._scheduleWatchdog();
        const ms = (performance.now() - t0).toFixed(0);
        try {
          // An API from before plain answers still sends gzipped compress-json.
          const parsed =
            msg instanceof ArrayBuffer || msg instanceof Uint8Array
              ? decompress(JSON.parse(pako.ungzip(msg, { to: "string" })))
              : msg;
          if (parsed.success) {
            log.debug(`← ${method.toUpperCase()} ${fullPath} (${ms}ms)`);
            this._trackQuery(parsed.result?.__queryHash);
            resolve(parsed.result);
          } else {
            log.debug(
              `✗ ${method.toUpperCase()} ${fullPath} (${ms}ms) ${parsed.error || parsed.message}`,
            );
            const details =
              parsed.error && typeof parsed.error === "object"
                ? parsed.error
                : parsed;
            const error = Object.assign(
              new Error(
                details.message ||
                  (typeof parsed.error === "string" ? parsed.error : null) ||
                  parsed.message ||
                `${method} ${path} failed`,
              ),
              {
                ...(typeof (details.status ?? parsed.status) === "number"
                  ? { status: details.status ?? parsed.status }
                  : {}),
                ...(typeof (details.code ?? parsed.code) === "string"
                  ? { code: details.code ?? parsed.code }
                  : {}),
              },
            );
            reject(error);
          }
        } catch (err) {
          log.debug(
            `✗ ${method.toUpperCase()} ${fullPath} (${ms}ms) parse error`,
          );
          reject(err);
        }
      });

      this.socket.emit(
        "call",
        id,
        method.toUpperCase(),
        `/${this.version}${path}`,
        data,
        options?.idempotencyKey,
      );
      this._scheduleWatchdog();
    });
  }

  async get(path: string, data?: any, options?: RequestOptions): Promise<any> {
    return this.fetch("GET", path, data, options);
  }
  async post(path: string, data?: any, options?: RequestOptions): Promise<any> {
    return this.fetch("POST", path, data, options);
  }
  async put(path: string, data?: any, options?: RequestOptions): Promise<any> {
    return this.fetch("PUT", path, data, options);
  }
  async patch(
    path: string,
    data?: any,
    options?: RequestOptions,
  ): Promise<any> {
    return this.fetch("PATCH", path, data, options);
  }
  async delete(
    path: string,
    data?: any,
    options?: RequestOptions,
  ): Promise<any> {
    return this.fetch("DELETE", path, data, options);
  }

  /** Hold server queries until every overlapping read has attached or discarded its result. */
  async withQuerySubscriptions<T>(operation: () => Promise<T>): Promise<T> {
    this.pendingQueries++;
    try {
      return await operation();
    } finally {
      this.pendingQueries--;
      if (!this.pendingQueries && !this.isDisposed) {
        for (const [event, listeners] of this.subscriptions) {
          if (!listeners.size) this.unsubscribe(event);
        }
      }
    }
  }

  private _trackQuery(hash: string | null | undefined): void {
    if (!hash || !this.pendingQueries) return;
    const event = `query:${hash}`;
    if (!this.subscriptions.has(event)) this.subscriptions.set(event, new Map());
  }

  subscribe(event: string, handler: (...args: any[]) => void): () => void {
    let eventSubscriptions = this.subscriptions.get(event);
    if (!eventSubscriptions) {
      eventSubscriptions = new Map();
      this.subscriptions.set(event, eventSubscriptions);
    }
    const existing = eventSubscriptions.get(handler);
    if (existing) this.socket.off(event, existing);

    const wrapper = (...args: any[]) => {
      // A subscription frame is a full data frame: it proves the wire
      // passes more than pings, so it resets the RPC stall clock even
      // when the boundary gate below drops it.
      this._noteRpcResponse();
      // A frame in flight across a session boundary belongs to the
      // session that was live when the server sent it; drop it.
      if (this.sessionReadyForEvents) handler(...args);
    };
    eventSubscriptions.set(handler, wrapper);
    this.socket.on(event, wrapper);

    return () => {
      if (eventSubscriptions?.get(handler) === wrapper) {
        this.unsubscribe(event, handler);
      }
    };
  }

  unsubscribe(event: string, handler?: (...args: any[]) => void): void {
    const eventSubscriptions = this.subscriptions.get(event);
    if (!eventSubscriptions) {
      if (!handler) this.socket.off(event);
      return;
    }
    if (handler) {
      const wrapper = eventSubscriptions.get(handler);
      if (!wrapper) return;
      this.socket.off(event, wrapper);
      eventSubscriptions.delete(handler);
    } else {
      for (const wrapper of eventSubscriptions.values())
        this.socket.off(event, wrapper);
      eventSubscriptions.clear();
    }
    if (eventSubscriptions.size > 0 || (this.pendingQueries && event.startsWith("query:"))) return;
    this.subscriptions.delete(event);
    // The server holds a query per socket; every page using it must release first.
    if (event.startsWith("query:"))
      this.socket.emit("unsubscribe:query", event.slice(6));
  }

  send(event: string, ...args: any[]): void {
    this.socket.emit(event, ...args);
  }

  disconnect(): void {
    this.watchdogSuspended = true;
    if (!this.socket.connected) this._handleSocketDisconnect();
    this.socket.disconnect();
    this._scheduleWatchdog();
  }

  async reconnect(): Promise<void> {
    if (this.isDisposed) throw new Error("Transport disposed");
    this.watchdogSuspended = false;
    this._scheduleWatchdog();
    if (this.socket.connected) {
      if (this.helloState === "rejected" || this.helloState === "idle") {
        await this._handshake(true);
      } else {
        await this.helloReady;
      }
      return;
    }

    this.connection.connecting();
    const connected = this._waitForConnection();
    this.socket.connect();
    await connected;
    await this.helloReady;
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this._scheduleWatchdog();
    this._advanceGeneration(new Error("Transport disposed"));
    this.emit("dispose");
    this.socket.removeAllListeners?.();
    this.socket.disconnect();
    this.inflight.clear();
    this.subscriptions.clear();
    this.removeAllListeners();
    this.connection.disconnected();
  }
}
