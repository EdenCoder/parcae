/**
 * @parcae/backend
 *
 * TypeScript backend framework with auto-CRUD, realtime subscriptions,
 * and background jobs. Built on Polka, Socket.IO, Knex, and BullMQ.
 */

// App
export { createApp } from "./app";
export type { ParcaeApp, AppConfig } from "./app";

// Config
export { parseConfig } from "./config";
export type { Config, RuntimeFlags } from "./config";

// Adapters
export { BackendAdapter, jsonKeys, publicColumns } from "./adapters/model";
export type { BackendServices } from "./adapters/model";

// Services
export type { PubSub } from "./services/pubsub";
export { QueueService } from "./services/queue";
export type { QueueConfig } from "./services/queue";
export {
  getActiveTransactionFrame,
  runAfterCommitIfActive,
  setTransactionPrelude,
} from "./services/transactionContext";
export type {
  TransactionFrame,
  TransactionPrelude,
} from "./services/transactionContext";
export {
  enqueue,
  enqueueMany,
  lock,
  getQueue,
  getPubSub,
  getIo,
  getRuntimeFlags,
  isRequestContext,
} from "./services/context";

// Auth (adapter interface — see @parcae/auth-betterauth)
export type { AuthAdapter, AuthSession, AuthSetupContext } from "./auth";

// Schema
export { generateSchemas } from "./schema/generate";

// Routing
export { route, getRoutes, clearRoutes } from "./routing/route";
export type {
  RouteHandler,
  Middleware,
  RouteOptions,
  RouteEntry,
  SocketContext,
  SocketContextEmitter,
  SocketContextSocket,
  SocketContextServer,
  SocketHandler,
  SocketMiddleware,
  SocketEntry,
} from "./routing/route";

export { hook, getHooksFor, clearHooks } from "./routing/hook";
export type {
  HookTiming,
  HookAction,
  HookHandler,
  HookContext,
  HookOptions,
  HookEntry,
} from "./routing/hook";

export { job, getJobs, getJob } from "./routing/job";
export type {
  JobHandler,
  JobContext,
  JobOptions,
  JobEntry,
} from "./routing/job";

export { cron } from "./routing/cron";
export type {
  CronHandler,
  CronContext,
  CronOptions,
  CronEntry,
} from "./routing/cron";

export { migration } from "./routing/migration";
export type {
  Engine,
  MigrationContext,
  MigrationHandler,
  MigrationOptions,
  MigrationEntry,
} from "./routing/migration";

export { MIGRATIONS_TABLE } from "./adapters/migrations";
export { META_TABLE } from "./adapters/migration-meta";
export { discoverMigrations } from "./adapters/migration-discovery";

// Search
export { searchAll } from "./search";
export type { SearchResult, SearchAllOptions } from "./search";

// Response helpers
export {
  json,
  ok,
  error,
  unauthorized,
  forbidden,
  notFound,
  badRequest,
  ClientError,
} from "./helpers";

// Logger
export { log } from "./logger";

// Re-export model for convenience
export { Model } from "@parcae/model";
