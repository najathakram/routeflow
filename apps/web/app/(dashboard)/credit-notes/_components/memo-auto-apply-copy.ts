import { roundMoney } from "@routeflow/pricing";
import type { MemoAutoApplyResult } from "@routeflow/types";
import { fmt } from "@/lib/formatting";
import { offersUseOn } from "./memo-invoice-status";

/**
 * B1660 PR-3d (R-1616 / R-1652): the words for "Automatically apply credits". Pure: every figure is the server's
 * (`MemoAutoApplyResult`, the saved memo's amount); the only arithmetic is the one R-1655 allows, settle's share of a
 * products memo = amount - remaining - sum(applications), because `applications` lists only what the pass placed.
 */

export interface UnpaidInvoice {
  invoiceNumber: string;
  issueDate?: string | null;
}

/**
 * The invoice the pass will reach first: the customer's oldest unpaid one (issue date, then invoice number), the same
 * order the server uses. `complete` = the list holds every invoice (never a truncated page), so naming one is safe.
 */
export function oldestUnpaid(invoices: UnpaidInvoice[], complete: boolean): UnpaidInvoice | null {
  if (!complete || invoices.length === 0) return null;
  return [...invoices].sort((a, b) => {
    const d = String(a.issueDate ?? "").localeCompare(String(b.issueDate ?? ""));
    return d !== 0 ? d : a.invoiceNumber.localeCompare(b.invoiceNumber);
  })[0];
}

/** The one line under Save (amount mode), setting ON. `oldest` null = none unpaid, or the list is not complete. */
export function beforeSaveLine(
  customerName: string,
  oldest: UnpaidInvoice | null,
  hasUnpaid: boolean,
): string {
  if (!hasUnpaid) {
    return `Automatically apply credits is on. ${customerName} has no unpaid invoices, so this credit stays on the account.`;
  }
  return `Automatically apply credits is on. This credit goes to ${customerName}'s oldest unpaid invoice first${
    oldest ? ` (${oldest.invoiceNumber})` : ""
  }.`;
}

export interface Origin {
  id: string;
  invoiceNumber: string;
  status?: string;
}

export interface AfterSaveCopy {
  lines: string[];
  /** "Use on INV-n instead": only when the credit did not reach the origin and the apply dialog and server take it. */
  useOnInstead: Origin | null;
}

/** Unpaid invoices exist but none may take a credit now: the credit stays on the account, and why. */
const heldBack = (customerName: string) =>
  `${customerName}'s unpaid invoices can't take a credit right now (for example, a price review is open on them), so it stays on the account.`;

const placed = (r: MemoAutoApplyResult) =>
  r.applications.map((a) => ({ invoiceNumber: a.invoiceNumber, applied: a.applied }));

function usedLine(
  creditNoteNumber: string,
  parts: Array<{ invoiceNumber: string; applied: number }>,
  oldestFirst: boolean,
): string {
  if (parts.length > 2) {
    const total = roundMoney(parts.reduce((s, p) => s + p.applied, 0));
    return `Used ${fmt(total)} on ${parts.length} invoices.`;
  }
  const named = parts.map((p) => `${p.invoiceNumber}, ${fmt(p.applied)}`);
  return `${creditNoteNumber} was used on ${named.join(", and ")}${oldestFirst && parts.length > 1 ? " (oldest first)" : ""}.`;
}

/**
 * After an AMOUNT save with the setting ON and a pass that ran (`enabled`, not `failed`). The pass alone placed the
 * credit, so "(oldest first)" is always true. R-1619: "wasn't used on INV-n" and "Use on INV-n instead" appear only when
 * `offersUseOn(origin.status)`; a paid origin is never named.
 */
export function amountAfterSave(args: {
  result: MemoAutoApplyResult;
  creditNoteNumber: string;
  customerName: string;
  origin?: Origin | null;
}): AfterSaveCopy {
  const { result, creditNoteNumber, customerName, origin } = args;
  const lines: string[] = [];
  const parts = placed(result);
  const originOpen = !!origin && offersUseOn(origin.status);
  let useOnInstead: Origin | null = null;

  if (parts.length > 0) {
    lines.push(usedLine(creditNoteNumber, parts, true));
    if (result.remaining > 0.001)
      lines.push(`${fmt(result.remaining)} is still on ${customerName}'s account.`);
    if (originOpen && origin && !result.applications.some((a) => a.invoiceId === origin.id)) {
      lines.push(`It wasn't used on ${origin.invoiceNumber} because older invoices are unpaid.`);
      useOnInstead = origin;
    }
  } else if (result.noUnpaidInvoices) {
    lines.push(`${customerName} has no unpaid invoices.`);
    lines.push(`${creditNoteNumber} is on ${customerName}'s account.`);
  } else {
    // unpaid invoices exist, but every one is held or blocked (a price review, an earlier unapply): say so, never "no
    // unpaid invoices". "Use on INV-n" is not offered: the same hold would refuse it.
    lines.push(`${creditNoteNumber} is on ${customerName}'s account.`);
    lines.push(heldBack(customerName));
  }
  return { lines, useOnInstead };
}

/**
 * After a PRODUCTS save with the setting ON. `amount` is the memo's amount (the saved memo's). The capture's own settle
 * placed `settled` = amount - remaining - sum(applications) on the carrying order's invoice (R-1655: never derived any
 * other way); `settledInvoice` names it when the form knows it (the chosen "For invoice"). "(oldest first)" is written
 * only when the pass placed every dollar. A held note reads as kept for its order; never "wasn't used on INV-n".
 */
export function productsAfterSave(args: {
  result: MemoAutoApplyResult;
  creditNoteNumber: string;
  customerName: string;
  amount: number;
  settledInvoiceNumber?: string | null;
}): string[] {
  const { result, creditNoteNumber, customerName, amount, settledInvoiceNumber } = args;
  if (result.held) {
    return [
      `${creditNoteNumber} is kept for ${customerName}'s open order and will be used on its invoice.`,
    ];
  }
  const passTotal = roundMoney(result.applications.reduce((s, a) => s + a.applied, 0));
  const settled = roundMoney(amount - result.remaining - passTotal);
  const parts: Array<{ invoiceNumber: string; applied: number }> = [];
  if (settled > 0.001)
    parts.push({
      invoiceNumber: settledInvoiceNumber ?? "the invoice for this order",
      applied: settled,
    });
  parts.push(...placed(result));
  const lines: string[] = [];
  if (parts.length > 0) {
    const passPlacedAll = settled <= 0.001 && result.remaining <= 0.001;
    lines.push(usedLine(creditNoteNumber, parts, passPlacedAll));
  }
  if (result.remaining > 0.001)
    lines.push(`${fmt(result.remaining)} is still on ${customerName}'s account.`);
  if (result.noUnpaidInvoices && result.remaining > 0.001)
    lines.push(`${customerName} has no unpaid invoices.`);
  else if (result.applications.length === 0 && result.remaining > 0.001)
    lines.push(heldBack(customerName));
  return lines;
}
