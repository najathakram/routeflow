import * as React from "react";

/**
 * The label of a modal form field on the customer page, tied to its control by `htmlFor` (the control carries the same
 * `id`), so a screen reader names the field and a click on the label focuses it. Extracted so
 * customers/[id]/page.tsx (pinned by common/size-ratchet.spec.ts) does not grow by the wrapped label markup.
 */
export function FormFieldLabel({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-navy/80">
      {children}
    </label>
  );
}
