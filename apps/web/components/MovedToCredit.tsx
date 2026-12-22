import * as React from "react";
import { movedToCreditWords } from "@routeflow/pricing";

/** W-2591: "Moved to credit" beside a payment that reads $0.00; nothing for any other row. */
export function MovedToCredit({
  payment,
}: {
  payment: { amount: number | string; status?: string | null };
}) {
  const words = movedToCreditWords(payment);
  return words ? <span className="text-xs font-normal text-navy/70">{words}</span> : null;
}
