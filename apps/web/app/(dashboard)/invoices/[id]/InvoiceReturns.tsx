"use client";

import Link from "next/link";
import { refundAmountOf } from "@routeflow/returns";
import { Card } from "@routeflow/ui/web";
import { useCreditNote } from "@/lib/api/credit-notes";
import type { Invoice } from "@/lib/api/invoices";
import { useReturns, type Return } from "@/lib/api/returns";
import { fmtDate } from "@/lib/formatting";
import { formatMoney } from "@/lib/format";
import { useReturnsAllowed } from "../../customers/[id]/_components/CustomerReturnsTab";

/** W-3140: the returns of this invoice's sale, so a paid invoice shows that goods already came back. Reads only. */
export function useSaleReturns(orderId?: string | null) {
  const allowed = useReturnsAllowed();
  const { data } = useReturns(
    { orderId: orderId ?? "", kind: "ALL", limit: 50 },
    { enabled: allowed && !!orderId },
  );
  return allowed && orderId ? (data?.data ?? []) : [];
}

const dead = (r: Return) => r.status === "CANCELLED" || r.status === "REJECTED";
const piecesOf = (r: Return) => {
  const n = r.items.reduce((sum, i) => sum + Number(i.qty), 0);
  return `${n} ${n === 1 ? "piece" : "pieces"}`;
};
const TENDER = { CASH: "in cash", CARD: "to the card", CHECK: "by check" };

/** What happened with a return's money, without the memo (the dialog's sentence, and a row with no memo). */
function moneyOf(r: Return): string {
  if (r.holdReason && !r.creditNoteId) return "waiting for approval";
  const amount = refundAmountOf(r.refundAmount);
  const sum = amount === null ? "" : `${formatMoney(amount)} `;
  if (r.creditNoteId) return `${sum}credited`;
  if (r.refundMethod !== "EXTERNAL_REFUND") return r.status.toLowerCase().replace("_", " ");
  if (!r.refundedAt) return `${sum}refund not recorded yet`;
  return `${sum}refunded${r.refundTender ? ` ${TENDER[r.refundTender]}` : ""}`;
}

export function alreadyReturned(returns: Return[]): string {
  const past = returns.filter((r) => !dead(r));
  const each = past.map((r) => `${piecesOf(r)} on ${fmtDate(r.createdAt)}, ${moneyOf(r)}`);
  return each.length ? ` Already returned: ${each.join("; ")}.` : "";
}

/** Where the memo's money went: each invoice by name, so two invoices of one sale can't read it twice. */
function Money({ ret, invoiceId }: { ret: Return; invoiceId: string }) {
  const { data: memo } = useCreditNote(dead(ret) ? "" : (ret.creditNoteId ?? ""));
  if (dead(ret)) return <>{ret.status === "CANCELLED" ? "Cancelled" : "Rejected"}</>;
  const uses = (memo?.uses ?? []).filter((u) => u.status === "LIVE");
  if (!memo || !("uses" in memo)) return <>{moneyOf(ret)}</>;
  const left = Number(memo.amount) - Number(memo.amountUsed);
  const parts = uses.map(
    (u) =>
      `${formatMoney(u.amount)} came off ${u.invoiceId === invoiceId ? "this invoice" : u.invoiceNumber}`,
  );
  if (left > 0.004) parts.push(`${formatMoney(left)} store credit`);
  return <>{parts.length ? parts.join(", ") : moneyOf(ret)}</>;
}

export function InvoiceReturns({ invoice }: { invoice: Invoice }) {
  const returns = useSaleReturns(invoice.orderId);
  if (returns.length === 0) return null;
  return (
    <Card title="Returns of this sale">
      <ul className="space-y-1 text-sm text-navy/70">
        {returns.map((ret) => (
          <li key={ret.id} data-testid="invoice-return-row">
            {fmtDate(ret.createdAt)} ·{" "}
            <Link href={`/returns/${ret.id}`} className="font-mono text-brand-600 hover:underline">
              #{ret.returnNumber}
            </Link>{" "}
            · {piecesOf(ret)} · <Money ret={ret} invoiceId={invoice.id} />
          </li>
        ))}
      </ul>
    </Card>
  );
}
