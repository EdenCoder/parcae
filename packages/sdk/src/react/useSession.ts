"use client";

import { useSyncExternalStore } from "react";
import type { SessionStatus } from "../session-machine";
import { useParcae } from "./context";

export interface UseSessionResult {
  status: SessionStatus;
  userId: string | null;
}

/** Who the user is. A dropped connection does not render the component again. */
export function useSession(): UseSessionResult {
  const { session } = useParcae();
  const read = () => session.state;
  const { status, userId } = useSyncExternalStore(session.subscribe, read, read);
  return { status, userId };
}
