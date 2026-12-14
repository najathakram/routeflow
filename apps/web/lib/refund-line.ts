import { refundHow, type RefundHistoryLine } from "@routeflow/types";
import { fmt } from "@/lib/formatting";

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

/** The memo page's words for an APPLIED memo that had money refunded: the badge (null = unchanged) and the sentence. */
export function appliedMemoWords(
  paidOut: number | undefined,
  applied: number | undefined,
): { badge: string | null; sentence: string } {
  const refunded = paidOut ?? 0;
  if (refunded <= 0) return { badge: null, sentence: "This credit memo has been applied." };
  if ((applied ?? 0) <= 0.001)
    return { badge: "Refunded", sentence: "This credit memo has been refunded." };
  return {
    badge: null,
    sentence: `This credit memo has been used: ${fmt(applied ?? 0)} applied, ${fmt(refunded)} refunded.`,
  };
}
