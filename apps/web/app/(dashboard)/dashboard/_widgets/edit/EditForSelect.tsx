"use client";

import * as React from "react";
import { Select } from "@routeflow/ui/web";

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
 * `aria-disabled` (not `disabled`, so it stays in the tab order) and its reason is read with it. While a role's default is
 * read it is `aria-busy` and shows the chosen role.
 */
export function EditForSelect({
  value,
  locked,
  busy,
  onChange,
}: {
  value: string;
  locked: boolean;
  busy: boolean;
  onChange: (id: string) => void;
}) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <label htmlFor="edit-for" className="text-sm text-navy/70">
        Edit for
      </label>
      <Select
        id="edit-for"
        size="sm"
        value={value}
        options={EDIT_TARGETS.map((t) => ({ value: t.id, label: t.label }))}
        aria-disabled={locked ? true : undefined}
        aria-describedby={locked ? "edit-for-reason" : undefined}
        aria-busy={busy || undefined}
        onChange={(e) => (locked ? undefined : onChange(e.target.value))}
        className={locked ? "cursor-not-allowed opacity-60" : undefined}
      />
      {locked && (
        <span id="edit-for-reason" className="text-xs text-navy/60">
          Choose Done or Cancel first
        </span>
      )}
    </span>
  );
}
