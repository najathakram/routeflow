import type { Prisma } from "@prisma/client";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { RECONCILE_KEPT, RECONCILE_PARTIALS } from "../invoices/invoice-partition";
import { heldLinesOf } from "./order-edit-restrictions";
import { heldCountsAfter, type LineBeforeEdit } from "./held-short-counts";
import {
  billedCountOf,
  heldShortCounts,
  isShort,
  QTY_EPSILON,
  type HeldCounts,
} from "./merge-idempotency";

/**
 * W-2846: what an order edit still owes the order's invoice. A line billed short keeps its count, but only when it was
 * left short on purpose. The edit therefore writes, in its own transaction, every count its invoice step has yet to
 * bill; the next save (or the same key sent again) reads it when that step waited, failed or left the invoice as it was.
 *
 * One `AuditLog` row per change (`ORDER_INVOICE_OWED`), read and written under the Order row lock; the highest `n` counts.
 * `invoicedQty` is never written ahead of the invoice: it says what is billed.
 */
interface Owed {
  n: number;
  /** The save left the invoice as it was (money or a discount stands above it): only a judged save may rebuild it. */
  kept: boolean;
  /** Every invoice of the order, voided ones marked: another set means a person billed it by hand, which ends the record. */
  invoices: string;
  lines: Array<{ id: string; asked: number; billed: number; delivered: number }>;
}
type OwedTx = Pick<Prisma.TransactionClient, "auditLog" | "invoice" | "orderItem">;
type Line = { id: string; qty?: unknown; invoicedQty?: unknown; deliveredQty?: unknown };

export interface OwedBy {
  orderId: string;
  tenantId: string | null;
  userId?: string | null;
}

async function newestOwed(tx: OwedTx, orderId: string): Promise<Owed | undefined> {
  const rows = await tx.auditLog.findMany({
    where: { entityType: "Order", entityId: orderId, action: AUDIT_ACTIONS.ORDER_INVOICE_OWED },
    select: { meta: true },
  });
  return rows
    .map((r) => r.meta as unknown as Owed)
    .reduce<Owed | undefined>((a, b) => (a && a.n > b.n ? a : b), undefined);
}

async function invoicesOf(tx: OwedTx, orderId: string) {
  const all = await tx.invoice.findMany({
    where: { orderId },
    orderBy: { id: "asc" },
    select: { id: true, status: true },
  });
  const live = all.find((i) => i.status !== "VOID")?.id;
  return { live, key: all.map((i) => (i.status === "VOID" ? `${i.id} void` : i.id)).join() };
}

/** The lines with what is owed counted as billed. A line whose billed or delivered count moved since is owed nothing. */
function asked<T extends Line>(lines: ReadonlyArray<T>, owed: Owed | undefined): T[] {
  return lines.map((l) => {
    const o = owed?.lines.find((x) => x.id === l.id);
    const stands =
      o && o.billed === Number(l.invoicedQty ?? 0) && o.delivered === Number(l.deliveredQty ?? 0);
    return stands ? { ...l, invoicedQty: o.asked } : l;
  });
}

const standing = (owed: Owed | undefined, key: string) =>
  owed?.invoices === key ? owed : undefined;

/** The locked lines before an edit, each at the count its invoice should show. One read, and only when a line is short. */
export async function asIfBilled<T extends Line>(
  tx: OwedTx,
  orderId: string,
  lines: ReadonlyArray<T>,
): Promise<ReadonlyArray<T>> {
  if (!lines.some(isShort)) return lines;
  const owed = await newestOwed(tx, orderId);
  if (!owed?.lines.length) return lines;
  return asked(lines, standing(owed, (await invoicesOf(tx, orderId)).key));
}

/**
 * Writes what this save leaves for its invoice step, or for the next save when `kept`; nothing when the record already
 * says so. `settled`: the invoices were written in this transaction. Returns a live invoice still owed something.
 */
export async function noteOwed(
  tx: OwedTx,
  by: OwedBy,
  save: { held?: HeldCounts; kept?: boolean; settled?: boolean },
): Promise<string | undefined> {
  const { live, key } = await invoicesOf(tx, by.orderId);
  const rows =
    live && !save.settled
      ? await tx.orderItem.findMany({
          where: { orderId: by.orderId, status: { not: "CANCELLED" } },
          orderBy: { id: "asc" },
          select: { id: true, qty: true, invoicedQty: true, deliveredQty: true },
        })
      : [];
  const lines = rows
    .map((l) => ({
      id: l.id,
      asked: billedCountOf(l, save.held),
      billed: Number(l.invoicedQty),
      delivered: Number(l.deliveredQty),
    }))
    .filter((l) => l.asked > l.billed + QTY_EPSILON);
  await write(tx, by, { kept: !!(live && save.kept), invoices: key, lines });
  return lines.length ? live : undefined;
}

async function write(tx: OwedTx, by: OwedBy, now: Omit<Owed, "n">): Promise<void> {
  const last = await newestOwed(tx, by.orderId);
  const says = (o?: Omit<Owed, "n">) =>
    o?.kept || o?.lines.length
      ? JSON.stringify([
          o.kept,
          o.invoices,
          o.lines.map((l) => [l.id, l.asked, l.billed, l.delivered]),
        ])
      : "nothing";
  if (says(last) === says(now)) return;
  await tx.auditLog.create({
    data: {
      tenantId: by.tenantId,
      userId: by.userId ?? null,
      action: AUDIT_ACTIONS.ORDER_INVOICE_OWED,
      entityType: "Order",
      entityId: by.orderId,
      meta: { n: (last?.n ?? 0) + 1, ...now },
    },
  });
}

/**
 * The other doors that change an order's lines (a change request, a merge): the edit's held counts and its record.
 * `joined`: the lines left short on the orders a merge folded in (`shortLinesOf`, read before they go).
 */
export async function noteLineWrites(
  tx: Parameters<typeof heldCountsAfter>[0] & OwedTx,
  by: OwedBy,
  before: ReadonlyArray<LineBeforeEdit>,
  joined?: ReadonlyArray<LineBeforeEdit>,
): Promise<HeldCounts | undefined> {
  const were = await asIfBilled(tx, by.orderId, before);
  const held = (await heldCountsAfter(tx, by.orderId, before, { asked: were, joined }))?.held;
  // nothing judges these doors' bills, so an invoice the last save had to leave stays left for the next save
  const last = standing(await newestOwed(tx, by.orderId), (await invoicesOf(tx, by.orderId)).key);
  await noteOwed(tx, by, { held, kept: last?.kept });
  return held;
}

/** The lines of an order that were left short on purpose, at the count its invoice should show. */
export async function shortLinesOf(tx: OwedTx, orderId: string): Promise<LineBeforeEdit[]> {
  const lines = await asIfBilled(tx, orderId, await tx.orderItem.findMany(heldLinesOf(orderId)));
  const live = lines.filter((l) => l.status !== "CANCELLED");
  const short = heldShortCounts(live);
  return live.filter((l) => short?.has(l.id));
}

/**
 * An edit's draft rebuild. It may run after a later save, so it reads the lines and the record as they are now, under the
 * Order lock its caller holds; `held` is the edit's own answer, for an order whose billed lines are all gone. What it
 * bills ends the record in the same transaction. An invoice a save left as it was waits for the next judged save.
 */
export async function rebuildOwed<R>(
  tx: OwedTx,
  by: OwedBy,
  held: HeldCounts | undefined,
  rebuild: (held: HeldCounts | undefined) => Promise<R>,
): Promise<R | typeof RECONCILE_KEPT> {
  const { key } = await invoicesOf(tx, by.orderId);
  const owed = standing(await newestOwed(tx, by.orderId), key);
  if (owed?.kept) return RECONCILE_KEPT;
  const rows = await tx.orderItem.findMany({
    where: { orderId: by.orderId, status: { not: "CANCELLED" } },
    select: { id: true, qty: true, invoicedQty: true, deliveredQty: true },
  });
  const now = asked(rows, owed);
  const billsNow = now.some((l) => Number(l.qty) > 0 && Number(l.invoicedQty) > QTY_EPSILON);
  const out = await rebuild(billsNow ? heldShortCounts(now) : held);
  if (out && (out as unknown) !== RECONCILE_PARTIALS)
    await write(tx, by, { kept: false, invoices: key, lines: [] });
  return out;
}
