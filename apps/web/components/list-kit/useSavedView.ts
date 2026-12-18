"use client";

import * as React from "react";
import type { PreferenceKey } from "@routeflow/types";
import { usePreferences, useSavePreferences } from "@/lib/api/users";

// W-2344: a page's grid/list/table toggle remembers the person's last pick (per user, per tenant, on the
// server, like the page size). Unset or an unknown stored value reads as `fallback`. `ready` is false until
// the preferences answered (or failed), so the page never shows the wrong view first.
export function useSavedView<T extends string>(
  key: PreferenceKey,
  allowed: readonly T[],
  fallback: T,
) {
  const prefs = usePreferences();
  const { mutate } = useSavePreferences();
  const [picked, setPicked] = React.useState<T | null>(null);
  const saved = prefs.data?.[key] as T | undefined;
  const view = picked ?? (saved && allowed.includes(saved) ? saved : fallback);
  const setView = React.useCallback(
    (next: T) => {
      setPicked(next);
      mutate({ [key]: next });
    },
    [key, mutate],
  );
  // Shows a view for this visit only (Quick Edit forces the table) without saving it.
  const showView = React.useCallback((next: T) => setPicked(next), []);
  return { view, setView, showView, ready: picked !== null || !prefs.isPending };
}
