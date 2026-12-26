/** Whether the wire is usable now. It says nothing about who is signed in. */
import { log } from "./log";

export type ConnectionStatus = "idle" | "connecting" | "connected" | "disconnected";

export interface ConnectionState {
  readonly status: ConnectionStatus;
  /** Why the last connection failed. */
  readonly lastError: Error | null;
  /** Counts the changes. */
  readonly version: number;
  /** When it last connected, in clock ms. */
  readonly lastConnectedAt: number | null;
  /** Since when it is not connected, in clock ms; null while it is. */
  readonly downSince: number | null;
}

export class ConnectionMachine {
  state: ConnectionState = {
    status: "idle",
    lastError: null,
    version: 0,
    lastConnectedAt: null,
    downSince: Date.now(),
  };

  private readonly _listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => void this._listeners.delete(listener);
  };

  connecting(): void {
    this._set("connecting", { downSince: this.state.downSince ?? Date.now() });
  }

  connected(): void {
    this._set("connected", { lastConnectedAt: Date.now(), downSince: null });
  }

  disconnected(lastError: Error | null = null): void {
    this._set("disconnected", { lastError, downSince: this.state.downSince ?? Date.now() });
  }

  private _set(status: ConnectionStatus, change: Partial<ConnectionState>): void {
    const { lastError = null } = change;
    if (this.state.status === status && this.state.lastError === lastError) return;
    this.state = { ...this.state, ...change, status, lastError, version: this.state.version + 1 };
    log.debug(`connection: ${status}${lastError ? ` (${lastError.message})` : ""}`);
    for (const listener of this._listeners) listener();
  }
}
