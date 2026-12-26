/**
 * Better Auth's session, as Parcae asks for it.
 *
 * ```tsx
 * // At module level, so the first read starts before React renders.
 * const auth = betterAuth({ baseUrl: process.env.NEXT_PUBLIC_API_URL });
 *
 * <ParcaeProvider url={baseUrl} auth={auth}>
 * ```
 *
 * Better Auth's `session` atom owns the session. Once watched it reads `/get-session`, and reads it
 * again after every call that changes it, on focus, back online, and when another tab says so. The
 * adapter watches it for its whole life, so Parcae and the app's `useSession` share one read.
 */

import { createAuthClient } from 'better-auth/react';
import type { AuthClientAdapter } from '@parcae/sdk';

type Client = ReturnType<typeof createAuthClient>;

interface Session {
  data: { session?: { token?: string | null } | null } | null;
  error?: { status?: number } | null;
  isPending: boolean;
  refetch(): Promise<unknown>;
}

interface SessionAtom {
  get(): Session;
  listen(listener: (value: Session) => void): () => void;
}

export interface BetterAuthOptions {
  /** The API. Without it the first read waits for `ParcaeProvider` to mount. */
  baseUrl?: string;
  /**
   * The app's own Better Auth client, with its own base URL. Pass it when the app signs people in or
   * out itself: each client has its own `session` atom, and the adapter hears only the one it watches.
   */
  client?: Client;
}

const tokenOf = ({ data }: Session): string | null => data?.session?.token ?? null;

/** A read that failed before any landed does not say that nobody is signed in. A 401 does. */
const isUnknown = ({ data, error }: Session): boolean => !data && !!error && error.status !== 401;

function settled(atom: SessionAtom): Promise<Session> {
  const now = atom.get();
  if (!now.isPending) return Promise.resolve(now);
  return new Promise((resolve) => {
    const stop = atom.listen((value) => {
      if (value.isPending) return;
      stop();
      resolve(value);
    });
  });
}

export function betterAuth({ baseUrl, client }: BetterAuthOptions = {}): AuthClientAdapter {
  let session: SessionAtom | null = null;
  /** Undefined until the session is known, so the first read reports no change. */
  let lastToken: string | null | undefined;
  const callbacks = new Set<(token: string | null) => void>();

  const start = (url?: string): void => {
    if (!client && url) client = createAuthClient({ baseURL: url, basePath: '/v1/auth' });
    // A server render has no session, and a watched atom would start Better Auth's timers there.
    if (!client || session || typeof window === 'undefined') return;
    // boundary: Better Auth types `$store.atoms` as a loose record.
    session = (client.$store.atoms as unknown as { session: SessionAtom }).session;
    const now = session.get();
    if (!now.isPending && !isUnknown(now)) lastToken = tokenOf(now);
    session.listen((value) => {
      if (value.isPending || isUnknown(value)) return;
      const token = tokenOf(value);
      if (token === lastToken) return;
      const isFirst = lastToken === undefined;
      lastToken = token;
      if (!isFirst) for (const callback of [...callbacks]) callback(token);
    });
  };

  start(baseUrl);

  return {
    init: start,

    /** Throws when the session cannot be read, and the client says hello again later. */
    async getToken() {
      if (!session) return null;
      let now = await settled(session);
      if (isUnknown(now)) {
        await now.refetch();
        now = await settled(session);
      }
      if (isUnknown(now)) throw new Error('Cannot read the session', { cause: now.error });
      return tokenOf(now);
    },

    onChange(callback) {
      callbacks.add(callback);
      return () => {
        callbacks.delete(callback);
      };
    },
  };
}
