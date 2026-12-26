import { gzipSync } from "node:zlib";
import { compress } from "compress-json";

/**
 * Minimal Socket.IO target abstraction. Real `socket.io` `Socket`
 * instances implement this; tests can pass a mock with a `vi.fn()`.
 */
// biome-ignore lint/suspicious/noExplicitAny: socket.io Socket payload is unknown
export interface SocketEmitter {
  emit(event: string, payload: any): unknown;
  /** A client that connects with `answers=json` reads an answer as a plain object. */
  handshake?: { query?: Record<string, unknown> };
}

/**
 * Construct the fake `res` object used to bridge Socket.IO RPC frames
 * through Polka's HTTP middleware chain.
 *
 * Polka middleware (and the `onAuthenticatedRequest` hook) inspects
 * `res.writableEnded` to decide whether to short-circuit. We mirror
 * that contract here so a step-up gate that calls `error(res, 403, …)`
 * actually halts dispatch instead of being silently overwritten by
 * the route handler that runs next. Both `writeHead` and `end` are
 * idempotent — a late write from a downstream handler can't clobber
 * the first response.
 *
 * Exported as a standalone factory so the contract is unit-testable
 * without spinning up a server.
 */
// biome-ignore lint/suspicious/noExplicitAny: returns a minimal Node res shape
export function createSocketFakeRes(
  socket: SocketEmitter,
  requestId: string,
  isSessionCurrent: () => boolean = () => true,
): any {
  // Store builds from before plain answers read only gzipped compress-json.
  const plain = socket.handshake?.query?.answers === "json";
  return {
    statusCode: 200,
    writableEnded: false,
    // biome-ignore lint/suspicious/noExplicitAny: Node res shape
    writeHead(code: number, _headers?: any) {
      if (this.writableEnded) return this;
      this.statusCode = code;
      return this;
    },
    setHeader() {
      return this;
    },
    end(body?: string) {
      let answer: unknown = null;
      if (body) {
        try {
          answer = JSON.parse(body);
        } catch {
          answer = body;
        }
      }
      send(this, answer);
    },
    /** `end` for a body that is not text yet. */
    answer(body: unknown) {
      send(this, body);
    },
  };

  function send(res: { statusCode: number; writableEnded: boolean }, body: unknown): void {
    if (res.writableEnded) return;
    res.writableEnded = true;
    // A response computed under a prior session must never reach the
    // socket after an auth boundary; the state flip above still lets
    // middleware short-circuit checks observe a finished response.
    if (!isSessionCurrent()) return;
    const failed =
      res.statusCode >= 400 && body && typeof body === "object" && !Array.isArray(body);
    const answer = failed
      ? { ...body, status: res.statusCode }
      : (body ?? { result: null, success: true });
    // A plain answer rides Socket.IO's own JSON, which the WebSocket compresses.
    socket.emit(
      requestId,
      plain ? answer : gzipSync(JSON.stringify(compress(JSON.parse(JSON.stringify(answer))))),
    );
  }
}
