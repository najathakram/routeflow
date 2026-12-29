/**
 * W-3361: one credit per sale. What the live "Record return"s of a sale credit is price x (billed minus kept): a piece handed over and
 * never billed gives nothing, and the newest return gives way first. Undoing one return changes that count for the others, so each
 * return whose count moved is priced again and its memo replaced. A sale that is right, or whose count isn't certain, writes nothing.
 */
import { HttpException } from "@nestjs/common";
import { PaymentMethod, UserRole, type Prisma } from "@prisma/client";
import { roundMoney, scaleFrozenSplit } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { FiledPeriod } from "../regulated/regulated-ledger.service";
import { movePaidOutInTx, takeCashOffInTx, type CashBill } from "./cash-left";
import type { InlineReturnsService } from "./inline-returns.service";
import type { QuoteInlineReturnItemDto } from "./dto/quote-inline-return.dto";
import { EXTERNAL_REFUND_METHOD } from "./inline-return-refund";
import { readNeverBilledGap } from "./never-billed-gap";
import { DEAD_RETURN_STATUSES } from "./return-statuses";

const EPS = 1e-6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const sumOf = <T>(rows: readonly T[], of: (row: T) => unknown) =>
  rows.reduce((n, row) => n + Number(of(row) ?? 0), 0);

const idsOf = (list: Array<string | null>) =>
  [...new Set(list)].filter((id): id is string => id != null);

type SaleReturn = Prisma.ReturnGetPayload<{ include: { items: true } }>;

/** One return whose memo changed. The caller announces it after its commit; nothing is sent from here. */
export interface SaleCreditChange {
  returnId: string;
  /** The memo it had, as voided; none when the return had credited nothing. */
  before: Awaited<ReturnType<CreditNotesService["cancelStandaloneInTx"]>>["voided"];
  /** The new memo as minted, or null when nothing is left to credit. */
  after: any;
}

export interface SaleCreditResult {
  changes: SaleCreditChange[];
  /** Paid out in cash for goods that aren't back and not billed: that return keeps its figures. */
  cash: number;
  amendedPeriod: FiledPeriod | null;
}

/** This return and every live return of the sales it is from, locked in id order. Returns the others. */
export async function lockReturnsOfSale(tx: any, returnId: string): Promise<string[]> {
  const rows: Array<{ id: string }> =
    (await tx.$queryRaw`SELECT id FROM "Return" WHERE id IN (
        SELECT ${returnId}
        UNION SELECT i."returnId" FROM "ReturnItem" mine JOIN "ReturnItem" i ON i."sourceOrderId" = mine."sourceOrderId" WHERE mine."returnId" = ${returnId}
        UNION SELECT r.id FROM "ReturnItem" mine JOIN "Return" r ON r."orderId" = mine."sourceOrderId" AND r.kind = 'STANDARD' WHERE mine."returnId" = ${returnId}
      ) AND (id = ${returnId} OR status NOT IN ('CANCELLED', 'REJECTED')) ORDER BY id FOR UPDATE`) ??
    [];
  return rows.map((r) => r.id).filter((id) => id !== returnId);
}

/** Every Order, Invoice and memo that settling these returns can write, for the caller's one sorted lock pass. */
export async function saleCreditTargets(tx: any, returnIds: string[]) {
  if (returnIds.length === 0) return { orderIds: [], invoiceIds: [], noteIds: [] };
  const returns: Array<Pick<SaleReturn, "orderId" | "creditNoteId" | "items">> =
    await tx.return.findMany({
      where: { id: { in: returnIds } },
      select: { orderId: true, creditNoteId: true, items: { select: { sourceOrderId: true } } },
    });
  const own = idsOf(returns.map((r) => r.creditNoteId));
  const sales = idsOf(returns.flatMap((r) => [r.orderId, ...r.items.map((i) => i.sourceOrderId)]));
  const [invoices, intents]: [any[], any[]] = await Promise.all([
    tx.invoice.findMany({
      where: {
        OR: [
          { orderId: { in: sales } },
          { payments: { some: { creditNoteId: { in: own } } } }, // where those memos were spent
        ],
      },
      select: { id: true, orderId: true, payments: { select: { creditNoteId: true } } },
    }),
    tx.orderCreditNote.findMany({
      where: { orderId: { in: sales } },
      select: { creditNoteId: true },
    }),
  ]);
  return {
    orderIds: idsOf([...sales, ...invoices.map((i) => i.orderId)]),
    invoiceIds: idsOf(invoices.map((i) => i.id)),
    noteIds: idsOf([
      ...own,
      ...intents.map((i) => i.creditNoteId),
      ...invoices.flatMap((i) => i.payments.map((p: any) => p.creditNoteId)),
    ]),
  };
}

/**
 * Settles one sale. The caller holds its live returns (`lockReturnsOfSale`) and everything `saleCreditTargets` names. Credit that
 * was paid out goes on `bill`, and that return is then settled like any other.
 */
export async function settleSaleCreditInTx(
  host: InlineReturnsService,
  tx: any,
  orderId: string,
  user: JwtPayload,
  bill: CashBill,
): Promise<SaleCreditResult> {
  const out: SaleCreditResult = { changes: [], cash: 0, amendedPeriod: null };
  const plain = (await readNeverBilledGap(tx, orderId)).plain ?? new Map<string, number>();
  const live: SaleReturn[] = await tx.return.findMany({
    where: {
      holdReason: null, // a held return credits nothing until it is approved
      OR: [
        { kind: "STANDARD", orderId, status: { notIn: DEAD_RETURN_STATUSES } },
        {
          kind: "INLINE",
          status: { in: ["RECEIVED", "REFUNDED"] },
          items: { some: { sourceOrderId: orderId } },
        },
      ],
    },
    include: { items: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  if (live.some((r) => r.kind !== "INLINE")) return out; // a sale with a "Create Return" stays as it is

  const rowsOf = (ret: SaleReturn, productId: string) =>
    ret.items.filter((i) => i.sourceOrderId === orderId && i.productId === productId);
  // never-billed pieces of the sale that no return carries yet
  const open = new Map(
    [...plain].map(([p, n]) => [
      p,
      n - sumOf(live, (r) => sumOf(rowsOf(r, p), (i) => i.neverBilledQty)),
    ]),
  );
  const paidInCash = new Map<string, number>();
  // a return whose credit left in cash comes back at the end of the list: only what no other return could take is billed
  for (const ret of live) {
    const want = new Map<string, number>();
    const moved = new Map<string, number>();
    for (const [productId, more] of open) {
      const back = sumOf(rowsOf(ret, productId), (i) => i.qty);
      const has = sumOf(rowsOf(ret, productId), (i) => i.neverBilledQty);
      const target = r3(Math.min(back, Math.max(0, has + more)));
      if (Math.abs(target - has) <= EPS || !Number.isInteger(back)) continue;
      want.set(productId, target);
      moved.set(productId, target - has);
    }
    if (want.size === 0) continue;
    await tx.$executeRaw`SAVEPOINT sale_credit`;
    const onBill = bill.taken.length;
    const cash = paidInCash.get(ret.id);
    const again: Redone | null = cash == null ? null : { cash }; // nobody to bill, or a page that showed nothing: named, as it was
    const billed = again && bill;
    const redone = await redo(host, tx, ret, orderId, want, moved, user, billed).catch((err) => {
      if (err instanceof HttpException) return again; // can't be priced again: it stays as it was, and the undo saves
      throw err;
    });
    if (!redone || redone.cash != null) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT sale_credit`;
      bill.taken.length = onBill;
    }
    await tx.$executeRaw`RELEASE SAVEPOINT sale_credit`;
    if (!redone) continue;
    if (redone.cash != null && !again) {
      paidInCash.set(ret.id, redone.cash);
      live.push(ret);
      continue;
    }
    for (const [productId, n] of moved) open.set(productId, r3(open.get(productId)! - n));
    out.cash = roundMoney(out.cash + (redone.cash ?? 0));
    out.amendedPeriod ??= redone.amendedPeriod ?? null;
    if (redone.change) out.changes.push(redone.change);
  }
  return out;
}

type Redone = { cash?: number; change?: SaleCreditChange; amendedPeriod?: FiledPeriod | null };

const splitOf = (rows: SaleReturn["items"]) => ({
  net: roundMoney(sumOf(rows, (i) => i.subtotal)),
  tax: roundMoney(sumOf(rows, (i) => i.taxAmount)),
  categoryTax: roundMoney(sumOf(rows, (i) => i.categoryTax)),
});
const worthOf = (rows: SaleReturn["items"]) => {
  const { net, tax, categoryTax } = splitOf(rows);
  return roundMoney(net + tax + categoryTax);
};

/**
 * The credit price a person typed for the product: as captured, or from its rows on a return saved before that was kept. Null when
 * one product was typed at two prices: which pieces were which isn't on file.
 */
function typedPriceOf(
  ret: SaleReturn,
  productId: string,
): Partial<QuoteInlineReturnItemDto> | null {
  const captured = (ret.capturePayload as { items?: QuoteInlineReturnItemDto[] } | null)?.items;
  const typed = (
    captured ??
    ret.items
      .filter((i) => i.priceSource === "MANUAL")
      .map((i) => ({ ...i, creditUnitPrice: Number(i.unitPrice) }))
  ).filter((i) => i.productId === productId);
  if (new Set(typed.map((i) => i.creditUnitPrice ?? null)).size > 1) return null;
  if (typed[0]?.creditUnitPrice == null) return {};
  const { creditUnitPrice, overrideReason } = typed[0];
  return { creditUnitPrice, overrideReason: overrideReason || "As recorded" };
}

/** Prices the moved products of one return again, with exactly `want` never-billed pieces, and replaces its memo when the amount moved. */
async function redo(
  host: InlineReturnsService,
  tx: any,
  ret: SaleReturn,
  orderId: string,
  want: Map<string, number>,
  moved: Map<string, number>,
  user: JwtPayload,
  bill: CashBill | null,
): Promise<Redone | null> {
  const before = roundMoney(Number(ret.refundAmount ?? 0));
  const had = worthOf(ret.items);
  // approved for less than its goods: that amount stays the most this return gives (`heldAmount` keeps it from here on)
  const approvedForLess = ret.approvedAt != null && before < had - 0.011;
  const limit = ret.heldAmount != null ? Number(ret.heldAmount) : approvedForLess ? before : null;

  const typed = new Map([...want.keys()].map((p) => [p, typedPriceOf(ret, p)] as const));
  if ([...typed.values()].includes(null)) return null;

  // off the return first, so the pricing sees every other return of the sale and not this one
  const mine = ret.items.filter((i) => i.sourceOrderId === orderId && want.has(i.productId));
  await tx.returnItem.deleteMany({ where: { id: { in: mine.map((i) => i.id) } } });
  const priced = await host.quoteService.priceInlineReturn(
    {
      customerId: ret.customerId,
      sourceOrderId: orderId,
      items: [...want.keys()].map((productId) => {
        const qty = sumOf(
          mine.filter((i) => i.productId === productId),
          (i) => i.qty,
        );
        return { productId, qty, boxes: 0, pieces: qty, ...typed.get(productId) };
      }),
    },
    // whoever undoes, the return is priced as the office; a typed price keeps the person who recorded it
    { ...user, role: UserRole.TENANT_ADMIN, sub: ret.capturedById ?? user.sub },
    tx,
    { settle: new Map(want) },
  );
  if ([...moved.values()].some((n) => n < 0))
    await host.assertWithinLineHeadroom(tx, priced.chunks);
  await tx.returnItem.createMany({
    data: priced.chunks.map((c) => {
      const { id: _id, ...was } = mine.find((i) => i.productId === c.productId)!;
      return {
        ...was,
        qty: c.pieces,
        neverBilledQty: c.neverBilled ? c.pieces : null,
        sourceInvoiceItemId: c.sourceInvoiceItemId,
        sourceOrderItemId: c.sourceOrderItemId,
        unitPrice: c.unitPrice,
        subtotal: c.subtotal,
        taxAmount: c.taxAmount,
        categoryTax: c.categoryTax,
        priceSource: c.priceSource,
        originalPrice: c.originalPrice ?? null,
        overrideReason: c.overrideReason ?? null,
        overriddenBy: c.overriddenBy ?? null,
      };
    }),
  });

  const items: SaleReturn["items"] = await tx.returnItem.findMany({ where: { returnId: ret.id } });
  let after = worthOf(items);
  if (limit != null) {
    // goods of another sale on the same return keep the share they were approved at
    const elsewhere = items.filter((i) => i.sourceOrderId !== orderId);
    const kept = had > 0 ? roundMoney(worthOf(elsewhere) * Math.min(1, before / had)) : 0;
    after = roundMoney(kept + Math.max(0, Math.min(after - worthOf(elsewhere), limit - kept)));
  }
  const split = scaleFrozenSplit(splitOf(items), after);
  const external = ret.refundMethod === EXTERNAL_REFUND_METHOD;
  const note = ret.creditNoteId
    ? await tx.creditNote.findFirst({ where: { id: ret.creditNoteId } })
    : null;
  if (ret.creditNoteId && (!note || note.status === "VOID")) return null;
  // scan-ok: draft-payment-not-void — method-scoped to CREDIT_NOTE, never written as DRAFT.
  const paid: Array<{ invoiceId: string; amount: unknown; autoApplied: boolean }> = note
    ? await tx.invoicePayment.findMany({
        where: {
          creditNoteId: note.id,
          method: PaymentMethod.CREDIT_NOTE,
          status: { not: "VOID" },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    : [];
  // the one place that knows money left in cash
  let cashOut = roundMoney(Number(note?.amountUsed ?? 0) - sumOf(paid, (p) => p.amount));
  if (external) cashOut = ret.refundedAt ? before : 0;
  const cash = Math.max(0, Math.min(cashOut, roundMoney(before - after)));
  if (cashOut > 0.001 && (!bill || !note || external)) return { cash };
  // more was paid out than is still due: billed. Otherwise the customer was rightly given it, and it moves to the new memo below
  const tooMuch = cashOut > after + 0.001;
  if (tooMuch && !(await takeCashOffInTx(bill!, { ...ret, creditNoteId: note.id })))
    return { cash };

  await tx.return.update({
    where: { id: ret.id },
    data: {
      creditSubtotal: split.net,
      creditTax: split.tax,
      creditCategoryTax: split.categoryTax,
      heldAmount: limit,
    },
  });
  const undone = await host.ledger.settleRegulatedLedger(tx, {
    kind: "ADJUSTMENT_UNDONE",
    returnId: ret.id,
  });
  await host.reverseLedgerForReturn(tx, { id: ret.id, items });
  let amendedPeriod = undone?.amendedPeriod ?? null;
  if (external || Math.abs(after - before) <= 0.001) return { amendedPeriod };

  await tx.return.update({
    where: { id: ret.id },
    data: {
      status: "RECEIVED",
      creditNoteId: null,
      refundMethod: null,
      refundAmount: null,
      refundedAt: null,
    },
  });
  const minted = await host.issueCreditInTx(tx, ret, after, ret.tenantId, {
    limit,
    replaces: !!note,
  });
  if (cashOut > 0.001 && !tooMuch && !(await movePaidOutInTx(tx, ret, note.id, minted.id)))
    return { cash };
  const gone = note && (await host.creditNotes.cancelStandaloneInTx(tx, note.id));
  amendedPeriod ??= gone?.amendedPeriod ?? null;
  if (note && minted)
    await host.creditNotes.carryOverInTx(tx, { id: note.id, paid }, minted, ret.tenantId);
  else if (note) await tx.orderCreditNote.deleteMany({ where: { creditNoteId: note.id } });
  return { amendedPeriod, change: { returnId: ret.id, before: gone?.voided, after: minted } };
}
