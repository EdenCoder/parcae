/**
 * @parcae/backend — Auth Adapter Interface
 *
 * Auth is pluggable. The framework doesn't care HOW you authenticate —
 * it only needs to know WHO is making the request.
 *
 * Auth adapters implement this interface. The framework provides:
 * - @parcae/auth-betterauth — Better Auth (self-hosted, same Postgres)
 * - @parcae/auth-clerk — Clerk (external, proxied to local User model)
 *
 * The User Model is always a real, managed Parcae Model.
 * Auth adapters resolve identity and sync user data into it.
 */

import type { ModelConstructor } from "@parcae/model";
import type { BackendAdapter } from "./adapters/model";
import type { Config } from "./config";

// ─── AuthAdapter Interface ───────────────────────────────────────────────────

export interface AuthAdapter {
  /**
   * Called once at startup after the database and adapter are ready.
   *
   * Use this to:
   * - Configure the auth provider against the database
   * - Register webhook routes or sync hooks
   * - Run any provider-specific migrations (sessions, accounts, etc.)
   */
  setup(ctx: AuthSetupContext): Promise<void>;

  /** Release resources owned by the adapter. */
  close?(): Promise<void> | void;

  /**
   * The session of an HTTP request, set on `req.session`: null when nobody is
   * signed in. Throw when the provider cannot tell, for example with its
   * database down; the request then fails instead of running signed out.
   */
  resolveRequest(req: any): Promise<AuthSession | null>;

  /** The same for the token of a socket's `hello`. A throw ends the connection, and the client tries again. */
  resolveToken(token: string): Promise<AuthSession | null>;

  /**
   * Optional: HTTP routes the auth provider needs mounted.
   *
   * Better Auth: { basePath: "/v1/auth", handler: auth.handler }
   * Clerk: { basePath: "/webhooks/clerk", handler: webhookHandler } or null
   */
  routes?: {
    basePath: string;
    handler: (req: any, res: any) => Promise<void> | void;
  } | null;
}

// ─── Supporting Types ────────────────────────────────────────────────────────

export interface AuthSession {
  /** The authenticated user. `id` maps to the User Model's ID. */
  user: { id: string; [key: string]: any };
  /** Optional: raw session/token data from the provider. */
  [key: string]: any;
}

export interface AuthSetupContext {
  /**
   * The User model class, if one is registered with `static type = "user"`.
   * Auth adapters use this to determine the table name and schema.
   */
  userModel: ModelConstructor | null;

  /** The BackendAdapter — for database operations. */
  adapter: BackendAdapter;

  /** Parsed and validated environment config. */
  config: Config;

  /**
   * Knex write instance — for auth providers that need direct DB access.
   * Better Auth uses this to share Parcae's database connection.
   */
  db: any;

  /**
   * When true, the auth adapter should run its own table migrations
   * (e.g. Better Auth's runMigrations()) to create auth tables like
   * users, sessions, accounts, verifications.
   *
   * Set via `ENSURE_SCHEMA=true` at boot.
   */
  ensureSchema?: boolean;
}
