/**
 * The PDF's words for how a refund left. The API cannot value-import @routeflow/types (compiled-API boot guard), so this is
 * the API copy of `refundHow` in packages/types/api/refund-history.ts; refund-history-lines.spec.ts pins the two equal.
 */
const HOW: Record<string, string> = {
  CHECK: "check",
  ZELLE: "Zelle",
  ACH: "bank transfer",
  CREDIT_CARD: "card",
};

export function refundHow(tender: string | null, reference: string | null): string {
  if (tender === "CASH") return "in cash";
  return `by ${HOW[tender ?? ""] ?? "other payment"}${reference ? ` ${reference}` : ""}`;
}
