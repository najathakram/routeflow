import type { InvoiceStatus } from "@prisma/client";
import { isPaidAtSale, type PaidAtSaleInvoice } from "@routeflow/pricing";
import {
  REMITTANCE_FIELDS,
  type RemittanceConfig,
  type RemittanceField,
} from "./system-config.service";

/**
 * W-1475 S4a / W-1486 PR-5: the ONE builder for the "How to pay" rows a customer document prints (statements now,
 * invoices when W-1486 PR-5 lands and imports this file). The rows come from the remittance tab (`remittance.config`),
 * in `REMITTANCE_FIELDS` order, with the tab's own labels (SA-C 7288159670 and 7290998993 C9). An empty field prints no
 * row, and the tab's Notes field prints last with no label (a second "Notes" heading would clash with the invoice's own
 * Notes). Values are plain text: no renderer interprets markup in them.
 */
export interface HowToPayRow {
  field: RemittanceField;
  /** null for the unlabelled Notes line */
  label: string | null;
  value: string;
}

/** The remittance tab's labels (`apps/web/app/(dashboard)/settings/page.tsx`, the How to pay tab). */
export const HOW_TO_PAY_LABELS: Record<RemittanceField, string | null> = {
  payToName: "Pay to",
  bankName: "Bank name",
  accountName: "Account name",
  accountNumber: "Account number",
  routingNumber: "Routing number",
  achInstructions: "ACH instructions",
  wireInstructions: "Wire instructions",
  checkInstructions: "Paying by check",
  mailingAddress: "Mailing address (for checks)",
  notes: null,
};

export function howToPayRows(cfg: RemittanceConfig): HowToPayRow[] {
  return REMITTANCE_FIELDS.flatMap((field) => {
    const value = cfg[field]?.trim();
    return value ? [{ field, label: HOW_TO_PAY_LABELS[field], value }] : [];
  });
}

/**
 * Does an invoice in this state still ask to be paid? A `Record<InvoiceStatus, …>` so a new status fails type-check
 * until someone decides it here (L-072: never a hand-typed list of enum values).
 */
const ASKS_FOR_PAYMENT: Record<InvoiceStatus, boolean> = {
  DRAFT: true,
  SENT: true,
  VIEWED: true,
  PARTIAL: true,
  OVERDUE: true,
  PAID: false,
  VOID: false,
  WRITTEN_OFF: false,
};

/**
 * The invoice rule (W-1486 R6): may this invoice print payment instructions? Not when it is closed or was paid at the
 * counter. Statements do not use it: a statement prints the rows whenever a remittance field is set (W-1475 R9).
 */
export function howToPayApplies(inv: PaidAtSaleInvoice & { status: string }): boolean {
  // A status this build does not know asks for nothing (the conservative answer).
  return (
    !isPaidAtSale(inv) &&
    (ASKS_FOR_PAYMENT as Partial<Record<string, boolean>>)[inv.status] === true
  );
}
