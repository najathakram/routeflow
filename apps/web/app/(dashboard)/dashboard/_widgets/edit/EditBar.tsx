"use client";

import * as React from "react";
import { Button, cn } from "@routeflow/ui/web";
import { EditForSelect, targetLabel } from "./EditForSelect";

/** The sticky bar over the widgets while editing (A14: Reset is a draft step; a disabled one is aria-disabled with its reason). */
export function EditBar({
  onAdd,
  onReset,
  onCancel,
  onDone,
  canReset,
  saving,
  saveFailed,
  onRetry,
  target,
}: {
  onAdd: () => void;
  onReset: () => void;
  onCancel: () => void;
  onDone: () => void;
  canReset: boolean;
  saving: boolean;
  saveFailed: boolean;
  onRetry: () => void;
  /** An admin's "Edit for" (PR-D); absent for everyone else. */
  target?: {
    id: string;
    locked: boolean;
    loading: boolean;
    personalCount: number;
    onPick: (id: string) => void;
  };
}) {
  const role = target && target.id !== "me";
  return (
    <div
      id="edit-bar"
      tabIndex={-1}
      role="toolbar"
      aria-label="Edit dashboard"
      className={cn(
        "sticky top-0 z-20 -mx-2 rounded-lg border-b border-surface-border bg-white/85 px-3 py-2 backdrop-blur",
        "[@media(prefers-reduced-transparency:reduce)]:bg-white [@media(prefers-contrast:more)]:bg-white",
        "transition-[transform,opacity] duration-[250ms] motion-reduce:duration-150",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-2 text-sm font-semibold text-navy">Edit dashboard</span>
        {target && (
          <EditForSelect
            value={target.id}
            locked={target.locked}
            busy={target.loading}
            onChange={target.onPick}
          />
        )}
        <Button size="sm" variant="secondary" onClick={onAdd} disabled={target?.loading} autoFocus>
          Add widget
        </Button>
        <Button
          size="sm"
          variant="secondary"
          aria-disabled={canReset ? undefined : true}
          aria-describedby={canReset ? undefined : "edit-reset-reason"}
          onClick={canReset ? onReset : undefined}
        >
          {role ? `Reset the ${targetLabel(target.id)} default` : "Reset"}
        </Button>
        {!canReset && (
          <span id="edit-reset-reason" className="text-xs text-navy/60">
            Already using the default
          </span>
        )}
        <span className="flex-1" />
        <Button size="sm" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          id="edit-done"
          size="sm"
          onClick={onDone}
          loading={saving}
          aria-busy={saving || undefined}
        >
          Done
        </Button>
      </div>
      {role && (
        <p role="status" className={cn("text-sm text-navy/70", target.personalCount > 0 && "mt-2")}>
          {target.personalCount > 0 &&
            `${target.personalCount === 1 ? "1 person uses" : `${target.personalCount} people use`} their own layout. They keep it until they reset.`}
        </p>
      )}
      {saveFailed && (
        <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-navy">
          Couldn&apos;t save your dashboard. Check your connection and try again.
          <Button size="sm" variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        </p>
      )}
    </div>
  );
}
