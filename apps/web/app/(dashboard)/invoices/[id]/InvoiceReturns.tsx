"use client";

import Link from "next/link";
import type { InlineReturnRecord } from "@routeflow/types";
import { Card } from "@routeflow/ui/web";
import { openCreditBalance, useCreditNote } from "@/lib/api/credit-notes";
import { useDeniedGroupsState } from "@/lib/api/my-permissions";
import { usePlanFlag } from "@/lib/api/plan-flags";
import type { Invoice } from "@/lib/api/invoices";
import { useReturns, type Return } from "@/lib/api/returns";
import { planFlagVisible } from "@/lib/plan-gated-nav";
import { orderLineName } from "@/lib/product-display";
import { returnedItemQtyText } from "@/lib/return-line-qty";
import { fmtDate } from "@/lib/formatting";
import { formatMoney } from "@/lib/format";
import { savedReturnAmount } from "@/lib/saved-return-amount";
import { useReturnsAllowed } from "../../customers/[id]/_components/CustomerReturnsTab";

/** W-3140: the returns of this invoice's sale, so a paid invoice shows that goods already came back. Reads only. */
export function useSaleReturns(orderId?: string | null) {
  const allowed = useReturnsAllowed();
  const { data, isError, isFetching, isPaused } = useReturns(
    { orderId: orderId ?? "", kind: "ALL", limit: 50 },
    { enabled: allowed && !!orderId },
  );
  const on = allowed && !!orderId;
  const fresh = !isError && !isFetching && !isPaused;
  return { list: on ? data?.data : undefined, failed: on && isError, fresh };
}

const dead = (r: Return) => r.status === "CANCELLED" || r.status === "REJECTED";
/** Only asked for: not received yet. */
const asked = (r: Return) => ["PENDING", "APPROVED", "IN_TRANSIT"].includes(r.status);
/** As sold ("2 Cases", "25 pcs (…)"): a standard return counts in the order line's own unit, not in pieces. */
const qtyOf = (r: Return) => {
  // a return priced in parts stores a product twice: one count per product and unit, as a big count is printed (a part
  // never billed has no line and reads "pcs", as a plain line does)
  const sums = new Map<unknown, Return["items"][number]>();
  for (const i of r.items) {
    const unit = returnedItemQtyText({ ...i, qty: 1e6, kind: r.kind });
    // a standard return's old lines print a bare number in their own unit
    const own = r.kind !== "INLINE" && [i.line?.unitLabel, i.line?.unitsPerBox];
    const key = i.productId ? JSON.stringify([i.productId, unit, own]) : i;
    const had = sums.get(key);
    sums.set(key, had ? { ...had, qty: Number(had.qty) + Number(i.qty) } : i);
  }
  return [...sums.values()]
    .map((i) => {
      const qty = returnedItemQtyText({ ...i, kind: r.kind });
      const name = r.items.length > 1 && orderLineName(i);
      return name ? `${name} ${qty}` : qty;
    })
    .join(", ");
};
const TENDER = { CASH: "in cash", CARD: "to the card", CHECK: "by check" };

/** What happened with a return's money, without the memo (the dialog's sentence, and a row with no memo). */
function moneyOf(r: Return, withTender = true, fresh = true): string {
  if (r.holdReason && !r.creditNoteId) return "waiting for approval";
  // no amount before a refund or without a memo: then the split stored at the save, which is what the server pays
  const amount = savedReturnAmount(r as unknown as InlineReturnRecord);
  const sum = amount === null ? "" : `${formatMoney(amount)} `;
  if (r.creditNoteId) return `${sum}credited`;
  if (r.kind === "INLINE" && r.status === "RECEIVED" && !r.refundMethod && amount === 0)
    return "no credit";
  if (r.refundMethod !== "EXTERNAL_REFUND") return r.status.toLowerCase().replace("_", " ");
  if (!r.refundedAt) return `${sum}refund${fresh ? " not recorded yet" : ""}`; // a late list may be from before it
  return `${sum}refunded${withTender && r.refundTender ? ` ${TENDER[r.refundTender]}` : ""}`;
}

export function alreadyReturned(returns: Return[], fresh = true): string {
  const past = returns.filter((r) => !dead(r) && !asked(r));
  const each = past.map(
    (r) => `${qtyOf(r)} on ${fmtDate(r.createdAt)}, ${moneyOf(r, false, fresh)}`,
  );
  const open = returns.filter(asked).map(qtyOf);
  return (
    (each.length ? ` Already returned: ${each.join("; ")}.` : "") +
    (open.length ? ` Asked for, not back yet: ${open.join("; ")}.` : "")
  );
}

/** Where the memo's money went: each invoice by name, so two invoices of one sale can't read it twice. */
type Row = { ret: Return; invoiceId: string; memos: boolean; fresh: boolean };
function Money({ ret, invoiceId, memos, fresh }: Row) {
  const { data: memo } = useCreditNote(memos && !dead(ret) ? (ret.creditNoteId ?? "") : "");
  if (dead(ret)) return <>{ret.status === "CANCELLED" ? "Cancelled" : "Rejected"}</>;
  const uses = (memo?.uses ?? []).filter((u) => u.status === "LIVE");
  if (!memo || !("uses" in memo)) return <>{moneyOf(ret, true, fresh)}</>;
  const left = openCreditBalance(memo);
  const parts = uses.map(
    (u) =>
      `${formatMoney(u.amount)} came off ${u.invoiceId === invoiceId ? "this invoice" : u.invoiceNumber}`,
  );
  if (memo.paidOut) parts.push(`${formatMoney(memo.paidOut)} paid out`);
  if (left > 0) parts.push(`${formatMoney(left)} left as credit`);
  // old rows only: a live return whose memo was voided
  if (memo.status === "VOID" && !parts.length) return <>{`${moneyOf(ret)}, credit memo voided`}</>;
  return <>{parts.length ? parts.join(", ") : moneyOf(ret)}</>;
}

export function InvoiceReturns({ invoice }: { invoice: Invoice }) {
  const { list: returns = [], fresh } = useSaleReturns(invoice.orderId);
  const { denied } = useDeniedGroupsState();
  // read here, not in a row: a reader that mounts after a failed flag read refetches it, which hides the card, for ever
  const memos = planFlagVisible(usePlanFlag("flag.credit_notes")); // a plan without memos is not asked
  // where the money went is on the credit memo (FINANCE): without it, no card rather than a 403
  if (returns.length === 0 || denied.includes("FINANCE")) return null;
  return (
    <Card title="Returns of this sale">
      <p className="mb-2 text-xs text-navy/70">
        Returns belong to the sale, so every invoice of the sale shows the same lines.
      </p>
      <ul className="space-y-1 text-sm text-navy/70">
        {returns.map((ret) => (
          <li key={ret.id} data-testid="invoice-return-row">
            {fmtDate(ret.createdAt)} ·{" "}
            <Link
              href={`/returns/${ret.id}`}
              className="inline-flex items-center font-mono text-brand-600 hover:underline max-lg:min-h-11"
            >
              #{ret.returnNumber}
            </Link>{" "}
            · {qtyOf(ret)} · <Money ret={ret} invoiceId={invoice.id} memos={memos} fresh={fresh} />
          </li>
        ))}
      </ul>
    </Card>
  );
}
