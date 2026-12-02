/**
 * #1529 (B87) / SA-517 PR-B: the new-invoice screen's OPT-IN deposit schedule, mirroring web's
 * new-invoice page exactly (apps/web/app/(dashboard)/invoices/new/page.tsx): all-or-nothing — a
 * percent without a due date, or a due date without a positive percent, blocks submit, and only a
 * complete deposit is sent. The 0.01–99.99 range is the server's (CreateInvoiceDto), as on web.
 * C-3 (owner box 2 = A, supersedes SA-517 item 3): picking a customer prefills the customer's deposit, else the
 * business default (`effectiveDepositPercent`, the server's own fold), due on the issue date.
 */
import { effectiveDepositPercent } from "@routeflow/pricing";

export type DepositErrors = { depositPercent?: string; depositDueDate?: string };

export function depositErrors(
  open: boolean,
  percent: number | null,
  dueDate: string,
): DepositErrors {
  const errs: DepositErrors = {};
  if (!open) return errs;
  if (percent != null && percent > 0 && !dueDate) {
    errs.depositDueDate = "Deposit due date is required.";
  }
  if (dueDate && !(percent != null && percent > 0)) {
    errs.depositPercent = "Enter a deposit percentage.";
  }
  return errs;
}

/** C-3: the deposit section's state right after a customer pick. */
export function depositPrefill(
  customerPct: number | string | null | undefined,
  tenantPct: number | string | null | undefined,
  issueDate: string,
): { open: boolean; percent: number | null; dueDate: string } {
  const percent = effectiveDepositPercent(customerPct, tenantPct);
  return percent != null
    ? { open: true, percent, dueDate: issueDate }
    : { open: false, percent: null, dueDate: "" };
}

/** `cleared` (C-3): staff touched the deposit and left it empty, so null is sent and the server applies no default. */
export function depositPayload(
  open: boolean,
  percent: number | null,
  dueDate: string,
  cleared = false,
): { depositPercent?: number | null; depositDueDate?: string } {
  if (open && percent != null && percent > 0 && dueDate) {
    return { depositPercent: percent, depositDueDate: dueDate };
  }
  return cleared ? { depositPercent: null } : {};
}
