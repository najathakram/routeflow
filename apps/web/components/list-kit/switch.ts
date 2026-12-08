"use client";

import { useQuery } from "@tanstack/react-query";
import {
  LIST_SCREENS,
  isListScreenId,
  listKitEntryFor,
  parseListKitRollout,
  type ListKitBusinessEntry,
  type ListKitState,
} from "@routeflow/types";
import { apiClient } from "@/lib/api-client";

// The ONLY reader of the list kit switch (SA-1300 (b)). No screen reads `LIST_SCREENS` or the
// per-business map directly. It reads no plan, add-on or developer flag (SA-786, K4): the demo seed
// forces developer mode on, so a switch that read it would turn the kit on for the demo screens.

// The business's entry in its `settings.listKitRollout` map; the one parser lives in @routeflow/types.
export type { ListKitBusinessEntry };
export type ListKitView = "legacy" | "kit" | "loading";

/** Pure form of the three-state table. Unknown is legacy; there is no fail-open default. */
export function resolveListKitView(
  registry: ListKitState | undefined,
  entry: ListKitBusinessEntry,
  mapLoading: boolean,
): ListKitView {
  if (registry !== "preview" && registry !== "on") return "legacy";
  // Never one list and then the other: hold loading rows until the map is read.
  if (mapLoading) return "loading";
  if (registry === "preview") return entry === "on" ? "kit" : "legacy";
  return entry === "off" || entry === "unreadable" ? "legacy" : "kit";
}

export interface ListKitSwitch {
  enabled: boolean;
  loading: boolean;
}

export function useListKitEnabled(screenId: string): ListKitSwitch {
  const registry = isListScreenId(screenId) ? LIST_SCREENS[screenId].kit : undefined;
  // The business map rides GET /settings (`listKitRollout`, the raw stored string). Same shared
  // ["settings"] entry as the other readers, so no extra request; and a screen whose registry row
  // is off or unknown never asks for it at all (the switch is legacy before the map is read).
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
    enabled: registry === "preview" || registry === "on",
  });
  let entry: ListKitBusinessEntry = "missing";
  if (isListScreenId(screenId)) {
    if (settings.isError) entry = "unreadable";
    else if (settings.data) {
      const raw = (settings.data as { listKitRollout?: string | null }).listKitRollout;
      entry = listKitEntryFor(parseListKitRollout(raw), screenId);
    }
  }
  const mapLoading = settings.isPending && settings.fetchStatus !== "idle";
  const view = resolveListKitView(registry, entry, mapLoading);
  return { enabled: view === "kit", loading: view === "loading" };
}
