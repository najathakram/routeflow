import { VendorBillStatus } from "@prisma/client";
import { roundMoney, sumSignedMoney } from "@routeflow/pricing";
import { PrismaService } from "../prisma/prisma.service";
import { RECEIVED_METHOD_FILTER } from "../invoices/payment-predicates";
import { chunks } from "./id-chunks";

/**
 * W-3675: a stock purchase entered as an expense also makes a supplier bill (`Expense.vendorBillId`), so one purchase
 * sits in the books twice. The one rule that counts it once:
 * - profit and expense reports leave the expense out while its bill stands: the goods reach profit as cost when sold;
 * - cash flow keeps the expense and leaves out the payments on its bill, up to the expense's amount.
 * The column has no database link: a bill that was voided or deleted leaves its id behind, and then the expense counts.
 */
type Db = ReturnType<PrismaService["forTenant"]>;

const inChunks = async <T>(ids: string[], read: (ids: string[]) => Promise<T[]>): Promise<T[]> =>
  (await Promise.all(chunks([...new Set(ids)]).map(read))).flat();

/** The expenses a profit or expense report counts: those with no bill, or whose bill is void or gone. */
export async function withoutBilledPurchases<T extends { vendorBillId: string | null }>(
  db: Db,
  tenantId: string,
  expenses: T[],
): Promise<T[]> {
  const standing = await inChunks(
    expenses.flatMap((e) => e.vendorBillId ?? []),
    (ids) =>
      db.vendorBill.findMany({
        where: { tenantId, id: { in: ids }, status: { not: VendorBillStatus.VOID } },
        select: { id: true },
      }),
  );
  const billIds = new Set(standing.map((b) => b.id));
  return expenses.filter((e) => !e.vendorBillId || !billIds.has(e.vendorBillId));
}

/**
 * What these cash bill payments add to money out, beside the expenses. A bill made from an expense is money the expense
 * already counts; when more than the expense was paid on it, the part above counts on the day it was paid, so over all
 * days money out is the larger of the two. The bill's status is not asked: cash flow counts the expense either way.
 */
export async function billCashOut(
  db: Db,
  tenantId: string,
  payments: { id: string; vendorBillId: string; amount: unknown }[],
): Promise<number> {
  const own = await inChunks(
    payments.map((p) => p.vendorBillId),
    (ids) =>
      db.expense.findMany({
        where: { tenantId, deletedAt: null, vendorBillId: { in: ids } },
        select: { vendorBillId: true, amount: true },
      }),
  );
  const covered = new Map(own.map((e) => [e.vendorBillId as string, Number(e.amount)]));
  // every payment of those bills, not only the period's: an earlier one may have used the expense up
  const history = await inChunks([...covered.keys()], (ids) =>
    db.billPayment.findMany({
      where: { tenantId, vendorBillId: { in: ids }, method: RECEIVED_METHOD_FILTER },
      select: { id: true, vendorBillId: true, amount: true },
      orderBy: [{ paidAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    }),
  );
  const above = new Map<string, number>();
  for (const p of history) {
    const left = covered.get(p.vendorBillId) ?? 0;
    const used = Math.min(left, Number(p.amount));
    covered.set(p.vendorBillId, roundMoney(left - used));
    above.set(p.id, roundMoney(Number(p.amount) - used));
  }
  return sumSignedMoney(
    payments.map((p) => (covered.has(p.vendorBillId) ? (above.get(p.id) ?? 0) : Number(p.amount))),
  );
}
