import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import {
  defaultLayoutFor,
  resolveLayoutDoc,
  type LayoutDoc,
  type SurfaceLayoutRowView,
  type SurfacePrincipal,
} from "@routeflow/types";
import {
  fetchRoleDefault,
  isLayoutConflict,
  layoutCacheKey,
  useDashboardLayoutQuery,
  useSaveDashboardLayout,
} from "@/lib/api/dashboard-layout";
import { useRecordLeaveGuard } from "@/components/record-kit/record-leave-guard";
import type { DashboardGateCtx } from "./ctx";
import { widgetDrawn, type PermsState } from "./registry";
import {
  hideWidget,
  isChanged,
  moveVisible,
  resetDraft,
  showWidget,
  startDraft,
  toWrite,
  undoDraft,
  visibleOf,
  type Draft,
} from "./edit/edit-draft";

const UNDO_MS = 8000;
const isRecord = (v: unknown): v is { widgets: unknown } => !!v && typeof v === "object";
const hasDoc = (doc: unknown) => isRecord(doc) && Array.isArray(doc.widgets);
/** A role whose default the admin is editing (W-1497 PR-D), with its saved row and how many people keep their own. */
interface RoleEdit {
  id: string;
  row: SurfaceLayoutRowView | null;
  personalCount: number;
}

/**
 * W-1497 PR-C: the dashboard's saved layout and the personal edit mode over it. Only an operator or a business admin with a
 * business edits (A5/A6); everyone else draws the built-in default, and no read is sent for them. The server answer is
 * resolved with `resolveLayoutDoc` (the one merge rule); a failed read leaves the built-in default. While a draft is open the
 * page draws the draft, so a widget just added starts its own read.
 */
export function useLayoutEdit(args: {
  user: { id?: string; role?: string; tenantId?: string | null } | null | undefined;
  isDriver: boolean;
  gate: DashboardGateCtx;
  principal: SurfacePrincipal;
  permsState: PermsState;
}) {
  const { user, isDriver, gate, principal, permsState } = args;
  const { toast: show, dismiss } = useToast();
  // One toast at a time (the house pattern, as order-created-toast): a new one replaces the last, never stacks.
  const lastToast = React.useRef<string | null>(null);
  const toast = (data: Parameters<typeof show>[0]) => {
    if (lastToast.current) dismiss(lastToast.current);
    lastToast.current = show(data);
    return lastToast.current;
  };
  const role = user?.role ?? "OPERATOR";
  const canEdit =
    (role === "OPERATOR" || role === "TENANT_ADMIN") && !isDriver && !!user?.id && !!user?.tenantId;
  const cacheKey = layoutCacheKey(user?.tenantId ?? "", user?.id ?? "");
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [baseVersion, setBaseVersion] = React.useState(0);
  const [conflict, setConflict] = React.useState(false);
  const [saveFailed, setSaveFailed] = React.useState(false);
  const discarded = React.useRef<Draft | null>(null);
  const query = useDashboardLayoutQuery({ enabled: canEdit, cacheKey, paused: draft !== null });
  // PR-D: null = the person's own layout; else the role default an admin edits. The next Edit starts from Me. `picking` is
  // the role chosen while its default is read: the select shows it and the canvas holds still until it is open.
  const [roleEdit, setRoleEdit] = React.useState<RoleEdit | null>(null);
  const [picking, setPicking] = React.useState<string | null>(null);
  const save = useSaveDashboardLayout(cacheKey);
  const data = canEdit ? query.data : undefined;

  const effectiveDefault = React.useMemo(
    () =>
      data
        ? resolveLayoutDoc(
            data.role?.doc ?? null,
            defaultLayoutFor(data.roleScopeId),
            data.role?.version,
          )
        : defaultLayoutFor(`builtin:${role}`),
    [data, role],
  );
  const saved: LayoutDoc = React.useMemo(
    () => resolveLayoutDoc(data?.user?.doc ?? null, effectiveDefault, data?.user?.version),
    [data, effectiveDefault],
  );
  const hasOwn = hasDoc(data?.user?.doc);
  // What the draft is compared with, reset to and saved against: the person's layout, or the role's default.
  const target = React.useMemo(() => {
    if (!roleEdit) return { base: saved, dflt: effectiveDefault, hasRow: hasOwn };
    const dflt = defaultLayoutFor(roleEdit.id);
    return {
      base: resolveLayoutDoc(roleEdit.row?.doc ?? null, dflt, roleEdit.row?.version),
      dflt,
      hasRow: hasDoc(roleEdit.row?.doc),
    };
  }, [roleEdit, saved, effectiveDefault, hasOwn]);
  const isDrawn = React.useCallback(
    (id: string) => widgetDrawn(id, gate, principal, permsState),
    [gate, principal, permsState],
  );
  // a role's draft is drawn by the edit grid; the page itself keeps the person's own layout
  const doc = (!roleEdit && draft) || saved;
  // A15: with no cached copy and no answer yet nothing is drawn and nothing is read: reserved slots stand in (reservedIds),
  // so the area neither reorders nor fetches for a widget the person hid.
  const pending = canEdit && data === undefined && query.isPending;
  const drawn = React.useMemo(
    () => (pending ? [] : doc.widgets.filter(isDrawn)),
    [pending, doc, isDrawn],
  );
  const reservedIds = React.useMemo(
    () => (pending ? effectiveDefault.widgets.filter(isDrawn) : []),
    [pending, effectiveDefault, isDrawn],
  );
  const leave = useRecordLeaveGuard({
    what: "dashboard",
    ready: draft !== null,
    value: draft && [draft.widgets, draft.hidden, draft.reset],
  });

  const open = (from: Draft = startDraft(target.base), version = target.base.version) => {
    setBaseVersion(version);
    setConflict(false);
    setSaveFailed(false);
    setDraft(from);
  };
  const apply = (fn: (d: Draft) => Draft) => !picking && setDraft((d) => (d ? fn(d) : d));
  const undo = () => apply(undoDraft);
  const withUndo = (title: string) => {
    const id = toast({
      title,
      duration: UNDO_MS,
      action: { label: "Undo", onClick: () => (undo(), dismiss(id)) },
    });
  };
  const discard = (title = "Changes discarded") => {
    discarded.current = draft;
    setDraft(null);
    toast({
      title,
      duration: UNDO_MS,
      action: { label: "Undo", onClick: () => discarded.current && open(discarded.current) },
    });
  };

  const send = (expectedVersion: number) => {
    const w = draft && toWrite(draft, target.base);
    if (!w) return setDraft(null);
    setSaveFailed(false);
    // the target is fixed here, so this save's Undo goes where the save went, whatever is open when it is clicked
    const roleScopeId = roleEdit?.id ?? null;
    save.mutate(
      { doc: w.doc, expectedVersion, roleScopeId },
      {
        onSuccess: (row) => {
          setDraft(null);
          const before = target.hasRow
            ? { widgets: target.base.widgets, hidden: target.base.hidden }
            : null;
          toast({
            title: "Dashboard saved",
            duration: UNDO_MS,
            action: {
              label: "Undo",
              onClick: () =>
                save.mutate(
                  { doc: before, expectedVersion: row.version, roleScopeId },
                  {
                    onError: () =>
                      toast({
                        title: "Couldn't undo your dashboard change.",
                        description: "Your dashboard is still as you saved it.",
                        variant: "error",
                      }),
                  },
                ),
            },
          });
        },
        onError: (e) => (isLayoutConflict(e) ? setConflict(true) : setSaveFailed(true)),
      },
    );
  };
  const keepMine = async () => {
    const version = roleEdit
      ? ((await fetchRoleDefault(roleEdit.id)).role?.version ?? 0)
      : ((await query.refetch()).data?.user?.version ?? 0);
    setConflict(false);
    send(version);
  };
  const useOther = async () => {
    if (!roleEdit) await query.refetch();
    setConflict(false);
    discard("Your changes were dropped");
  };

  React.useEffect(() => {
    if (!draft) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return {
    canEdit,
    /** Only a business admin sets a role's default. */
    canEditRoles: canEdit && role === "TENANT_ADMIN",
    /** The saved layout has been read (or cached): editing before that would save against version 0. */
    loaded: data !== undefined,
    drawn,
    pending,
    reservedIds,
    editing: draft !== null,
    draft,
    leaveDialog: leave.dialog,
    visible: draft ? visibleOf(draft, isDrawn) : drawn,
    // Reset does something when a row is saved, or when the draft already differs from the default.
    canReset:
      !!draft && !picking && !draft.reset && (target.hasRow || isChanged(draft, target.dflt)),
    changedBySupportAt: data?.user?.changedBySupportAt ?? null,
    saving: save.isPending,
    conflict,
    saveFailed,
    isDrawn,
    start: () => (setRoleEdit(null), open(startDraft(saved), saved.version)),
    startWithReset: () => (
      setRoleEdit(null),
      open(resetDraft(startDraft(saved), effectiveDefault), saved.version)
    ),
    /** Which "Edit for" target is open: "me" or a role slot id (an admin only). */
    target: picking ?? roleEdit?.id ?? "me",
    /** A role's default is being read: the select is busy and the canvas controls wait. */
    loadingTarget: picking !== null,
    personalCount: picking ? 0 : (roleEdit?.personalCount ?? 0),
    /** Switching target needs Done or Cancel first, so a draft is never carried across. */
    targetLocked: !!draft && isChanged(draft, target.base),
    pickTarget: async (id: string) => {
      if (picking || (draft && isChanged(draft, target.base))) return;
      if (id === "me") return void (setRoleEdit(null), open(startDraft(saved), saved.version));
      setPicking(id);
      try {
        const r = await fetchRoleDefault(id);
        const next = { id, row: r.role, personalCount: r.personalCount };
        const doc = resolveLayoutDoc(
          next.row?.doc ?? null,
          defaultLayoutFor(id),
          next.row?.version,
        );
        setRoleEdit(next);
        open(startDraft(doc), doc.version);
      } catch {
        toast({ title: "Couldn't open that default. Try again.", variant: "error" });
      } finally {
        setPicking(null);
      }
    },
    cancel: () => discard(),
    done: () => send(baseVersion),
    retry: () => send(baseVersion),
    keepMine,
    useOther,
    /** X or Esc on the conflict dialog: decide later. The draft stays open and nothing is sent. */
    dismissConflict: () => setConflict(false),
    undo,
    move: (id: string, to: number) => apply((d) => moveVisible(d, isDrawn, id, to)),
    hide: (id: string, title: string) => (
      apply((d) => hideWidget(d, id)),
      withUndo(`${title} hidden`)
    ),
    add: (id: string) => apply((d) => showWidget(d, id)),
    reset: () => (
      apply((d) => resetDraft(d, target.dflt, target.hasRow)),
      withUndo("Dashboard reset to the default")
    ),
  };
}

export type LayoutEdit = ReturnType<typeof useLayoutEdit>;
