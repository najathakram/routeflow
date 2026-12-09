"use client";

import * as React from "react";

/** The "Edit for" targets: the person's own layout, then each built-in role's default (W-1497 PR-D, A20). */
export const EDIT_TARGETS = [
  { id: "me", label: "Me" },
  { id: "builtin:OPERATOR", label: "Operators" },
  { id: "builtin:TENANT_ADMIN", label: "Admins" },
] as const;

export const targetLabel = (id: string) =>
  EDIT_TARGETS.find((t) => t.id === id)?.label ?? "this role";

/**
 * Switching target needs Done or Cancel first, so a draft is never carried across. While one is open the select is
 * `aria-disabled` (not `disabled`, so it stays in the tab order) and its reason is read with it.
 */
export function EditForSelect({
  value,
  locked,
  onChange,
}: {
  value: string;
  locked: boolean;
  onChange: (id: string) => void;
}) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <label htmlFor="edit-for" className="text-sm text-navy/70">
        Edit for
      </label>
      <select
        id="edit-for"
        value={value}
        aria-disabled={locked ? true : undefined}
        aria-describedby={locked ? "edit-for-reason" : undefined}
        onChange={(e) => (locked ? undefined : onChange(e.target.value))}
        className="h-8 rounded-md border border-surface-border bg-white px-2 text-sm text-navy"
      >
        {EDIT_TARGETS.map((t) => (
          <option key={t.id} value={t.id}>
            {t.label}
          </option>
        ))}
      </select>
      {locked && (
        <span id="edit-for-reason" className="text-xs text-navy/60">
          Choose Done or Cancel first
        </span>
      )}
    </span>
  );
}
