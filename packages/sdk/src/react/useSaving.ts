"use client";

import { useCallback, useSyncExternalStore } from "react";

/** Whether a save or a patch of `model` is on its way. */
export function useSaving(model: any): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!model) return () => {};
      model.on("__saving", onChange);
      return () => model.off("__saving", onChange);
    },
    [model],
  );
  const read = () => Boolean(model?.__savingCount);
  return useSyncExternalStore(subscribe, read, read);
}
