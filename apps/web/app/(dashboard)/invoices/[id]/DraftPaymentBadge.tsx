import * as React from "react";
import { Clock } from "lucide-react";

/**
 * F03/R2 (REG-B11) — a payment recorded with `status: "DRAFT"` has NOT been
 * confirmed and is excluded from every CONFIRMED_PAYMENT sum on the server
 * (balanceDue, dashboards, PDF, email — invoices.service.ts's payment
 * predicate). Money still owed can otherwise look paid here, so the row must
 * say so instead of rendering identically to a confirmed payment.
 */
export function DraftPaymentBadge() {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-700"
      title="Not yet confirmed — this amount is not counted toward the balance due"
    >
      <Clock className="h-3 w-3" />
      Draft — unconfirmed
    </span>
  );
}
