import { InternalServerErrorException } from "@nestjs/common";
import {
  billedChargeLines,
  roundMoney,
  storedTaxRatePercent,
  sumConfirmed,
} from "@routeflow/pricing";
import type {
  CounterSalePaymentMethod,
  CounterSaleResponse,
  CounterTenderSplitFields,
  DuplicatePaymentRefExisting,
} from "@routeflow/types";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import type { CounterSaleDto } from "./counter-sale.dto";
import type { CounterReturnSplit } from "./counter-sale-today";
import { duplicateCause } from "./counter-duplicate-ref";
import { rollupToCollect, toCollectState } from "../../invoices/to-collect";

export type InvoiceRow = {
  id: string;
  invoiceNumber?: string;
  /** the stored status and payment intent: "To collect" is derived from them on every read (SA-1026) */
  status?: string;
  expectedPaymentMethod?: string | null;
  total: unknown;
  /** the stored lines: the rate the tax rate is read from (`storedTaxRatePercent`) and the price facts a receipt strikes a list price from */
  items?: Array<{
    id?: string;
    createdAt?: Date | string;
    /** the order line this invoice line came from: its scan `position` is the order the clerk rang the lines in */
    orderItem?: { position?: number | null } | null;
    taxRate?: unknown;
    productId?: string | null;
    unitPrice?: unknown;
    originalPrice?: unknown;
    priceType?: string | null;
    /** the levy this line billed (0 for an exempt customer) and its category: the receipt names it (CQ-03) */
    categoryTaxAmount?: unknown;
    trackedCategoryId?: string | null;
    trackedCategory?: { id?: string | null; name?: string | null; taxType?: string | null } | null;
    categoryTaxType?: string | null;
  }>;
  payments?: Array<{
    id: string;
    amount: unknown;
    method?: string;
    status?: string;
    /** the check number / card reference typed at the till (`Payment.reference`) */
    reference?: string | null;
    /** the credit note this payment applied (SA-1077: `counterReturnSplit` reads it from the same rows) */
    creditNoteId?: string | null;
  }>;
};

type ScanOrdered = {
  id?: string;
  createdAt?: Date | string;
  orderItem?: { position?: number | null } | null;
};

/**
 * Row 322a: the stored lines in the order the clerk SCANNED them: by the order line's `position` (a legacy line with none
 * comes after the positioned ones), then `createdAt`, then `id`. Lines created in one transaction share `createdAt` and the
 * id is a random uuid, so the database order alone is repeatable but arbitrary; the web's "first unused stored line of the
 * product" fallback is only meaningful against scan order. Stable: rows that tie keep the order they arrived in.
 */
export function inScanOrder<T extends ScanOrdered>(rows: readonly T[]): T[] {
  const time = (r: T) => (r.createdAt == null ? 0 : new Date(r.createdAt).getTime());
  return [...rows].sort((a, b) => {
    const pa = a.orderItem?.position ?? Number.POSITIVE_INFINITY;
    const pb = b.orderItem?.position ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) return pa < pb ? -1 : 1;
    if (time(a) !== time(b)) return time(a) - time(b);
    return (a.id ?? "") < (b.id ?? "") ? -1 : (a.id ?? "") > (b.id ?? "") ? 1 : 0;
  });
}

/**
 * A payment the counter itself took (cash / card / check): not a credit-note or advance application.
 * scan-ok: draft-payment-not-void — a replay asks "was a tender already recorded?", and a VOIDED one
 * does not count; the counter never writes a DRAFT payment (recordPayment's default status is PAID).
 */
export const isTender = (p: { method?: string; status?: string }) =>
  p.status !== "VOID" && p.method !== "CREDIT_NOTE" && p.method !== "ADVANCE";

/**
 * A counter-tender CASH row: the shared `isTender` (never voided, never a credit-note / advance application)
 * that is cash. The ONE definition behind both "does a CASH tender already anchor the stored tendered?" (the
 * tender write) and "which rows is the change measured against?" (the read-back).
 */
export const isCounterTenderCashRow = (p: { method?: string; status?: string }) =>
  isTender(p) && p.method === "CASH";

/**
 * SA-764: the change a reprint shows, from STORAGE alone: the stored cash tendered less the sale's OWN original
 * counter-tender CASH rows (`isCounterTenderCashRow`, summed with `sumConfirmed`: PAID rows only, never "today's
 * cash" or a method roll-up), so later rows can not move it. null when nothing was tendered, no cash tender
 * exists, or the result is negative (later cash on the sale, a shortfall replay): a negative change is never
 * served. Every figure is rounded to the cent.
 */
export function storedChange(
  tendered: unknown,
  payments: Array<{ amount: unknown; method?: string; status?: string }>,
): number | null {
  if (tendered == null) return null;
  const cash = payments.filter(isCounterTenderCashRow);
  if (cash.length === 0) return null;
  const change = roundMoney(roundMoney(Number(tendered)) - roundMoney(sumConfirmed(cash)));
  return change < 0 ? null : change;
}

/**
 * The ONE gate on serving change, shared by the POST / by-key read-back and the Today's-sales row so the two
 * can not drift: only a sale whose FIRST stored tender is CASH (the method the read-back derives from storage)
 * and that has nothing left to pay (`balanceDue <= 0`) serves a change, and then it is `storedChange`; else null.
 */
export function servedChange(
  tendered: unknown,
  payments: Array<{ amount: unknown; method?: string; status?: string }>,
  balanceDue: number,
): number | null {
  const firstTender = payments.find(isTender);
  if (!firstTender || counterMethodOf(firstTender.method) !== "CASH") return null;
  if (balanceDue > 0) return null;
  return storedChange(tendered, payments);
}

/**
 * Row 638 (SA-821): the gate on the tendered figure itself. `Order.counterCashTendered` is stored once and a later card retry
 * (or a sale left on account) never clears it, so it is served only while the sale holds a counter-tender CASH row it could
 * have been handed over for (`isCounterTenderCashRow`, the rows `storedChange` measures against); else null. A card-first sale
 * with a cash leg still serves it, as before. Shared by the POST / by-key response, the Today's-sales row and the receipt,
 * so the three can not drift.
 */
export function servedCashTendered(
  tendered: unknown,
  payments: Array<{ method?: string; status?: string }>,
): number | null {
  if (tendered == null || !payments.some(isCounterTenderCashRow)) return null;
  return roundMoney(Number(tendered));
}

/** W-713: the number on the sale's first CHECK tender (trimmed); undefined when there is no check tender or it has no number. */
export function checkReferenceOf(
  payments: ReadonlyArray<{ method?: string; status?: string; reference?: string | null }>,
): string | undefined {
  const check = payments.find((p) => isTender(p) && p.method === "CHECK");
  return check?.reference?.trim() || undefined;
}

/** The counter method of a stored tender (Prisma CREDIT_CARD reads back as CARD); undefined for any other. */
export function counterMethodOf(
  prismaMethod: string | undefined,
): CounterSalePaymentMethod | undefined {
  if (prismaMethod === "CASH") return "CASH";
  if (prismaMethod === "CREDIT_CARD") return "CARD";
  if (prismaMethod === "CHECK") return "CHECK";
  return undefined;
}

/**
 * The ONE read-back of a counter sale (L-167): the POST response and GET .../by-key/:key are both built
 * here, from STORED invoices and payments, so a recovered sale reads exactly like the call that rang it.
 *
 * - With the request's `payment` (POST): that method is echoed and the request's own rules apply (a throw
 *   part-way through the allocation is `planError`).
 * - Without it (by-key): the method is DERIVED from storage (first stored tender; none = ON_ACCOUNT, since no
 *   marker separates "left on account" from "tender failed" and nothing new is persisted), a stored tender
 *   that leaves balance owing is NOT recorded (it may be an interrupted allocation).
 * - Both: `change` is `servedChange` of the STORED tendered (CASH sale, nothing left to pay), never this call's request.
 */
export function buildCounterSaleResponse(input: {
  payment?: CounterSaleDto["payment"];
  order: {
    id: string;
    orderNumber: string | null;
    counterCashTendered?: unknown;
    /** `Order.tax`: served with the rate so the live receipt splits Tax from Adjustments like the reprint */
    tax?: unknown;
  } | null;
  invoices: InvoiceRow[];
  replayed: boolean;
  planError?: string;
  /** SA-837b: the existing payment a refused duplicate reference repeats (the response then names the cause). */
  duplicate?: DuplicatePaymentRefExisting;
  /** the tenant's configured rate in percent: a stored line rate is named only when it equals this */
  configuredTaxPercent?: number | null;
  /**
   * SA-1077 / W-1090: the sale's tender split from `counterReturnSplit` (the Today's row and the emailed receipt call the same
   * one), spread as it is. Nothing is worked out here; absent when the read failed, and the receipt then keeps its earlier words.
   */
  split?: CounterReturnSplit & Pick<CounterTenderSplitFields, "returnItems">;
  /** W-2719: `readReceiptProductTotals`' answer, spread as it is: empty unless the business picked the receipt. */
  totals?: Pick<CounterSaleResponse, "productTotals">;
}): CounterSaleResponse {
  const { payment, order, invoices, replayed, planError, duplicate } = input;
  const first = invoices[0];
  if (!order || !first) {
    throw new InternalServerErrorException(
      "The sale was created but its invoice could not be found. Open the order from the orders list.",
    );
  }
  const payments = invoices.flatMap((i) => i.payments ?? []);
  const total = roundMoney(invoices.reduce((s, i) => s + Number(i.total), 0));
  const paid = roundMoney(sumConfirmed(payments));
  const balanceDue = Math.max(0, roundMoney(total - paid));
  const firstTender = payments.find(isTender);
  const method: CounterSalePaymentMethod | undefined = payment
    ? payment.method
    : firstTender
      ? counterMethodOf(firstTender.method)
      : "ON_ACCOUNT";

  let settled: boolean;
  let error = planError;
  if (payment) {
    // A throw part-way (a sibling invoice's allocation) can leave an EARLIER invoice's tender stored while
    // balance remains: that must never read as recorded, so a planError beats "a tender exists" (paid and
    // balanceDue still come from storage). A balance that storage shows fully covered is recorded regardless
    // (the loser of a race whose own recordPayment the invoice row lock refused).
    settled = method === "ON_ACCOUNT" || balanceDue <= 0 || (!planError && !!firstTender);
  } else {
    settled = method === "ON_ACCOUNT" || balanceDue <= 0;
    if (!settled) error = API_ERROR_CODES.COUNTER_PAYMENT_NOT_RECORDED;
  }

  // Change is handed back ONLY for a CASH sale whose STORED balance is fully covered (a replay must never read
  // an unpaid sibling's share as change); the same gate the Today's-sales row uses.
  const change = servedChange(order.counterCashTendered, payments, balanceDue);
  const cashTendered = servedCashTendered(order.counterCashTendered, payments);
  const checkReference = checkReferenceOf(payments);

  return {
    orderId: order.id,
    orderNumber: order.orderNumber ?? "",
    invoiceId: first.id,
    invoiceIds: invoices.map((i) => i.id), // SA-1026 B: the list `total` adds up, so the done screen's Print invoice matches it
    invoiceNumber: first.invoiceNumber ?? "",
    total,
    paid,
    balanceDue,
    ...(change != null ? { change } : {}),
    ...(firstTender ? { paymentId: firstTender.id } : {}),
    // W-713: the check number rides back so the receipt reads "Check #1042" (a check tender with a number only)
    ...(checkReference ? { checkReference } : {}),
    ...(method ? { method } : {}),
    paymentRecorded: settled,
    // SA-1026: read back from the stored rows (never echoed from the request), staff only
    toCollect: rollupToCollect(
      invoices.map((i) => toCollectState({ ...i, status: i.status ?? "" })),
    ),
    ...(!settled
      ? {
          paymentErrorCode: error ?? API_ERROR_CODES.COUNTER_PAYMENT_NOT_RECORDED,
          ...duplicateCause(duplicate),
        }
      : {}),
    ...(cashTendered != null ? { cashTendered } : {}),
    // ONE home for the rate (pricing): the same candidate the Today's row and the emailed receipt use
    ...(order.tax != null
      ? {
          tax: roundMoney(Number(order.tax)),
          // CQ-03: the deposit / excise the invoices billed, each its own named charge (never inside Tax)
          charges: billedChargeLines(invoices.flatMap((i) => i.items ?? [])),
          taxRatePercent: storedTaxRatePercent(
            invoices.map((i) => ({ lines: i.items ?? [] })),
            input.configuredTaxPercent,
          ),
        }
      : {}),
    // the stored lines' price facts, so the live receipt applies the invoices' own original-price rule (not the cart's tier price)
    lines: inScanOrder(invoices.flatMap((i) => i.items ?? [])).map((l) => ({
      productId: l.productId ?? null,
      unitPrice: roundMoney(Number(l.unitPrice ?? 0)),
      originalPrice: l.originalPrice == null ? null : roundMoney(Number(l.originalPrice)),
      priceType: l.priceType ?? "STANDARD",
    })),
    ...(input.split ? input.split : {}),
    ...input.totals,
    ...(replayed ? { replayed: true } : {}),
  };
}
