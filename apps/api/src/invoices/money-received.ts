// W-2567 (B441): money received is what really came in that day. THE ONE home of that rule.
//
// Received = PAID rows that are not a credit memo and not a use of a LINKED credit (`sourcePaymentId` set), plus each
// linked credit at its FIRST amount on its source payment's own day. A linked credit counts only while its payment stands
// (PAID, or voided as MISAPPLIED, and so its whole payment group) and it is not reversed. A credit with no link (plain
// deposit, old overpayment) is unchanged: it counts when used.
import type { Prisma } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { loadAdvanceSpendability } from "../customers/available-credit";
import { NOT_REVERSED_ADVANCE_WHERE } from "../customers/advance-balance-write";
import { CONFIRMED_PAYMENT, RECEIVED_METHOD_FILTER } from "./payment-predicates";

type Filter = Prisma.InvoicePaymentWhereInput;

/** Drops a use of a linked credit. An ADVANCE row with no advance, or of an unlinked one, stays. */
const NOT_A_LINKED_USE: Filter = {
  OR: [{ advancePaymentId: null }, { advancePayment: { sourcePaymentId: null } }],
};

/** `filter` with one more condition; the caller's own top-level keys (the window's `OR`) stay where they are. */
const and = (filter: Filter, ...more: Filter[]): Filter => ({
  ...filter,
  AND: [...[filter.AND ?? []].flat(), ...more],
});

/** `db` is `prisma.forTenant()`. One read when the business (or customer) has no linked credit. */
export async function loadMoneyReceived(db: any, customerId?: string) {
  const rows: Array<{ amount: unknown; sourcePaymentId: string | null }> =
    await db.advancePayment.findMany({
      where: {
        sourcePaymentId: { not: null },
        ...NOT_REVERSED_ADVANCE_WHERE,
        ...(customerId ? { customerId } : {}),
      },
      select: { amount: true, sourcePaymentId: true },
    });
  const linked = rows.filter((r) => r.sourcePaymentId);
  const { spendable } = await loadAdvanceSpendability(db, linked); // the credit stands as its payment does
  /** Standing credit at its first amount, by source payment id. */
  const credits = new Map<string, number>();
  for (const row of linked) {
    if (!spendable({ balance: 0, sourcePaymentId: row.sourcePaymentId })) continue;
    const id = row.sourcePaymentId!;
    credits.set(id, roundMoney((credits.get(id) ?? 0) + Number(row.amount)));
  }
  const ids = [...credits.keys()];

  /** The credit of the source payments that match `filter` (no status in it: a MISAPPLIED source is VOID). */
  async function creditsOf(filter: Filter): Promise<number> {
    if (ids.length === 0) return 0;
    const sources: Array<{ id: string }> = await db.invoicePayment.findMany({
      where: and(filter, { id: { in: ids } }),
      select: { id: true },
    });
    return sources.reduce((s, p) => roundMoney(s + (credits.get(p.id) ?? 0)), 0);
  }

  return {
    creditsOf,
    /** The rows a received list or chart reads; pair each with `amountOf`. */
    where(filter: Filter): Filter {
      const base = { method: RECEIVED_METHOD_FILTER, ...filter };
      if (ids.length === 0) return { ...CONFIRMED_PAYMENT, ...and(base, NOT_A_LINKED_USE) };
      // a standing source that was voided as MISAPPLIED is listed too, for its credit
      return and(base, NOT_A_LINKED_USE, { OR: [{ ...CONFIRMED_PAYMENT }, { id: { in: ids } }] });
    },
    amountOf(row: { id: string; status?: string; amount: unknown }): number {
      const own = row.status === "VOID" ? 0 : Number(row.amount);
      const credit = credits.get(row.id);
      return credit === undefined ? own : roundMoney(own + credit);
    },
    async total(filter: Filter): Promise<number> {
      const agg = await db.invoicePayment.aggregate({
        where: {
          ...CONFIRMED_PAYMENT,
          method: RECEIVED_METHOD_FILTER,
          ...and(filter, NOT_A_LINKED_USE),
        },
        _sum: { amount: true },
      });
      const stored = Number(agg?._sum?.amount ?? 0);
      return ids.length === 0 ? stored : roundMoney(stored + (await creditsOf(filter)));
    },
  };
}
