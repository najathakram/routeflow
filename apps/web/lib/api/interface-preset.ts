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
 * wrote go back to blank at the version it created, the menu goes back through the audit row (`undoOf`), read at undo
 * time and used only while the menu is still the one this apply saved. A half that changed since is kept and said so;
 * nothing is retried on its own. A retry keeps what the earlier try wrote, so one Undo reverses it all.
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
const NOT_SAVED = {
  changed: "not changed: someone changed it",
  failed: "not changed: it couldn't be saved",
};
const half = (name: string, h: Half, same: string, more = "") =>
  h === "saved" ? `${name} set.` : h === "same" ? same : `${name} ${NOT_SAVED[h]}${more}.`;
const undoHalf = (name: string, h: Half | "none") =>
  h === "none"
    ? ""
    : h === "changed"
      ? `${name} changed since, kept.`
      : h === "failed"
        ? `${name} couldn't be put back.`
        : `${name} put back.`;

const bad = (h: Half) => h === "changed" || h === "failed";
/** A half did not save: the screen offers Try again. */
export const setupNeedsRetry = (r: SetupResult) => bad(r.menu) || bad(r.dashboard);

/** The line under the buttons after an apply: names each half, and says when Try again is the way on. */
export function applyLine(r: SetupResult): string {
  if (r.menu === "failed" && r.dashboard === "failed") return COULDNT;
  if (r.menu === "same" && r.dashboard === "same") {
    return "Already set up this way. Nothing changed.";
  }
  return [
    half("Menu", r.menu, "Menu already set.", ", so we reloaded it"),
    half("Dashboard", r.dashboard, "Dashboard kept as it is."),
    setupNeedsRetry(r) ? "Try again." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function undoLine(r: UndoResult): string {
  const whole = [r.menu, r.dashboard].every((h) => h === "none" || h === "saved");
  return whole
    ? "Screen setup undone."
    : [undoHalf("Menu", r.menu), undoHalf("Dashboard", r.dashboard)].filter(Boolean).join(" ");
}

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
  // What the applies since the last Undo wrote (a retry adds to it), so Undo reverses exactly that.
  const wrote = React.useRef<{
    roles: { roleScopeId: string; version: number }[];
    menu: { before: NavLayout; last: NavLayout; saves: number } | null;
  }>({ roles: [], menu: null });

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
  // A refused menu write means the menu moved: reload it, so the editor and the preview show what is there now.
  const menuHalf = (e: unknown): Half => {
    if (apiErrorCodeOf(e) !== API_ERROR_CODES.NAV_LAYOUT_CHANGED) return "failed";
    void qc.invalidateQueries({ queryKey: ["settings"] });
    return "changed";
  };
  const readMenu = () =>
    qc
      .fetchQuery({
        queryKey: ["settings"],
        queryFn: () => apiClient.get("/settings").then((r) => r.data),
        staleTime: 0,
      })
      .then((s) => (s as { navLayout?: NavLayout } | undefined)?.navLayout ?? DEFAULT_NAV_LAYOUT);

  const apply = async (presetId: InterfacePresetId) => {
    if (busy) return;
    setBusy(true);
    setUndone(null);
    try {
      let menu: NavLayout;
      let roleDefaults: RoleDefaultRead[];
      try {
        // Always fresh: a stale read is how a plan re-adds what someone just changed.
        menu = await readMenu();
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
      let dashboard: Half = "same";
      for (const w of plan.dashboardWrites) {
        try {
          const row = await saveDashboard.mutateAsync({
            roleScopeId: w.roleScopeId,
            doc: w.doc,
            expectedVersion: w.expectedVersion,
          });
          wrote.current.roles = [
            ...wrote.current.roles.filter((r) => r.roleScopeId !== w.roleScopeId),
            { roleScopeId: w.roleScopeId, version: row.version },
          ];
          if (!bad(dashboard)) dashboard = "saved";
        } catch (err) {
          dashboard = dashHalf(err);
          if (dashboard === "failed") failToast(err, "Dashboard not saved.");
        }
      }
      let menuState: Half = "same";
      if (!sameNavLayout(plan.menu, menu)) {
        try {
          const saved = await updateNav.mutateAsync({ ...plan.menu, expected: menu });
          // The earlier record counts only while the menu is still the one this setup last saved; someone's save
          // in between starts a new record, so Undo puts back their menu, not an older one.
          const prior =
            wrote.current.menu && sameNavLayout(wrote.current.menu.last, menu)
              ? wrote.current.menu
              : null;
          wrote.current.menu = {
            before: prior?.before ?? menu,
            last: saved,
            saves: (prior?.saves ?? 0) + 1,
          };
          menuState = "saved";
        } catch (err) {
          menuState = menuHalf(err);
          if (menuState === "failed") failToast(err, "Menu not saved.");
        }
      }
      setResult({ presetId, menu: menuState, dashboard });
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    const w = wrote.current;
    if (busy || (!w.roles.length && !w.menu)) return;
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
          if (!bad(dashboard as Half)) dashboard = "saved";
        } catch (err) {
          dashboard = dashHalf(err);
          if (dashboard === "failed") failToast(err, "Dashboard not put back.");
        }
      }
      let menu: UndoResult["menu"] = "none";
      if (w.menu) {
        try {
          // One save: the audit row's own undo, read now. Several saves (a retry, another setup): back to the menu from
          // before the first. Either way `expected` is the menu this setup left, so a menu changed since is kept (409).
          const offer = w.menu.saves === 1 ? await fetchPreviousNavLayout() : null;
          const target = offer ? offer.previous : w.menu.before;
          if (!target || (offer && !offer.undoOf)) throw new Error("no menu to put back");
          await updateNav.mutateAsync({
            ...target,
            expected: w.menu.last,
            ...(offer ? { undoOf: offer.undoOf as string } : {}),
          });
          menu = "saved";
          void qc.invalidateQueries({ queryKey: PREVIOUS_NAV_KEY });
        } catch (err) {
          menu = menuHalf(err);
          if (menu === "failed") failToast(err, "Menu not put back.");
        }
      }
      wrote.current = { roles: [], menu: null };
      setUndone({ menu, dashboard });
    } finally {
      setBusy(false);
    }
  };

  return {
    apply,
    undo,
    /** Forget the result line (a different card was picked); what was written stays undoable. */
    clear: () => {
      if (!busy) {
        setResult(null);
        setUndone(null);
      }
    },
    busy,
    result,
    undone,
    /** Something written since the last Undo can still be undone. */
    canUndo: (wrote.current.roles.length > 0 || !!wrote.current.menu) && !undone,
    index,
    canOpen,
    navCtx,
  };
}
export type InterfaceSetup = ReturnType<typeof useInterfaceSetup>;
