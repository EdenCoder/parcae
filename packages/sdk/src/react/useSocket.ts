"use client";

import { useMemo } from "react";
import { useParcae } from "./context";

export interface SocketHook {
  /** Emit a Socket.IO event to the server. */
  emit: (event: string, ...args: any[]) => void;
  /** Listen for a Socket.IO event. Returns an unsubscribe function. */
  on: (event: string, handler: (...args: any[]) => void) => () => void;
  /** Remove a specific listener for a Socket.IO event. */
  off: (event: string, handler?: (...args: any[]) => void) => void;
}

/** Your own events, on the same signed-in connection. */
export function useSocket(): SocketHook {
  const client = useParcae();
  return useMemo(
    () => ({
      emit: (event: string, ...args: any[]) => client.send(event, ...args),
      on: (event: string, handler: (...args: any[]) => void) =>
        client.subscribe(event, handler),
      off: (event: string, handler?: (...args: any[]) => void) =>
        client.unsubscribe(event, handler),
    }),
    [client],
  );
}
