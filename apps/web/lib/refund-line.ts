import type { PaymentMethod, RefundHistoryLine } from "@routeflow/types";
import { fmt } from "@/lib/formatting";

const HOW: Record<PaymentMethod, string> = {
  CASH: "cash",
  CHECK: "check",
  ZELLE: "Zelle",
  ACH: "bank transfer",
  CREDIT_CARD: "card",
  OTHER: "other payment",
  CREDIT_NOTE: "other payment", // never a payout tender; kept so the map is complete
  ADVANCE: "other payment",
};

/** "in cash", or "by check 1042" (SA-1552 PR5, owner Q4): the way the money left, then its reference. */
export function refundHow(tender: string | null, reference: string | null): string {
  if (tender === "CASH") return "in cash";
  return `by ${HOW[tender as PaymentMethod] ?? "other payment"}${reference ? ` ${reference}` : ""}`;
}

/**
 * One line per refund: "Refunded $40.00 by check 1042 · Pat · Dec 14, 2026". The day is the business's own (`zone`); with no zone
 * yet the day is left off rather than shown on the browser's clock. A cancelled one says so and moved no money.
 */
export function refundLineText(l: RefundHistoryLine, zone: string | undefined): string {
  const day = zone
    ? new Date(l.at).toLocaleDateString("en-US", {
        timeZone: zone,
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : null;
  const head =
    l.status === "CANCELLED"
      ? `Refund of ${fmt(l.amount)} cancelled`
      : `Refunded ${fmt(l.amount)} ${refundHow(l.tender, l.reference)}`;
  return [head, l.by, day].filter(Boolean).join(" · ");
}
