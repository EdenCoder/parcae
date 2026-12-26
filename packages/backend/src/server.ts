/**
 * @parcae/backend — HTTP + WebSocket Server
 *
 * Polka (Express-compatible) for HTTP, Socket.IO for WebSocket.
 * Both share the same route registry via Trouter.
 */

import { createServer } from "node:http";
import polka from "polka";
import { Server as SocketServer } from "socket.io";
import bodyParser, { type OptionsJson } from "body-parser";
import type { Config } from "./config";
import { timeRequest } from "./durations";
import { ClientError, error, respondWithError } from "./helpers";
import { log } from "./logger";

export interface ServerContext {
  polka: ReturnType<typeof polka>;
  io: SocketServer;
  httpServer: ReturnType<typeof createServer>;
}

export interface ServerOptions {
  config: Config;
  timed?: boolean;
}

/**
 * JSON body-parser options for every app this factory builds. Exported so the
 * regression test exercises the real configuration instead of a copy that can
 * silently drift away from it.
 */
export const JSON_BODY_PARSER_OPTIONS: OptionsJson = {
  limit: "50mb",
  // Webhook senders routinely use an RFC 6839 structured suffix instead of
  // plain application/json: LiveKit posts application/webhook+json.
  // body-parser's default matches application/json exactly, so without this
  // those requests skip the parser, arrive with an empty body and an unset
  // rawBody, and every signature check fails closed.
  type: ["application/json", "application/*+json"],
  // Stash the unparsed body so webhook handlers can verify HMAC signatures
  // (Stripe, GitHub, Svix, etc.) against the exact bytes the sender signed.
  // body-parser discards the raw stream once it parses, and a re-serialised
  // object is not byte-identical to the original, so verification needs the
  // buffer captured here.
  verify: (req, _res, buf) => {
    (req as unknown as { rawBody?: Buffer }).rawBody = buf;
  },
};

/** Creates the HTTP and WebSocket server; the caller makes it listen. */
export function createServer_(options: ServerOptions): ServerContext {
  const { config, timed } = options;

  // Parse trusted origins
  const trustedOrigins = config.TRUSTED_ORIGINS
    ? config.TRUSTED_ORIGINS.split(",").map((o) => o.trim())
    : ["http://localhost:*", "https://localhost:*"];

  // Create Polka app with body parsing + query string parsing
  const app = polka({
    onError: (err: unknown, req: any, res: any) => {
      if (res.writableEnded || res.finished) return;
      if (!(err instanceof ClientError)) log.error("[http] request failed:", req.method, req.url, err);
      respondWithError(res, err);
    },
    onNoMatch: (req: any, res: any) => {
      log.warn("[http] no route:", req.method, req.url);
      error(res, 404, "Not found");
    },
  });
  // First, so HTTP and socket calls are timed from the same point.
  if (timed) app.use(timeRequest);
  app.use(bodyParser.json(JSON_BODY_PARSER_OPTIONS));
  app.use(bodyParser.urlencoded({ extended: true }));

  // Polka reads the query from the URL. A GET over a socket sends the rest of it as an object.
  app.use((req: any, _res: any, next: any) => {
    if (req._socketQuery) req.query = { ...req.query, ...req._socketQuery };
    next();
  });

  // CORS middleware
  app.use((req: any, res: any, next: any) => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, trustedOrigins)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      );
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization",
      );
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    next();
  });

  // Create HTTP server from Polka's handler
  const httpServer = createServer(app.handler as any);

  // Create Socket.IO server
  const io = new SocketServer(httpServer, {
    path: "/ws",
    cors: {
      origin: (origin, callback) => {
        if (!origin || isOriginAllowed(origin, trustedOrigins)) {
          callback(null, true);
        } else {
          callback(new Error("Not allowed by CORS"));
        }
      },
      credentials: true,
    },
    maxHttpBufferSize: 50e6, // 50 MB
    pingTimeout: 60000,
    pingInterval: 25000,
    // Frames over 1 KB, plain RPC answers among them, are compressed natively.
    perMessageDeflate: true,
  });

  return { polka: app, io, httpServer };
}

/** Start listening and reject startup on bind/runtime listen errors. */
export function listenServer(
  server: ReturnType<typeof createServer>,
  port: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      server.off("error", handleError);
      server.off("listening", handleListening);
    };
    const handleError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const handleListening = () => {
      cleanup();
      resolve();
    };

    server.once("error", handleError);
    server.once("listening", handleListening);
    try {
      server.listen(port);
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}

/**
 * Check if an origin matches any of the allowed patterns.
 * Supports wildcard matching (e.g. "http://localhost:*").
 */
function isOriginAllowed(origin: string, allowed: string[]): boolean {
  for (const pattern of allowed) {
    if (pattern === origin) return true;
    if (pattern.includes("*")) {
      const regex = new RegExp(
        "^" +
          pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") +
          "$",
      );
      if (regex.test(origin)) return true;
    }
  }
  return false;
}
