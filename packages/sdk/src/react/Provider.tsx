"use client";

import React, { useEffect, useRef, useState } from "react";
import { Model } from "@parcae/model";
import { createClient } from "../client";
import type { ParcaeClient, ClientConfig } from "../client";
import type { AuthClientAdapter } from "../auth-adapter";
import { ParcaeContext } from "./context";
import { _onResyncRequired, purgeCacheForUser } from "./useQuery";
import { _authorizationClaims, _differingClaimNames } from "../token-claims";
import { log } from "../log";

export interface ParcaeProviderProps {
  /** Pre-created client instance. */
  client?: ParcaeClient;
  /** Backend URL. */
  url?: string;
  /** Auth adapter — handles session resolution internally. */
  auth?: AuthClientAdapter;
  version?: string;
  /**
   * Give every Model class this client's adapter, so `Project.create(…)` works anywhere in the tree.
   * The first provider wins. `false` for an app with more than one client. Default `true`.
   */
  bindAdapter?: boolean;
  /** socket.io transports. Default `["websocket"]`; `["polling"]` where there is no WebSocket. */
  transports?: ("websocket" | "polling")[];
  /** Headers of the socket handshake; a browser sends none. A new object each render makes a new client. */
  extraHeaders?: Record<string, string>;
  /** See `SocketTransportConfig`. */
  watchdogStaleMs?: number;
  children: React.ReactNode;
  onReady?: (client: ParcaeClient) => void;
  onError?: (error: Error) => void;
}

const noopToken = async () => null;
const readyClients = new WeakSet<ParcaeClient>();

interface ClientProviderProps extends ParcaeProviderProps {
  client: ParcaeClient;
}

const ClientProvider: React.FC<ClientProviderProps> = ({
  client,
  url,
  auth,
  bindAdapter = true,
  children,
  onReady,
  onError,
}) => {
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // The first provider that mounts gives every Model class its adapter.
  useEffect(() => {
    if (!bindAdapter || Model.hasAdapter()) return;
    Model.use(client.adapter);
  }, [bindAdapter, client]);

  useEffect(() => {
    let lastUserId: string | null = client.session.state.userId;
    let lastStatus = client.session.state.status;

    // Fire onReady the first time the session leaves "pending".
    const fireReady = () => {
      if (readyClients.has(client)) return;
      if (client.session.state.status === "pending") return;
      const onClientReady = onReadyRef.current;
      if (!onClientReady) return;
      readyClients.add(client);
      try {
        onClientReady(client);
      } catch (err: any) {
        log.warn("onReady threw:", err?.message);
      }
    };

    const unsubSession = client.session.subscribe(() => {
      const nowUserId = client.session.state.userId;
      const nowStatus = client.session.state.status;
      if (
        lastStatus !== "pending" &&
        (nowUserId !== lastUserId || nowStatus !== lastStatus)
      ) {
        purgeCacheForUser(client, lastUserId, nowUserId);
      }
      lastUserId = nowUserId;
      lastStatus = nowStatus;
      fireReady();
    });
    fireReady();

    return () => {
      unsubSession();
    };
  }, [client]);

  useEffect(() => {
    if (!auth) return;
    auth.init(url || "");
    return auth.onChange((token) => {
      if (token !== null) {
        // The server already checked a token with these claims, so a new one changes nothing now, and
        // the next `hello` reads it. Compare with the token the server confirmed: a fresher one can
        // carry a change that the server has not seen.
        if (client.session.state.status === "authenticated") {
          const confirmed = _authorizationClaims(client._lastConfirmedToken?.() ?? "");
          const next = _authorizationClaims(token);
          if (confirmed && next) {
            const changed = _differingClaimNames(confirmed, next);
            if (!changed.length) return;
            log.debug(`rotation: claims changed (${changed.join(",")}), reconciling`);
          }
        }
        client.refreshSession().catch(() => {});
        return;
      }
      // Only a signed-in session can sign out: a terminated one never reads again.
      if (client.session.state.status !== "authenticated") return;
      client.terminateSession().catch(() => {});
    });
  }, [auth, client, url]);

  useEffect(() => {
    const onResync = () => _onResyncRequired(client);
    client.on("resync-required", onResync);
    return () => {
      client.off("resync-required", onResync);
    };
  }, [client]);

  useEffect(() => {
    const onErr = (err: Error) => onErrorRef.current?.(err);
    client.on("error", onErr);
    return () => {
      client.off("error", onErr);
    };
  }, [client]);

  return (
    <ParcaeContext.Provider value={client}>{children}</ParcaeContext.Provider>
  );
};

const OwnedProvider: React.FC<Omit<ParcaeProviderProps, "client">> = ({
  url,
  auth,
  version = "v1",
  transports,
  extraHeaders,
  watchdogStaleMs,
  ...props
}) => {
  const [client, setClient] = useState<ParcaeClient | null>(null);

  useEffect(() => {
    if (!url) return;
    const getToken: ClientConfig["getToken"] = auth
      ? async () => {
          auth.init(url);
          return await auth.getToken();
        }
      : noopToken;
    const owned = createClient({
      url,
      version,
      getToken,
      transports,
      extraHeaders,
      watchdogStaleMs,
    });
    setClient(owned);
    return () => owned.dispose();
  }, [url, version, auth, transports, extraHeaders, watchdogStaleMs]);

  if (!client) return null;
  return <ClientProvider {...props} url={url} auth={auth} client={client} />;
};

export const ParcaeProvider: React.FC<ParcaeProviderProps> = (props) => {
  if (props.client) return <ClientProvider {...props} client={props.client} />;
  if (!props.url) {
    throw new Error(
      "ParcaeProvider requires either a `client` or `url` prop",
    );
  }
  return <OwnedProvider {...props} />;
};
