import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  API_ERROR_CODES,
  INTERFACE_PRESET_ROLE_SLOTS,
  type InterfacePresetId,
  type NavLayout,
} from "@routeflow/types";
import { useToast } from "@routeflow/ui/web";
import { useAuth } from "@/lib/auth-context";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { apiClient } from "../api-client";
import { apiErrorCodeOf } from "./billing";
import {
  fetchRoleDefault,
  isLayoutConflict,
  layoutCacheKey,
  useSaveDashboardLayout,
} from "./dashboard-layout";
import { fetchPreviousNavLayout, PREVIOUS_NAV_KEY, useUpdateNavLayout } from "./nav-layout";
import { buildOperatorNavIndex } from "@/app/(dashboard)/_components/build-operator-nav";
import { useOperatorNavContext } from "@/app/(dashboard)/_components/operator-nav-context";
import { DEFAULT_NAV_LAYOUT, sameNavLayout } from "@/app/(dashboard)/_components/nav-layout-editor";
import {
  planInterfacePreset,
  type RoleDefaultRead,
} from "@/app/(dashboard)/_components/interface-preset-plan";
import type { NavEntry } from "@/app/(dashboard)/_components/nav-config";

/**
 * W-1501 P3: apply one screen setup and undo it, through the writers that already exist (no new writer, no new store).
 * Apply: read the menu and the two role slots fresh, plan (`planInterfacePreset`), write the dashboard slots first, the menu
 * last (always with `expected`, the menu just read). Undo reverses both halves with one click: the role rows this apply
 * wrote go back to blank at the version it created, the menu goes back through the audit row (`undoOf`). A half that
 * changed since is kept and said so; nothing is retried on its own.
 */
export type Half = "saved" | "same" | "changed" | "failed";
export interface SetupResult {
  presetId: InterfacePresetId;
  menu: Half;
  dashboard: Half;
}
export interface UndoResult {
  menu: Half | "none";
  dashboard: Half | "none";
}

const COULDNT = "Couldn't save your setup. Nothing changed. Try again.";
const MENU_TEXT: Record<Half, string> = {
  saved: "Menu set.",
  same: "Menu already set.",
  changed: "Menu not changed: someone changed it.",
  failed: "Menu not changed: it couldn't be saved.",
};
const DASH_TEXT: Record<Half, string> = {
  saved: "Dashboard set.",
  same: "Dashboard kept as it is.",
  changed: "Dashboard not changed: someone changed it.",
  failed: "Dashboard not changed: it couldn't be saved.",
};
const UNDO_MENU: Record<Half, string> = {
  saved: "Menu put back.",
  same: "Menu put back.",
  changed: "Menu changed since, kept.",
  failed: "Menu couldn't be put back.",
};
const UNDO_DASH: Record<Half, string> = {
  saved: "Dashboard put back.",
  same: "Dashboard put back.",
  changed: "Dashboard changed since, kept.",
  failed: "Dashboard couldn't be put back.",
};

const bad = (h: Half) => h === "changed" || h === "failed";
/** A half did not save: the screen offers Try again. */
export const setupNeedsRetry = (r: SetupResult) => bad(r.menu) || bad(r.dashboard);

/** The line under the buttons after an apply: names each half, and says when Try again is the way on. */
export function applyLine(r: SetupResult): string {
  if (r.menu === "failed" && r.dashboard === "failed") return COULDNT;
  if (r.menu === "same" && r.dashboard === "same") {
    return "Already set up this way. Nothing changed.";
  }
  const retry = setupNeedsRetry(r) ? " Try again." : "";
  return `${MENU_TEXT[r.menu]} ${DASH_TEXT[r.dashboard]}${retry}`;
}

export function undoLine(r: UndoResult): string {
  const parts = [
    r.menu === "none" ? "" : UNDO_MENU[r.menu],
    r.dashboard === "none" ? "" : UNDO_DASH[r.dashboard],
  ].filter(Boolean);
  return parts.length && parts.every((p) => p.endsWith("put back."))
    ? "Screen setup undone."
    : parts.join(" ");
}

const menuHalf = (e: unknown): Half =>
  apiErrorCodeOf(e) === API_ERROR_CODES.NAV_LAYOUT_CHANGED ? "changed" : "failed";
const dashHalf = (e: unknown): Half => (isLayoutConflict(e) ? "changed" : "failed");

export function useInterfaceSetup() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const navCtx = useOperatorNavContext();
  const saveDashboard = useSaveDashboardLayout(
    layoutCacheKey(user?.tenantId ?? "", user?.id ?? ""),
  );
  const updateNav = useUpdateNavLayout();
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<SetupResult | null>(null);
  const [undone, setUndone] = React.useState<UndoResult | null>(null);
  // What this apply wrote, so Undo reverses exactly that.
  const wrote = React.useRef<{
    roles: { roleScopeId: string; version: number }[];
    undoOf: string | null;
    previous: NavLayout | null;
  } | null>(null);

  /** The menu as the viewer sees it before the layout: what a page needs to be openable (plan gates, mayUse). */
  const index: NavEntry[] | null = React.useMemo(
    () => (navCtx ? buildOperatorNavIndex({ ...navCtx, navLayout: DEFAULT_NAV_LAYOUT }) : null),
    [navCtx],
  );
  const canOpen = React.useCallback(
    (href: string) =>
      !!index &&
      index.some((e) =>
        e.kind === "leaf"
          ? e.href === href
          : e.kind === "group" && e.children.some((c) => c.href === href),
      ),
    [index],
  );

  const failToast = (err: unknown, title: string) =>
    ownedErrorToast(toast, err, () => ({ title, variant: "error" }));

  const apply = async (presetId: InterfacePresetId) => {
    if (busy) return;
    setBusy(true);
    setUndone(null);
    wrote.current = null;
    try {
      let menu: NavLayout;
      let roleDefaults: RoleDefaultRead[];
      try {
        // Always fresh: a stale read is how a plan re-adds what someone just changed.
        const settings = await qc.fetchQuery({
          queryKey: ["settings"],
          queryFn: () => apiClient.get("/settings").then((r) => r.data),
          staleTime: 0,
        });
        menu = (settings as { navLayout?: NavLayout } | undefined)?.navLayout ?? DEFAULT_NAV_LAYOUT;
        roleDefaults = await Promise.all(
          INTERFACE_PRESET_ROLE_SLOTS.map(async (roleScopeId) => {
            const r = await fetchRoleDefault(roleScopeId);
            return {
              roleScopeId,
              row: r.role ? { version: r.role.version, doc: r.role.doc } : null,
            };
          }),
        );
      } catch (err) {
        failToast(err, COULDNT);
        setResult({ presetId, menu: "failed", dashboard: "failed" });
        return;
      }
      const plan = planInterfacePreset({ presetId, menu, canOpen, roleDefaults });
      const written: { roleScopeId: string; version: number }[] = [];
      let dashboard: Half = "same";
      for (const w of plan.dashboardWrites) {
        try {
          const row = await saveDashboard.mutateAsync({
            roleScopeId: w.roleScopeId,
            doc: w.doc,
            expectedVersion: w.expectedVersion,
          });
          written.push({ roleScopeId: w.roleScopeId, version: row.version });
          if (dashboard !== "changed" && dashboard !== "failed") dashboard = "saved";
        } catch (err) {
          dashboard = dashHalf(err);
          if (dashboard === "failed") failToast(err, DASH_TEXT.failed);
        }
      }
      let menuHalfState: Half = "same";
      let undoOf: string | null = null;
      let previous: NavLayout | null = null;
      if (!sameNavLayout(plan.menu, menu)) {
        try {
          await updateNav.mutateAsync({ ...plan.menu, expected: menu });
          menuHalfState = "saved";
          const offer = await fetchPreviousNavLayout().catch(() => null);
          undoOf = offer?.undoOf ?? null;
          previous = offer?.previous ?? null;
        } catch (err) {
          menuHalfState = menuHalf(err);
          if (menuHalfState === "failed") failToast(err, MENU_TEXT.failed);
        }
      }
      wrote.current = { roles: written, undoOf, previous };
      setResult({ presetId, menu: menuHalfState, dashboard });
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    const w = wrote.current;
    if (busy || !w) return;
    setBusy(true);
    try {
      let dashboard: UndoResult["dashboard"] = "none";
      for (const r of w.roles) {
        try {
          await saveDashboard.mutateAsync({
            roleScopeId: r.roleScopeId,
            doc: null,
            expectedVersion: r.version,
          });
          if (dashboard === "none") dashboard = "saved";
        } catch (err) {
          dashboard = dashHalf(err);
          if (dashboard === "failed") failToast(err, UNDO_DASH.failed);
        }
      }
      let menu: UndoResult["menu"] = "none";
      if (w.previous && w.undoOf) {
        try {
          await updateNav.mutateAsync({ ...w.previous, undoOf: w.undoOf });
          qc.setQueryData(PREVIOUS_NAV_KEY, {
            previous: null,
            undoOf: null,
            savedBy: null,
            savedAt: null,
          });
          menu = "saved";
        } catch (err) {
          menu = menuHalf(err);
          if (menu === "failed") failToast(err, UNDO_MENU.failed);
        }
      }
      wrote.current = null;
      setUndone({ menu, dashboard });
    } finally {
      setBusy(false);
    }
  };

  return {
    apply,
    undo,
    busy,
    result,
    undone,
    /** Something this apply wrote can still be undone. */
    canUndo:
      !!wrote.current && (wrote.current.roles.length > 0 || !!wrote.current.undoOf) && !undone,
    index,
    canOpen,
    navCtx,
  };
}
export type InterfaceSetup = ReturnType<typeof useInterfaceSetup>;
