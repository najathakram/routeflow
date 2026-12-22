import { roundMoney } from "@routeflow/pricing";
import type { InvoiceRestated } from "@routeflow/types";
import { formatMoney } from "./format";

type Moved = Pick<InvoiceRestated, "creditReturned" | "creditCreated" | "creditUsed" | "memoUsed">;

/** W-2591: where the money of a changed invoice went, one short sentence per move; "" when none moved. */
export function creditMovedWords(rows: ReadonlyArray<Moved>): string {
  const sum = (key: keyof Moved) => roundMoney(rows.reduce((t, r) => t + (r[key] ?? 0), 0));
  const [returned, created, used, memo] = [
    sum("creditReturned"),
    sum("creditCreated"),
    sum("creditUsed"),
    sum("memoUsed"),
  ];
  return [
    returned > 0 && `${formatMoney(returned)} of applied credit went back to the customer.`,
    created > 0 && `${formatMoney(created)} is now customer credit.`,
    used > 0 && `${formatMoney(used)} of this invoice's credit was used.`,
    memo > 0 && `${formatMoney(memo)} of a credit memo was used.`,
  ]
    .filter(Boolean)
    .join(" ");
}
