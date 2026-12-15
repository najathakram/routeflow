import { InvoiceStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import { POST_DELIVERY_ORDER_STATUSES } from "../common/terminal-order-statuses";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import type { TxOrClient } from "../prisma/prisma.service";
import { filterAvailableAdvances } from "./available-credit";

/**
 * W-2158 (panel 2026-12-15-w2168-w2158, PR B2), DRY RUN: reads only. A customer with an AVAILABLE advance
 * (`filterAvailableAdvances`, the one spendability rule) and an invoice on a post-delivery order (the app's own
 * POST_DELIVERY_ORDER_STATUSES: DELIVERED and REFUSED, asked of the order's status, never of a date, so the pending-mirror
 * DRAFT made at placement and rebuilt at delivery counts) that is DRAFT or open (OPEN_INVOICE_STATUSES: SENT, VIEWED,
 * PARTIAL, OVERDUE). The dates only feed the confidence. Nothing names the draft an
 * advance was meant for, so each pair is matched by customer, amount and date: HIGH = advance equals the amount still due and
 * the two dates are within DATE_WINDOW_DAYS; MEDIUM = equal amount (dates far apart) or the advance fits in the amount due with
 * close dates; LOW = same customer only.
 */
export const DATE_WINDOW_DAYS = 30;
const ORDER = ["HIGH", "MEDIUM", "LOW"] as const;

/** Pure: how well an advance (balance, received) matches an invoice (amount still due, created). */
export function pairConfidence(
  adv: { balance: number; receivedAt: Date },
  inv: { due: number; createdAt: Date },
): (typeof ORDER)[number] {
  const exact = Math.abs(roundMoney(adv.balance - inv.due)) < 0.005;
  const close =
    Math.abs(inv.createdAt.getTime() - adv.receivedAt.getTime()) <= DATE_WINDOW_DAYS * 86_400_000;
  if (exact && close) return "HIGH";
  return exact || (close && adv.balance <= inv.due) ? "MEDIUM" : "LOW";
}

export interface AdvancePair {
  customerId: string;
  advanceId: string;
  advanceBalance: number;
  invoiceId: string;
  invoiceNumber: string;
  invoiceStatus: string;
  amountDue: number;
  advanceReceivedAt: string;
  invoiceCreatedAt: string;
  confidence: (typeof ORDER)[number];
}

/** The owner's counts per confidence, and the warning that an advance repeats once per open invoice. */
export function summarizePairs(pairs: AdvancePair[]): string[] {
  const n = (c: (typeof ORDER)[number]) => pairs.filter((p) => p.confidence === c).length;
  return [
    `pairs by confidence: ${ORDER.map((c) => `${c}=${n(c)}`).join("  ")}`,
    "one advance repeats once per open invoice of its customer: do not sum advanceBalance.",
  ];
}

export async function findAdvanceInvoicePairs(db: TxOrClient) {
  const advances = await filterAvailableAdvances(
    db,
    await db.advancePayment.findMany({
      where: { balance: { gt: 0 } },
      select: {
        id: true,
        customerId: true,
        balance: true,
        receivedAt: true,
        sourcePaymentId: true,
      },
    }),
  );
  const invoices = await db.invoice.findMany({
    where: {
      customerId: { in: [...new Set(advances.map((a) => a.customerId))] },
      status: { in: [InvoiceStatus.DRAFT, ...OPEN_INVOICE_STATUSES] },
      order: { status: { in: [...POST_DELIVERY_ORDER_STATUSES] } },
    },
    select: {
      id: true,
      invoiceNumber: true,
      customerId: true,
      status: true,
      total: true,
      createdAt: true,
      payments: { select: { amount: true, status: true } },
    },
  });
  const pairs: AdvancePair[] = [];
  for (const inv of invoices) {
    const due = confirmedBalance(inv.total, inv.payments);
    for (const a of advances.filter((x) => x.customerId === inv.customerId)) {
      const advance = { balance: Number(a.balance), receivedAt: a.receivedAt };
      const confidence = pairConfidence(advance, { due, createdAt: inv.createdAt });
      pairs.push({
        customerId: inv.customerId,
        advanceId: a.id,
        advanceBalance: advance.balance,
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        invoiceStatus: inv.status,
        amountDue: due,
        advanceReceivedAt: a.receivedAt.toISOString().slice(0, 10),
        invoiceCreatedAt: inv.createdAt.toISOString().slice(0, 10),
        confidence,
      });
    }
  }
  return pairs.sort((x, y) => ORDER.indexOf(x.confidence) - ORDER.indexOf(y.confidence));
}
