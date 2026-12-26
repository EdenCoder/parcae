/** createApp(): starts and stops a Parcae backend. */

import { resolve } from "node:path";
import knex, { type Knex } from "knex";
import pluralize from "pluralize";
import { Model } from "@parcae/model";
import type { ModelConstructor, SchemaDefinition } from "@parcae/model";
import { discoverMigrations } from "./adapters/migration-discovery";
import { runMigrations } from "./adapters/migrations";
import { BackendAdapter } from "./adapters/model";
import { registerModelRoutes } from "./adapters/routes";
import type { AuthAdapter, AuthSession } from "./auth";
import { parseConfig, resolveRuntimeFlags } from "./config";
import { discoverModels, importModules, normalizeModels } from "./discovery";
import { json } from "./helpers";
import { log } from "./logger";
import { getCrons } from "./routing/cron";
import { getHooks } from "./routing/hook";
import { getJobs } from "./routing/job";
import { getRoutes, wrapHttpHandler, type Middleware } from "./routing/route";
import { generateSchemas } from "./schema/generate";
import { createServer_, listenServer } from "./server";
import { ChangeBus } from "./services/change-bus";
import {
  _clearServices,
  _setIo,
  _setRuntimeFlags,
  _setServices,
  runWithRequestContext,
} from "./services/context";
import { createIdempotencyMiddleware } from "./services/idempotency";
import { PubSub } from "./services/pubsub";
import { QueueService } from "./services/queue";
import { RefLoader } from "./services/ref-loader";
import { QuerySubscriptionManager } from "./services/subscriptions";
import { shutdownResources, type ShutdownResources } from "./shutdown";
import { serveSocket } from "./socket";
import { startCrons, startWorkers } from "./workers";

// ─── Configuration ───────────────────────────────────────────────────────────

export interface AppConfig {
  /** Model classes, or the directory that holds them. */
  models: ModelConstructor[] | string;
  /** Directories whose files register themselves at import: `route.*`, `hook.*`, `job()`, `cron()`. */
  controllers?: string;
  hooks?: string;
  jobs?: string;
  crons?: string;
  /** Directory of `migration()` files. They run by name, before `ensureAllTables()`. */
  migrations?: string;
  /** Authentication adapter. Omit it to run without auth. */
  auth?: AuthAdapter;
  /** App-wide middleware, for HTTP and socket calls alike. It runs with the session known, before every route. */
  middleware?: Middleware[];
  /** API version prefix. Default: "v1" */
  version?: string;
  /** Project root directory. Default: process.cwd() */
  root?: string;
  /**
   * The models package, with its tsconfig.json, absolute or relative to `root`. Without it the
   * usual monorepo locations are tried.
   */
  modelsPath?: string;
  /**
   * Runs for each signed-in request, before its route. To refuse the request, write the response
   * before returning, or throw. What a returned promise does is not waited for.
   */
  onAuthenticatedRequest?: (req: any, session: AuthSession, res: any) => void | Promise<void>;
  /**
   * How many live queries one socket may hold. Default 500; `PARCAE_MAX_SUBSCRIPTIONS_PER_SOCKET`
   * overrides it. The client keeps a query warm for a while after its last reader leaves.
   */
  maxSubscriptionsPerSocket?: number;
  /** The highest `limit` a client query may ask for. Default 10,000. */
  maxClientQueryLimit?: number;
  /**
   * Runs on each server after a write to a model's table commits, whoever wrote it. It gets the
   * model's type, or null after the change listener reconnects: any model may have changed.
   */
  onModelChange?: (type: string | null) => void;
}

export interface ParcaeApp {
  /** Start the server. */
  start(options?: { port?: number }): Promise<void>;
  /** Stop the server gracefully. */
  stop(): Promise<void>;
  /** Resolved model schemas. Available after start(). */
  schemas: Map<string, SchemaDefinition>;
  /** Loaded model constructors. Available after start(). */
  models: ModelConstructor[];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Preserve the declared type when mapping its pluralized table back. */
export function indexModelTypesByTable(
  models: readonly ModelConstructor[],
): Map<string, string> {
  const result = new Map<string, string>();
  for (const modelClass of models) {
    const table = pluralize(modelClass.type);
    const existing = result.get(table);
    if (existing && existing !== modelClass.type) {
      throw new Error(
        `Model types "${existing}" and "${modelClass.type}" map to the same table "${table}"`,
      );
    }
    result.set(table, modelClass.type);
  }
  return result;
}

export function mountAuthRoutes(
  app: { all(path: string, handler: Middleware): unknown },
  routes: NonNullable<AuthAdapter["routes"]>,
): void {
  const basePath = routes.basePath.replace(/\/+$/, "") || "/";
  const handler = wrapHttpHandler(routes.handler);
  app.all(basePath, handler);
  app.all(basePath === "/" ? "/*" : `${basePath}/*`, handler);
}

function connect(url: string, max: number): Knex {
  const db = knex({
    client: "pg",
    connection: url,
    compileSqlOnError: false,
    pool: { min: 2, max },
  });
  // Knex puts the whole query before PostgreSQL's own message.
  db.on("query-error", (error: Error, query: { sql: string }) => {
    const prefix = `${query.sql} - `;
    if (error.message.startsWith(prefix)) error.message = error.message.slice(prefix.length);
  });
  return db;
}

const APP_START_CLAIM = Symbol.for("@parcae/backend/app-start-claimed");

function claimApplication(): void {
  const globals = globalThis as typeof globalThis & Record<PropertyKey, unknown>;
  if (globals[APP_START_CLAIM]) {
    throw new Error(
      "A Parcae application has already started in this process; app startup is one-shot",
    );
  }
  globals[APP_START_CLAIM] = true;
}

// ─── createApp ───────────────────────────────────────────────────────────────

export function createApp(config: AppConfig): ParcaeApp {
  const version = config.version ?? "v1";
  const projectRoot = resolve(config.root ?? process.cwd());

  let schemas = new Map<string, SchemaDefinition>();
  let models: ModelConstructor[] = [];
  let resources: ShutdownResources = {};
  let state: "idle" | "starting" | "started" | "stopping" | "stopped" | "failed" = "idle";
  let transition = Promise.resolve();

  const serialize = (operation: () => Promise<void>): Promise<void> => {
    const run = transition.then(operation);
    transition = run.catch(() => {});
    return run;
  };

  const release = async () => {
    await shutdownResources(resources);
    resources = {};
    _clearServices();
  };

  /** Whatever this opens goes on `resources` at once, so a failed start closes it. */
  async function boot(port?: number): Promise<void> {
    const env = parseConfig(process.env, projectRoot);
    const flags = resolveRuntimeFlags(env);
    _setRuntimeFlags(flags);
    const jobsLabel = typeof flags.jobs === "boolean" ? flags.jobs : [...flags.jobs].join(",");
    log.info(`Starting — server=${flags.server} hooks=${flags.hooks} jobs=${jobsLabel}`);

    // ── Models and their schemas ───────────────────────────────────
    models = normalizeModels(
      typeof config.models === "string" ? await discoverModels(config.models) : config.models,
    );
    log.info(`Found ${models.length} model(s): ${models.map((model) => model.type).join(", ")}`);
    const resolved = await generateSchemas(models, { projectRoot, modelsPath: config.modelsPath });
    schemas = resolved.schemas;
    log.info(`Schemas ${resolved.cached ? "read from the cache" : "resolved"}`);
    if (config.migrations) await discoverMigrations(config.migrations);

    // ── Postgres and Redis ─────────────────────────────────────────
    const writeDb = (resources.writeDb = connect(env.DATABASE_URL, env.DB_POOL_MAX));
    const readDb = (resources.readDb = env.DATABASE_READ_URL
      ? connect(env.DATABASE_READ_URL, env.DB_POOL_MAX)
      : writeDb);
    const pubsub = (resources.pubsub = new PubSub({ url: env.REDIS_URL }));
    await pubsub.building;
    const queue = (resources.queue = new QueueService({
      url: env.REDIS_URL,
      name: env.JOB_QUEUE_NAME,
    }));
    _setServices(queue, pubsub);
    log.info(
      env.REDIS_URL
        ? "Redis connected"
        : "No REDIS_URL: locks and events stay in this process, and no job runs",
    );

    const adapter = new BackendAdapter({
      read: readDb,
      write: writeDb,
      maxClientQueryLimit: config.maxClientQueryLimit,
    });
    adapter.registerModels(models);
    Model.use(adapter);
    await adapter.detectEngine();

    // ── Schema: auth's own tables, then migrations, then what the models add ──
    const ensureSchema = process.env.ENSURE_SCHEMA === "true";
    const auth = config.auth ?? null;
    if (auth) {
      resources.auth = auth;
      const userModel = models.find((model) => model.type === "user") ?? null;
      await auth.setup({ userModel, adapter, config: env, db: writeDb, ensureSchema });
      log.info("Auth enabled");
    }
    if (ensureSchema) {
      // A rename must come first, or the additive pass makes an empty table beside the old one.
      await runMigrations(adapter, {
        allowChecksumDrift: process.env.PARCAE_ALLOW_CHECKSUM_DRIFT === "true",
      });
      await adapter.ensureAllTables(models);
      log.info("Database schema ensured");
    }
    // A deploy runs the schema step alone and waits for its exit code.
    if (process.env.SCHEMA_ONLY === "true") {
      if (!ensureSchema) throw new Error("SCHEMA_ONLY=true requires ENSURE_SCHEMA=true");
      log.info("Schema ensured; exiting (SCHEMA_ONLY)");
      await shutdownResources(resources);
      process.exit(0);
    }

    // ── Server and live queries ────────────────────────────────────
    const timed = Boolean(process.env.PARCAE_DURATIONS);
    const server = createServer_({ config: env, timed });
    const { polka, io } = server;
    resources.io = io;
    resources.httpServer = server.httpServer;
    _setIo(io);

    const subscriptions = new QuerySubscriptionManager(
      adapter,
      // Every process keeps its own queries and sends to its own sockets.
      (channel, envelope) => io.local.to(channel).emit(channel, envelope),
      {
        reevalConcurrency: env.PARCAE_REEVAL_CONCURRENCY,
        maxSubscriptionsPerSocket:
          env.PARCAE_MAX_SUBSCRIPTIONS_PER_SOCKET ?? config.maxSubscriptionsPerSocket,
      },
    );
    adapter.subscriptions = subscriptions;

    if (flags.server) {
      if (!ensureSchema) await adapter.verifyChangeTriggers(models);
      const typesByTable = indexModelTypesByTable(models);
      const changeBus = (resources.changeBus = new ChangeBus({
        url: env.DATABASE_URL,
        listenUrl: env.DATABASE_LISTEN_URL,
      }));
      changeBus.on((change) => {
        const type = typesByTable.get(change.table);
        if (!type) return;
        subscriptions.onModelChange(type, change);
        config.onModelChange?.(type);
      });
      changeBus.onReconnect(() => {
        subscriptions.refreshAll();
        config.onModelChange?.(null);
      });
      await changeBus.start();
    }

    // ── Middleware ─────────────────────────────────────────────────
    if (auth) {
      if (auth.routes) mountAuthRoutes(polka, auth.routes);
      polka.use(
        wrapHttpHandler(async (req: any, _res: any, next: any) => {
          // A socket call carries the session of its socket.
          if (!req._socketRpc) req.session = await auth.resolveRequest(req);
          next();
        }),
      );
    }
    polka.use((req: any, _res: any, next: any) => {
      const refLoader = new RefLoader((type, ids) => adapter.batchFindByType(type, ids));
      runWithRequestContext({ user: req.session?.user ?? null, refLoader }, () => next());
    });
    for (const middleware of config.middleware ?? []) polka.use(wrapHttpHandler(middleware));

    const { onAuthenticatedRequest } = config;
    if (onAuthenticatedRequest) {
      polka.use(
        wrapHttpHandler((req: any, res: any, next: any) => {
          if (req.session?.user) {
            const result = onAuthenticatedRequest(req, req.session, res);
            result?.catch((err) => log.warn("[onAuthenticatedRequest] failed:", err));
            if (res.writableEnded) return;
          }
          next();
        }),
      );
    }
    // After the app's middleware, so only the write itself is remembered under its key.
    polka.use(wrapHttpHandler(createIdempotencyMiddleware(pubsub)));

    // ── Routes, hooks, jobs and crons ──────────────────────────────
    polka.get(`/${version}/health`, (_req: any, res: any) =>
      json(res, 200, { status: "ok", uptime: process.uptime(), models: models.length, version }),
    );
    const crudCount = flags.server ? registerModelRoutes(models, adapter, version) : 0;
    // Every process imports every file; the flags decide what each then serves and runs.
    let files = 0;
    for (const dir of [config.controllers, config.hooks, config.jobs, config.crons]) {
      if (dir) files += await importModules(dir);
    }
    log.info(`Imported ${files} file(s)`);

    const routes = getRoutes();
    if (flags.server) {
      for (const entry of routes) {
        // Polka matches the pattern but never puts it on the request.
        const stamp: Middleware = (req, _res, next) => {
          req.route = entry;
          next();
        };
        const handlers = [...(timed ? [stamp] : []), ...entry.middlewares, entry.handler];
        (polka as any).add(entry.method, entry.path, ...handlers);
      }
      io.on("connection", (socket) =>
        serveSocket(socket, {
          server,
          adapter,
          subscriptions,
          auth,
          resync: {
            maxEntries: env.PARCAE_MAX_RESYNC_QUERIES,
            concurrency: env.PARCAE_RESYNC_CONCURRENCY,
          },
        }),
      );
    }

    await startWorkers(queue, getJobs(), flags.jobs);
    resources.crons = startCrons(pubsub, getCrons(), flags.crons);

    // A worker listens too: its host has only the health route to tell that it lives.
    await listenServer(server.httpServer, port ?? env.PORT);
    log.success(
      `Ready on port ${port ?? env.PORT} — ${models.length} models, ` +
        `${flags.server ? `${routes.length} routes (${crudCount} auto-CRUD)` : "health route only"}, ` +
        `${getHooks().length} hooks, ${getJobs().length} jobs, ${getCrons().length} crons`,
    );
  }

  return {
    get schemas() {
      return schemas;
    },
    get models() {
      return models;
    },

    start: ({ port } = {}) =>
      serialize(async () => {
        if (state !== "idle") {
          throw new Error(`Cannot start Parcae app while lifecycle state is "${state}"`);
        }
        claimApplication();
        state = "starting";
        try {
          await boot(port);
          state = "started";
        } catch (err) {
          await release();
          state = "failed";
          throw err;
        }
      }),

    stop: () =>
      serialize(async () => {
        if (state !== "started") return;
        state = "stopping";
        log.info("Shutting down...");
        await release();
        state = "stopped";
        log.info("Shutdown complete");
      }),
  };
}
