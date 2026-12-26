/**
 * Who the user is. The server's answer to a `hello` decides it, and an explicit sign-out ends it.
 * A dropped connection says nothing about it.
 */
import { log } from "./log";

export type SessionStatus =
  /** No `hello` has an answer yet. */
  | "pending"
  | "anonymous"
  | "authenticated"
  /** Signed out for good: this client asks nothing more. */
  | "terminated";

export interface SessionState {
  readonly status: SessionStatus;
  readonly userId: string | null;
  /** Counts the changes. */
  readonly version: number;
}

export class SessionMachine {
  state: SessionState = { status: "pending", userId: null, version: 0 };
  /** Resolves when the session leaves `pending`. */
  ready: Promise<void>;

  private _isReady!: () => void;
  private readonly _listeners = new Set<() => void>();

  constructor() {
    this.ready = this._wait();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => void this._listeners.delete(listener);
  };

  /** The user that the server confirmed; null for nobody. */
  resolve(userId: string | null): void {
    if (this.state.status === "terminated") return;
    const status = userId ? "authenticated" : "anonymous";
    if (this.state.status !== status || this.state.userId !== userId) this._set(status, userId);
  }

  terminate(): void {
    if (this.state.status !== "terminated") this._set("terminated", null);
  }

  /** The identity is about to change, and the next `hello` says to whom. */
  reset(): void {
    if (this.state.status === "pending") return;
    this.ready = this._wait();
    this._set("pending", null);
  }

  private _wait(): Promise<void> {
    return new Promise((resolve) => (this._isReady = resolve));
  }

  private _set(status: SessionStatus, userId: string | null): void {
    this.state = { status, userId, version: this.state.version + 1 };
    log.debug(`session: ${status}${userId ? ` ${userId}` : ""}`);
    if (status !== "pending") this._isReady();
    // One listener that throws must not keep the others from dropping the last person's rows.
    for (const listener of [...this._listeners]) {
      try {
        listener();
      } catch (error) {
        log.warn("session listener threw", error);
      }
    }
  }
}
