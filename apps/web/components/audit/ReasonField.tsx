"use client";

// W-1504 R18: the ONE reason input behind every void and unvoid dialog (invoice, sale, supplier bill). `required` is the
// seam for the registry's later Flip (reason "required"): it drops the "(optional)" word in this one place.
import * as React from "react";

export const REASON_MAX = 500; // the API's AUDIT_REASON_MAX; the server still judges it

/** The reason text of a dialog, emptied whenever the dialog closes. */
export function useReasonText(open: boolean) {
  const [reason, setReason] = React.useState("");
  React.useEffect(() => {
    if (!open) setReason("");
  }, [open]);
  return [reason, setReason] as const;
}

export function ReasonField({
  question,
  value,
  onChange,
  disabled,
  required = false,
}: {
  question: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  required?: boolean;
}) {
  return (
    <label className="block text-sm">
      {question} {required ? null : <span className="text-slate-600">(optional)</span>}
      <textarea
        aria-label={required ? question : `${question} (optional)`}
        className="mt-1 min-h-[88px] w-full rounded border px-3 py-2"
        maxLength={REASON_MAX}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
