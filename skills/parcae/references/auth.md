# Authentication Reference

Auth in Parcae is pluggable. An adapter resolves an incoming request or socket
token to an `AuthSession`, and optionally mounts its own HTTP routes (OAuth
callbacks, webhooks). `@parcae/auth-betterauth` is the adapter that ships.

## AuthAdapter Interface

Source: `packages/backend/src/auth.ts`

```typescript
interface AuthAdapter {
  setup(ctx: AuthSetupContext): Promise<void>;
  close?(): Promise<void> | void;
  resolveRequest(req): Promise<AuthSession | null>;
  resolveToken(token): Promise<AuthSession | null>;
  routes?: { basePath: string; handler: (req, res) => void } | null;
}

interface AuthSetupContext {
  userModel: ModelConstructor | null; // The User model class, if one exists
  adapter: BackendAdapter;
  config: Config;
  db: any; // Knex write instance
  ensureSchema?: boolean;
}

interface AuthSession {
  user: { id: string; [key: string]: any };
  [key: string]: any;
}
```

Auth adapters run during `createApp()` startup. Adapters that own schema (Better
Auth) migrate their tables before Parcae's `ensureAllTables()` so Parcae can add
custom columns afterwards. `app.stop()` calls optional `auth.close()` before
destroying the Knex pools. Startup failures use the same teardown path.

### Session Resolution

1. HTTP: `resolveRequest(req)` reads `Authorization: Bearer <token>`.
2. Socket: `resolveToken(token)` is called on the socket `"hello"` handshake.
3. Both return an `AuthSession`, or `null` when nobody is signed in. When the adapter
   **cannot tell**, because its database or provider failed, it throws: HTTP answers 500 and a
   socket disconnects and tries again. Never turn such a failure into `null`, which signs people out.

---

## Better Auth (`@parcae/auth-betterauth`)

Source: `packages/auth-betterauth/src/index.ts`

Self-hosted auth that shares Parcae's Postgres database and uses your Parcae
`User` model as the Better Auth users table.

### Server Setup

```typescript
import { createApp } from "@parcae/backend";
import { betterAuth } from "@parcae/auth-betterauth";

const app = createApp({
  models: [User, Post],
  auth: betterAuth({
    providers: ["email", "google"], // "email" | "google" | "github"
    google: { clientId, clientSecret },
    github: { clientId, clientSecret },
  }),
});
```

`BetterAuthConfig`:

| Option           | Default       | Notes                                                       |
| ---------------- | ------------- | ----------------------------------------------------------- |
| `providers`      | `["email"]`   | Subset of `"email" \| "google" \| "github"`.                |
| `google`         | —             | `{ clientId, clientSecret }`; only used if in `providers`.  |
| `github`         | —             | `{ clientId, clientSecret }`; only used if in `providers`.  |
| `session`        | see below     | `{ expiresIn?, updateAge? }` in seconds.                    |
| `trustedOrigins` | `[]`          | Merged with `TRUSTED_ORIGINS` env + `http://localhost:*`.   |
| `basePath`       | `"/v1/auth"`  | Auth route prefix.                                          |
| `baseURL`        | auto          | OAuth callback base; see below.                             |

### AUTH_SECRET is required

`setup()` reads `config.AUTH_SECRET` and **throws at startup if it is unset**:

```
[parcae/auth-betterauth] AUTH_SECRET is required when auth is enabled.
```

There is no fallback or generated default — set `AUTH_SECRET` in the environment
before booting an app with Better Auth.

### Environment used at setup

- `AUTH_SECRET` — required (hard throw).
- `baseURL` resolution (for OAuth callbacks): `config.baseURL` → `BACKEND_URL`
  → `http://localhost:${PORT}`.
- `DATABASE_URL` — drives the `pg.Pool` Better Auth uses (shares Parcae's DB).
- `TRUSTED_ORIGINS` — comma-separated, merged into trusted origins.

### How It Works

- Creates its own tracked `pg.Pool` from `DATABASE_URL` (same database as
  Parcae), unless an app-owned `database` pool is supplied. `app.stop()` closes
  an adapter-owned pool and leaves an app-owned pool open.
- Points Better Auth's user table at `pluralize((userModel).type)` so it matches
  the table the `BackendAdapter` creates. It reads the model's **static `type`**,
  not the schema, so an irregular type lines up: `user` → `users`,
  `person` → `people`. Falls back to `"users"` if there is no user model.
- Infers Better Auth `additionalFields` from the user model's `__schema`,
  excluding the fields Better Auth manages itself: **`id`, `name`, `email`,
  `emailVerified`, `image`, `createdAt`, `updatedAt`**. Parcae column types map
  to Better Auth types (`boolean`→`boolean`, `integer`/`number`→`number`,
  `datetime`→`date`, else `string`); all inferred fields are `required: false`.
- Rejects `User.privateFields` containing any Better Auth-managed returned field:
  `id`, `name`, `email`, `emailVerified`, `image`, `createdAt`, or `updatedAt`.
  Better Auth cannot hide these built-ins.
- Uses Parcae's `generateId()` as Better Auth's `advanced.database.generateId`
  for ID consistency.
- Internal tables (created by Better Auth migrations): user table (e.g. `users`),
  `sessions`, `accounts` (account linking enabled), `verifications`. Migrations
  run only when `ensureSchema` is set, and run **before** Parcae's table sync.
- `bearer()` plugin enabled for token-based auth.
- Routes mounted at `basePath` (default `/v1/auth`); the handler adapts the
  Polka/Node request into a Web `Request` and delegates to `auth.handler`.
- Sessions: 30-day expiry (`60*60*24*30`), 24-hour `updateAge` refresh by default.

### Session Resolution

Both `resolveRequest` and `resolveToken` call Better Auth's
`auth.api.getSession`. `resolveRequest` forwards the incoming request headers;
`resolveToken` builds an `Authorization: Bearer <token>` header. Each returns
`{ user: session.user }`, or `null` when Better Auth refuses the token. A database error throws.

### User Model Convention

A model with `static type = "user"` becomes the Better Auth users table. Better
Auth manages its own fields; your extra fields are added as `additionalFields`:

```typescript
class User extends Model {
  static type = "user" as const;

  // Managed by Better Auth (excluded from additionalFields)
  name: string = "";
  email: string = "";
  emailVerified: boolean = false;
  image?: string;

  // Custom fields → inferred as Better Auth additionalFields
  bio: string = "";
  role: "user" | "admin" = "user";
}
```

### Client Setup

Source: `packages/auth-betterauth/src/client.ts`

```typescript
import { betterAuth } from "@parcae/auth-betterauth/client";
import { ParcaeProvider } from "@parcae/sdk/react";

const auth = betterAuth({ baseUrl: process.env.NEXT_PUBLIC_API_URL });

<ParcaeProvider url={baseUrl} auth={auth}>
  <App />
</ParcaeProvider>;
```

- **`baseUrl?`**: the API. The first session read then starts when the module loads. Without it the
  read waits for `ParcaeProvider`.
- **`client?`**: the app's own `createAuthClient()`. Pass it when the app signs people in or out
  itself: each client has its own `session` atom, and the adapter hears only the one it watches.

The adapter watches that atom, which Better Auth reads again after each call that changes the
session, on focus, back online, and when another tab says so. `onChange` runs only when the token
changed. When the first read fails, `getToken()` reads once more and then throws, so a server that
restarts signs nobody out.
