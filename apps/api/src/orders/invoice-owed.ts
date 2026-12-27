import type { Prisma } from "@prisma/client";
import type { InvoiceRestated } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { RECONCILE_KEPT, RECONCILE_PARTIALS } from "../invoices/invoice-partition";
import { isInvoiceLed, type InvoiceLedConfig } from "../invoices/invoice-led";
import { countStanding } from "../invoices/resync-plan";
import { HELD_LINE_SELECT, heldLinesOf } from "./order-edit-restrictions";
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
  /** The live invoices it was written with. It stands while all of them live; an invoice made later doesn't end it. */
  invoices: string[];
  lines: Array<{ id: string; asked: number; billed: number; delivered: number }>;
  left?: Array<{ id: string; of?: string | null; billed: number; short: number }>;
}
type OwedTx = Pick<Prisma.TransactionClient, "auditLog" | "invoice" | "orderItem">;
type Line = LineBeforeEdit & { deliveredQty?: unknown };

export interface OwedBy {
  orderId: string;
  tenantId: string | null;
  userId?: string | null;
}

type OfOrder = { orderId: string | null; tenantId: string | null };

async function newestOwed(tx: OwedTx, orderId: string): Promise<Owed | undefined> {
  const rows = await tx.auditLog.findMany({
    where: { entityType: "Order", entityId: orderId, action: AUDIT_ACTIONS.ORDER_INVOICE_OWED },
    select: { meta: true },
  });
  return rows
    .map((r) => r.meta as unknown as Owed)
    .reduce<Owed | undefined>((a, b) => (a && a.n > b.n ? a : b), undefined);
}

const liveInvoices = async (tx: OwedTx, orderId: string): Promise<string[]> =>
  (
    await tx.invoice.findMany({
      where: { orderId, status: { not: "VOID" } },
      orderBy: { id: "asc" },
      select: { id: true },
    })
  ).map((i) => i.id);

/**
 * The lines with what is owed counted as billed. A line whose billed count moved since is owed nothing: a person billed
 * it, all or part, on an invoice of their own. It is owed again once that invoice is voided. Goods handed over since are
 * owed as far as they were handed over.
 */
function asked<T extends Line>(lines: ReadonlyArray<T>, owed: Owed | undefined): T[] {
  return lines.map((l) => {
    if (owed?.left) {
      // by product (or name), as a list sent again re-creates the lines; counts someone set since the void stay
      const of = l.productId ?? l.name;
      const mine = lines.filter((x) => (x.productId ?? x.name) === of && x.status !== "CANCELLED");
      const was = owed.left.filter((x) => x.of === of);
      const billed = mine.reduce((n, x) => n + Number(x.invoicedQty ?? 0), 0);
      if (Math.abs(billed - was.reduce((n, x) => n + x.billed, 0)) > QTY_EPSILON) return l;
      // what stood short goes where the invoice has room for it, the line it stood on first
      let short = was.reduce((n, x) => n + x.short, 0);
      const own = (x: Line) => Number(was.some((w) => w.id === x.id && w.short > 0));
      for (const m of mine.sort((x, y) => own(y) - own(x))) {
        const take = Math.max(0, Math.min(short, Number(m.qty) - Number(m.invoicedQty ?? 0)));
        if (m.id === l.id) return { ...l, invoicedQty: Number(l.qty) - take };
        short -= take;
      }
    }
    const o = owed?.lines.find((x) => x.id === l.id);
    if (!o || o.billed !== Number(l.invoicedQty ?? 0)) return l;
    const delivered = Number(l.deliveredQty ?? 0);
    const due = delivered === o.delivered ? o.asked : Math.min(o.asked, delivered);
    return due > o.billed ? { ...l, invoicedQty: due } : l;
  });
}

export const linesNow = (tx: OwedTx, orderId: string) =>
  tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    orderBy: { id: "asc" },
    select: HELD_LINE_SELECT,
  });

const standing = (owed: Owed | undefined, live: ReadonlyArray<string>) =>
  owed?.invoices.every((id) => live.includes(id)) ? owed : undefined;

/** The locked lines before an edit, each at the count its invoice should show. One read, and only when a line is short. */
export async function asIfBilled<T extends Line>(
  tx: OwedTx,
  orderId: string,
  lines: ReadonlyArray<T>,
): Promise<ReadonlyArray<T>> {
  if (!lines.some(isShort)) return lines;
  const owed = await newestOwed(tx, orderId);
  const due =
    owed?.lines.length || owed?.left
      ? asked(lines, standing(owed, await liveInvoices(tx, orderId)))
      : lines;
  return countStanding(tx, orderId, due);
}

/** W-2904: is a line of this order billed short though nobody chose that (a voided invoice, a step that failed)? */
export async function owesGoods(tx: OwedTx, orderId: string): Promise<boolean> {
  const lines = await linesNow(tx, orderId);
  const due = await asIfBilled(tx, orderId, lines);
  return due.some((l, i) => Number(l.invoicedQty) > Number(lines[i].invoicedQty) + QTY_EPSILON);
}

/** W-2904: is there a draft to bill what is owed? The next save rebuilds sent invoices too: with none, it would raise those. */
const draftLeft = (tx: OwedTx, orderId: string) =>
  tx.invoice.findFirst({ where: { orderId, status: "DRAFT" }, select: { id: true } });

/** W-2904: goods handed over and not billed are owed: written with the delivery, so a bill that fails or never runs still asks. */
export async function noteUnbilled(tx: OwedTx, by: OwedBy): Promise<void> {
  if (!(await draftLeft(tx, by.orderId))) return;
  const held = new Map((await linesNow(tx, by.orderId)).map((l) => [l.id, Number(l.deliveredQty)]));
  await noteOwed(tx, by, { held, kept: !!(await keptOnRecord(tx, by.orderId)) });
}

/** W-2904: before a person types on an invoice, what was billed since is off the record: a count they lower now is theirs. */
export async function dropBilled(tx: OwedTx, inv: OfOrder, userId?: string): Promise<void> {
  const { orderId, tenantId } = inv;
  const last = orderId ? await newestOwed(tx, orderId) : undefined;
  if (!orderId || !last?.lines.length) return;
  const now = new Map((await linesNow(tx, orderId)).map((l) => [l.id, Number(l.invoicedQty)]));
  const lines = last.lines.filter((o) => (now.get(o.id) ?? 0) <= o.billed + QTY_EPSILON);
  await write(tx, { orderId, tenantId, userId }, { ...last, lines });
}

/** W-2904: a deleted draft's goods are owed to the drafts left, as after a void (`noteVoided`). */
export async function noteDeleted(
  tx: OwedTx,
  inv: OfOrder & { id: string },
  before: ReadonlyArray<Line>,
  userId?: string,
): Promise<void> {
  const { orderId, tenantId } = inv;
  if (orderId && (await draftLeft(tx, orderId)))
    await noteVoided(tx, { orderId, tenantId, userId }, before, inv.id);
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
  const live = await liveInvoices(tx, by.orderId);
  if (live.length === 0) return undefined; // the void's record stays for the un-void
  const last = standing(await newestOwed(tx, by.orderId), live);
  const rows = live.length > 0 && !save.settled ? await linesNow(tx, by.orderId) : [];
  const lines = rows
    .map((l) => ({
      id: l.id,
      asked: billedCountOf(l, save.held),
      billed: Number(l.invoicedQty),
      delivered: Number(l.deliveredQty),
    }))
    .filter((l) => l.asked > l.billed + QTY_EPSILON);
  // billed by hand meanwhile: not owed now, but again when that invoice goes before the owed goods are billed
  const byHand = (last?.lines ?? []).filter((o) =>
    rows.some((l) => l.id === o.id && Number(l.invoicedQty) > o.billed + QTY_EPSILON),
  );
  const invoices = last && (last.kept || last.lines.length) ? last.invoices : live;
  await write(tx, by, {
    kept: !!(live.length && save.kept),
    invoices,
    lines: [...lines, ...byHand.filter((o) => !lines.some((l) => l.id === o.id))],
  });
  return lines.length ? invoices[0] : undefined;
}

/** The invoice the last save left as it was, while the order's invoices are still those. */
export async function keptOnRecord(tx: OwedTx, orderId: string): Promise<string | undefined> {
  const owed = await newestOwed(tx, orderId);
  return owed?.kept ? standing(owed, await liveInvoices(tx, orderId))?.invoices[0] : undefined;
}

/**
 * Voiding an invoice doesn't leave its goods off on purpose: what it billed is owed to the order's other invoices, and
 * the next save bills it. `before`: the lines before the void. With no other invoice, only what was short stays held.
 */
export async function noteVoided(
  tx: OwedTx,
  by: OwedBy,
  before: ReadonlyArray<Line>,
  voidedId: string,
): Promise<void> {
  const live = await liveInvoices(tx, by.orderId);
  if (live.length === 0) {
    const due = asked(before, standing(await newestOwed(tx, by.orderId), [voidedId]));
    const left = before.map((l, i) => ({
      id: l.id,
      of: l.productId ?? l.name,
      billed: Number(l.invoicedQty ?? 0),
      short: Math.max(0, Number(l.qty) - Number(due[i].invoicedQty ?? 0)),
    }));
    return write(tx, by, { kept: false, invoices: [voidedId], lines: [], left });
  }
  const last = standing(await newestOwed(tx, by.orderId), [...live, voidedId]);
  const held = new Map<string, number>();
  for (const l of [...asked(before, last), ...asked(await linesNow(tx, by.orderId), last)])
    held.set(l.id, Math.max(held.get(l.id) ?? 0, Number(l.invoicedQty)));
  await noteOwed(tx, by, { held, kept: last?.kept });
  // W-2938: what this invoice billed, for its un-void (`giveBackTaken`)
  const after = await linesNow(tx, by.orderId);
  const billed = before
    .map((l) => {
      const was = Number(l.invoicedQty ?? 0);
      return {
        id: l.id,
        was,
        n: was - Number(after.find((a) => a.id === l.id)?.invoicedQty ?? was),
      };
    })
    .filter((l) => l.n > QTY_EPSILON);
  if (billed.length)
    await tx.auditLog.create({
      data: {
        tenantId: by.tenantId,
        userId: by.userId ?? null,
        action: AUDIT_ACTIONS.ORDER_INVOICE_OWED,
        entityType: VOIDED,
        entityId: voidedId,
        meta: { at: new Date().toISOString(), lines: billed },
      },
    });
}

/** Not "Order": `newestOwed` must never read these. */
const VOIDED = "VoidedInvoice";

/**
 * W-2938: before an invoice is un-voided. A save made while it was void billed its goods on the order's other draft;
 * that draft gives them back first, so no unit ends up on both. The rebuild leaves alone whatever it may not rewrite.
 * Returns the drafts whose total it changed, for the un-void's notice.
 */
export async function giveBackTaken(
  tx: OwedTx,
  {
    id: invoiceId,
    orderId,
    tenantId,
  }: { id: string; orderId?: string | null; tenantId?: string | null },
  invoices: { reconcileOrderDraftInvoice(orderId: string, opts: object): Promise<unknown> },
  featureConfig: InvoiceLedConfig,
): Promise<InvoiceRestated[]> {
  if (!orderId || !(await isInvoiceLed(featureConfig, tenantId ?? null))) return []; // switch off: as before W-2938
  const rows = await tx.auditLog.findMany({
    where: { entityType: VOIDED, entityId: invoiceId, action: AUDIT_ACTIONS.ORDER_INVOICE_OWED },
    select: { meta: true },
  });
  const voids = rows.map(
    (r) =>
      r.meta as unknown as { at: string; lines: Array<{ id: string; was: number; n: number }> },
  );
  const last = voids.sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  if (!last) return [];
  // an invoice made since the void is a person's own billing of the goods: nothing is taken from anyone
  const since = { orderId, status: { not: "VOID" as const }, createdAt: { gt: new Date(last.at) } };
  if (await tx.invoice.count({ where: since })) return [];
  const lines = await linesNow(tx, orderId);
  const held = new Map(heldShortCounts(lines));
  let taken = false;
  for (const t of last.lines) {
    const count = Number(lines.find((l) => l.id === t.id)?.invoicedQty ?? 0);
    if (count < t.was - QTY_EPSILON) continue; // nothing took it over
    held.set(t.id, count - t.n);
    taken = true;
  }
  if (!taken) return [];
  const drafts = () =>
    tx.invoice.findMany({
      where: { orderId, status: "DRAFT" },
      select: { id: true, invoiceNumber: true, total: true },
    });
  const was = await drafts();
  await invoices.reconcileOrderDraftInvoice(orderId, { basis: "order", tx, held });
  const now = new Map((await drafts()).map((i) => [i.id, Number(i.total)]));
  return was
    .map((i) => ({
      invoiceId: i.id,
      invoiceNumber: i.invoiceNumber,
      fromStatus: "DRAFT",
      toStatus: "DRAFT",
      totalBefore: Number(i.total),
      totalAfter: now.get(i.id) ?? 0,
    }))
    .filter((r) => r.totalBefore !== r.totalAfter);
}

async function write(tx: OwedTx, by: OwedBy, now: Omit<Owed, "n">): Promise<void> {
  const last = await newestOwed(tx, by.orderId);
  const says = (o?: Omit<Owed, "n">) =>
    o?.kept || o?.lines.length || o?.left
      ? JSON.stringify([
          o.kept,
          o.invoices,
          o.lines.map((l) => [l.id, l.asked, l.billed, l.delivered]),
          o.left,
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
      meta: { ...now, n: (last?.n ?? 0) + 1 },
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
  const last = standing(await newestOwed(tx, by.orderId), await liveInvoices(tx, by.orderId));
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
  tenantId: string | null,
  orderId: string,
  opts: { owed?: true; held?: HeldCounts; actor?: string | null },
  featureConfig: InvoiceLedConfig,
  rebuild: (o: { held?: HeldCounts; finish?: false }) => Promise<R>,
): Promise<R | typeof RECONCILE_KEPT> {
  const { held } = opts;
  if (!opts.owed) return rebuild({ held });
  // switch off: the draft bills the whole order, and a finished order's rest gets its own invoice, as before W-2846
  if (!(await isInvoiceLed(featureConfig, tenantId)))
    return rebuild({ held: undefined, finish: false });
  const by = { orderId, tenantId, userId: opts.actor };
  const live = await liveInvoices(tx, by.orderId);
  const owed = standing(await newestOwed(tx, by.orderId), live);
  if (owed?.kept) return RECONCILE_KEPT;
  const now = await countStanding(tx, by.orderId, asked(await linesNow(tx, by.orderId), owed));
  const billsNow = now.some((l) => Number(l.qty) > 0 && Number(l.invoicedQty) > QTY_EPSILON);
  const out = await rebuild({ held: billsNow ? heldShortCounts(now) : held });
  if (out && (out as unknown) !== RECONCILE_PARTIALS)
    await write(tx, by, { kept: false, invoices: live, lines: [] });
  return out;
}
