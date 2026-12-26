"use client";

import { useSyncExternalStore } from "react";
import type { ConnectionStatus } from "../connection-machine";
import { useParcae } from "./context";

export interface UseConnectionResult {
  status: ConnectionStatus;
  isConnected: boolean;
  lastError: Error | null;
  lastConnectedAt: number | null;
}

/** Whether the wire is up. A sign-in does not render the component again. */
export function useConnection(): UseConnectionResult {
  const { connection } = useParcae();
  const read = () => connection.state;
  const { status, lastError, lastConnectedAt } = useSyncExternalStore(connection.subscribe, read, read);
  return { status, isConnected: status === "connected", lastError, lastConnectedAt };
}
