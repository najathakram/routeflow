"use client";

import { LIST_SCREENS, isListScreenId, type ListKitState } from "@routeflow/types";

// The ONLY reader of the list kit switch (SA-1300 (b)). No screen reads `LIST_SCREENS` or the
// per-business map directly. It reads no plan, add-on or developer flag (SA-786, K4): the demo seed
// forces developer mode on, so a switch that read it would turn the kit on for the demo screens.

/** The business's entry in its `rollout.listKit` map. */
export type ListKitBusinessEntry = "on" | "off" | "missing" | "unreadable";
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
  // The per-business map (P-61d) is not wired yet, so the entry reads as missing and nothing is
  // requested. Every registry row is "off" until that map exists (K7), so no screen changes.
  const view = resolveListKitView(registry, "missing", false);
  return { enabled: view === "kit", loading: view === "loading" };
}
