"use client";

import * as React from "react";
import { Button, Modal } from "@routeflow/ui/web";
import type { SurfacePrincipal } from "@routeflow/types";
import type { DashboardWidgetCtx } from "../ctx";
import { DASHBOARD_WIDGETS, ReservedWidgetSlot, type PermsState } from "../registry";
import { WidgetArea } from "../WidgetArea";
import type { LayoutEdit } from "../use-layout";
import { AddWidgetSheet } from "./AddWidgetSheet";
import { EditableGrid } from "./EditableGrid";
import { EditBar } from "./EditBar";
import { targetLabel } from "./EditForSelect";
import { PhoneEditSheet } from "./PhoneEditSheet";

function useIsWide(): boolean {
  const q = "(min-width: 1024px)";
  const [wide, setWide] = React.useState(() =>
    typeof window !== "undefined" && window.matchMedia ? window.matchMedia(q).matches : true,
  );
  React.useEffect(() => {
    if (!window.matchMedia) return;
    const m = window.matchMedia(q);
    const on = (e: MediaQueryListEvent) => setWide(e.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

const dateOf = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/**
 * The widget area with its personal edit mode (W-1497 PR-C). The Edit button sits at the right end of the area's header from
 * 1024 px, and last after the widgets below it. Outside edit mode the area is the page's own `WidgetArea`, untouched.
 */
export function EditChrome({
  edit,
  ctx,
  principal,
  permsState,
}: {
  edit: LayoutEdit;
  ctx: DashboardWidgetCtx;
  principal: SurfacePrincipal;
  permsState: PermsState;
}) {
  const wide = useIsWide();
  const [adding, setAdding] = React.useState(false);
  const editRef = React.useRef<HTMLButtonElement>(null);
  const wasEditing = React.useRef(false);
  // The prompt hands focus to Done. While the save runs Done is disabled and cannot take it, so focus parks on the bar
  // (never body) and moves to Done once it is enabled. Radix runs the close handler after the exit animation, so it
  // may fire after the person has already moved on (re-entered edit mode): it only acts while focus is truly free.
  const doneWanted = React.useRef(false);
  const wasEditingForDone = React.useRef(false);
  const focusFree = (inBar: boolean) => {
    const at = document.activeElement;
    return (
      !at ||
      at === document.body ||
      !!at.closest('[role="dialog"]') ||
      (inBar && at.id === "edit-bar")
    );
  };
  const focusDone = () => {
    const done = document.getElementById("edit-done") as HTMLButtonElement | null;
    if (done && !done.disabled) done.focus();
    return document.activeElement === done;
  };
  React.useEffect(() => {
    // entering or leaving edit mode drops any armed wait
    if (edit.editing !== wasEditingForDone.current) doneWanted.current = false;
    wasEditingForDone.current = edit.editing;
    if (!doneWanted.current) return;
    if (!edit.editing || !focusFree(true)) doneWanted.current = false;
    else if (focusDone()) doneWanted.current = false;
  }, [edit.saving, edit.editing]);
  React.useEffect(() => {
    if (wasEditing.current && !edit.editing) editRef.current?.focus();
    wasEditing.current = edit.editing;
  }, [edit.editing]);

  // Below 1024 "Edit for" is gone, so role mode ends: a clean role draft hands over to the Me layout, and a changed one is
  // kept (never saved from the phone sheet) until the window is wide again.
  const roleHeld = edit.editing && !wide && edit.target !== "me";
  React.useEffect(() => {
    if (roleHeld && !edit.targetLocked && !edit.loadingTarget) void edit.pickTarget("me");
  }, [roleHeld, edit.targetLocked, edit.loadingTarget]); // eslint-disable-line react-hooks/exhaustive-deps
  // A kept draft's message replaces the editor's controls, which unmount: focus moves to it, never left on body.
  const held = roleHeld && edit.targetLocked;
  const heldRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!held) return;
    heldRef.current?.focus();
    heldRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [held]);

  const onPage = new Set(edit.draft?.widgets ?? []);
  const allowed = DASHBOARD_WIDGETS.map((w) => w.id as string).filter(edit.isDrawn);
  const candidates = allowed.filter((id) => !onPage.has(id));
  const common = {
    onReset: edit.reset,
    onCancel: edit.cancel,
    onDone: edit.done,
    canReset: edit.canReset,
    saving: edit.saving,
    saveFailed: edit.saveFailed,
  };
  const area = (
    <WidgetArea ids={edit.drawn} ctx={ctx} principal={principal} permsState={permsState} />
  );

  if (!edit.canEdit) return area;
  // The Edit row's space is held from the first paint (a 28 px row, 44 px below 1024), so the button arriving moves nothing.
  const editRow = "flex justify-end max-lg:order-last max-lg:min-h-11 min-h-7";
  if (edit.pending) {
    return (
      <div className="flex flex-col gap-6">
        <div aria-hidden className={editRow} />
        <WidgetArea
          ids={edit.reservedIds}
          ctx={ctx}
          principal={principal}
          permsState={permsState}
          renderSlot={(id) => <ReservedWidgetSlot id={id} ctx={ctx} />}
        />
      </div>
    );
  }
  const button = (
    <div className={editRow}>
      <Button
        ref={editRef}
        data-edit-open
        size="sm"
        variant="secondary"
        className="max-lg:h-11"
        onClick={edit.start}
      >
        Edit dashboard
      </Button>
    </div>
  );
  const support = !edit.editing && edit.changedBySupportAt && (
    <p role="status" className="flex flex-wrap items-center gap-2 text-sm text-navy/70">
      Support changed your dashboard on {dateOf(edit.changedBySupportAt)}.
      <Button size="sm" variant="secondary" className="max-lg:h-11" onClick={edit.startWithReset}>
        Reset
      </Button>
    </p>
  );
  return (
    <div className="flex flex-col gap-6">
      {edit.leaveDialog}
      {!edit.editing && edit.loaded
        ? button
        : !edit.editing && <div aria-hidden className={editRow} />}
      {support}
      {edit.editing && wide && (
        <EditBar
          onAdd={() => setAdding(true)}
          {...common}
          onRetry={edit.retry}
          target={
            edit.canEditRoles
              ? {
                  id: edit.target,
                  locked: edit.targetLocked,
                  loading: edit.loadingTarget,
                  personalCount: edit.personalCount,
                  onPick: edit.pickTarget,
                }
              : undefined
          }
        />
      )}
      {edit.editing && wide ? (
        <EditableGrid
          ids={edit.visible}
          ctx={ctx}
          principal={principal}
          permsState={permsState}
          onMove={edit.move}
          onHide={edit.hide}
          wait={edit.loadingTarget}
        />
      ) : (
        area
      )}
      {held && (
        <div
          ref={heldRef}
          role="status"
          tabIndex={-1}
          className="flex flex-wrap items-center gap-2 text-sm text-navy/70 outline-none"
        >
          <span id="edit-held-reason">
            Your {targetLabel(edit.target)} default changes are kept. Finish them on a screen 1024
            px or wider.
          </span>
          <Button size="sm" variant="secondary" className="max-lg:h-11" onClick={edit.cancel}>
            Cancel
          </Button>
          <Button
            size="sm"
            className="max-lg:h-11"
            aria-disabled
            aria-describedby="edit-held-reason"
          >
            Done
          </Button>
        </div>
      )}
      {edit.editing && !wide && edit.target === "me" && (
        <PhoneEditSheet
          open
          shown={edit.visible}
          hiddenAllowed={allowed.filter((id) => !edit.visible.includes(id))}
          onMove={edit.move}
          onShow={edit.add}
          onHide={edit.hide}
          {...common}
        />
      )}
      <AddWidgetSheet
        open={adding && edit.editing}
        onClose={() => setAdding(false)}
        candidates={candidates}
        permsState={permsState}
        onAdd={edit.add}
      />
      <Modal
        open={edit.conflict}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          document.getElementById("edit-keep-mine")?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!focusFree(false) || focusDone()) return;
          // Done exists but is disabled (saving): hold focus on the bar until it is back
          if (document.getElementById("edit-done")) {
            doneWanted.current = true;
            document.getElementById("edit-bar")?.focus();
          }
        }}
        onClose={edit.dismissConflict}
        title="Your dashboard changed in another window."
        footer={
          <>
            <Button variant="secondary" onClick={edit.useOther}>
              Use the other one
            </Button>
            <Button id="edit-keep-mine" onClick={edit.keepMine}>
              Keep mine
            </Button>
          </>
        }
      >
        <p className="text-sm text-navy/70">Keep your changes, or use the layout saved there.</p>
      </Modal>
    </div>
  );
}
