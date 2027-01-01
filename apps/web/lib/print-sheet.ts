import * as React from "react";

/** The body class that, under `@media print`, hides every other portal so the page prints only one window (app/shell.css). */
const PRINT_BODY_CLASS = "z-report-open";

/**
 * A Modal that prints alone: a full-screen sheet on a phone, a centred dialog from `sm` up. `z-report-print-root` marks the
 * one portal that stays while the body class above is set.
 */
export const PRINT_SHEET_CLASS = [
  "z-report-print-root",
  "left-0 top-0 h-[100dvh] max-h-none w-screen max-w-none translate-x-0 translate-y-0 rounded-none p-4",
  "sm:left-1/2 sm:top-1/2 sm:h-auto sm:max-h-[92vh] sm:w-full sm:max-w-lg sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:p-6",
  // printing: a plain flowing page, not a fixed full-height sheet; the title stays, the X goes
  "print:static print:left-auto print:top-auto print:h-auto print:max-h-none print:w-full print:max-w-none print:translate-x-0 print:translate-y-0 print:overflow-visible print:rounded-none print:p-0 print:shadow-none print:[&_[aria-label=Close]]:hidden",
  // a scroll box is never split over pages: a long one prints as a flowing block
  "print:block print:[&>div]:overflow-visible",
].join(" ");

/** While `open`, the page prints ONLY the window that wears `PRINT_SHEET_CLASS`. */
export function usePrintOnlySheet(open: boolean) {
  React.useEffect(() => {
    if (!open) return;
    document.body.classList.add(PRINT_BODY_CLASS);
    return () => document.body.classList.remove(PRINT_BODY_CLASS);
  }, [open]);
}
