/** One connection to a Parcae backend, and the models bound to it. */

import { Model, FrontendAdapter } from "@parcae/model";
import type { Transport, RequestOptions } from "@parcae/model";
import { SocketTransport } from "./transports/socket";
import type {
  ResyncEntry,
  ResyncResult,
  TransportDiagnostics,
  SessionRefreshOptions,
} from "./transports/socket";
import type { SessionMachine } from "./session-machine";
import type { ConnectionMachine } from "./connection-machine";

export interface ClientConfig {
  url: string;
  version?: string;
  /** The current token, read before every `hello`; null for nobody. */
  getToken: () => Promise<string | null>;
  /** socket.io transports. Default `["websocket"]`; `["polling"]` where there is no WebSocket. */
  transports?: ("websocket" | "polling")[];
  /** Headers of the socket handshake; a browser sends none. */
  extraHeaders?: Record<string, string>;
  /** `false` dials only on `reconnect()`, for a server render whose session stays `pending`. Default `true`. */
  autoConnect?: boolean;
  /** See `SocketTransportConfig`. */
  watchdogStaleMs?: number;
  /**
   * Whether a plain `find()`/`first()` subscribes on the server (default `true`). Pass `false` for a
   * client whose live reads go through `resync`: its one-off fetches end with their answer.
   */
  subscribe?: boolean;
}

export interface ParcaeClient {
  transport: Transport;
  adapter: FrontendAdapter;
  session: SessionMachine;
  connection: ConnectionMachine;
  get(path: string, data?: any, options?: RequestOptions): Promise<any>;
  post(path: string, data?: any, options?: RequestOptions): Promise<any>;
  put(path: string, data?: any, options?: RequestOptions): Promise<any>;
  patch(path: string, data?: any, options?: RequestOptions): Promise<any>;
  delete(path: string, data?: any, options?: RequestOptions): Promise<any>;
  subscribe(event: string, handler: (...args: any[]) => void): () => void;
  unsubscribe(event: string, handler?: (...args: any[]) => void): void;
  send(event: string, ...args: any[]): void;
  readonly isConnected: boolean;
  /** Re-run the hello handshake on the current socket. */
  refreshSession(options?: SessionRefreshOptions): Promise<{ userId: string | null }>;
  /** @internal The token the server last validated at hello, if any. */
  _lastConfirmedToken?(): string | null;
  /** Explicit sign-out — terminates the session machine. */
  terminateSession(): Promise<void>;
  /** Server resync RPC — batched query subscription restore. */
  resync(entries: ResyncEntry[]): Promise<ResyncResult[]>;
  /** Run query reads and attach their listeners before releasing unused server subscriptions. */
  withQuerySubscriptions<T>(operation: () => Promise<T>): Promise<T>;
  /** Watchdog foreground gate — the consumer's app-active signal. */
  setActive?(active: boolean): void;
  /** Watchdog "conditions changed, try now" signal. */
  kick?(): void;
  /** Technical transport snapshot for diagnostics/telemetry. */
  diagnostics?(): TransportDiagnostics;
  /** @internal Publish a diagnostic event on the transport emitter. */
  _emitDiagnostic?(event: string, payload: Record<string, unknown>): void;
  on(event: string, handler: (...args: any[]) => void): void;
  off(event: string, handler?: (...args: any[]) => void): void;
  disconnect(): void;
  reconnect(): Promise<void>;
  /** Bind a Model constructor to this client without changing global state. */
  bind<T extends typeof Model>(model: T): T;
  /** Permanently release this client's socket and listeners. */
  dispose(): void;
}

export function createClient(config: ClientConfig): ParcaeClient {
  const transport = new SocketTransport({
    url: config.url,
    version: config.version ?? "v1",
    getToken: config.getToken,
    transports: config.transports,
    extraHeaders: config.extraHeaders,
    autoConnect: config.autoConnect,
    watchdogStaleMs: config.watchdogStaleMs,
  });

  const adapter = new FrontendAdapter(transport, { subscribe: config.subscribe });

  const client: ParcaeClient = {
    transport,
    adapter,
    session: transport.session,
    connection: transport.connection,
    get: (p, d, o) => transport.get(p, d, o),
    post: (p, d, o) => transport.post(p, d, o),
    put: (p, d, o) => transport.put(p, d, o),
    patch: (p, d, o) => transport.patch(p, d, o),
    delete: (p, d, o) => transport.delete(p, d, o),
    subscribe: (e, h) => transport.subscribe(e, h),
    unsubscribe: (e, h) => transport.unsubscribe(e, h),
    send: (e, ...a) => transport.send(e, ...a),
    get isConnected() {
      return transport.isConnected;
    },
    refreshSession: (options) => transport.refreshSession(options),
    _lastConfirmedToken: () => transport.lastConfirmedToken(),
    terminateSession: () => transport.terminateSession(),
    resync: (entries) => transport.resync(entries),
    withQuerySubscriptions: (operation) => transport.withQuerySubscriptions(operation),
    setActive: (active) => transport.setActive(active),
    kick: () => transport.kick(),
    diagnostics: () => transport.diagnostics(),
    _emitDiagnostic: (event, payload) => void transport.emit(event, payload),
    on: (e, h) => transport.on(e, h),
    off: (e, h) => transport.off(e, h),
    disconnect: () => transport.disconnect(),
    reconnect: () => transport.reconnect(),
    bind: (model) => model.bind(adapter),
    dispose: () => transport.dispose(),
  };

  return client;
}

/** Runs `operation` on a socket of its own and always closes it: for one task in the background. */
export async function withIsolatedClient<T>(
  config: ClientConfig,
  operation: (client: ParcaeClient) => Promise<T>,
): Promise<T> {
  const client = createClient(config);
  try {
    return await operation(client);
  } finally {
    client.dispose();
  }
}
