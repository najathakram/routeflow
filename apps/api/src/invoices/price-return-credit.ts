import { HttpException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { packFromOwnSplit, refundableInvoiceOf, roundMoney } from "@routeflow/pricing";
import type { PriceAdjustmentKeptMemo, PriceAdjustmentMemo, ReturnMemos } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { writeAuditEvent } from "../audit/audit-event";
import { requestAuditActor } from "../audit/request-actor";
import { type AfterCommit, withAfterCommit } from "../common/after-commit";
import { TX_CONFLICT_MAX_ATTEMPTS, retryOnTxConflict } from "../common/tx-retry";
import { writeReplacedNoteEventsInTx } from "../credit-notes/credit-audit";
import { lockCreditNotes } from "../credit-notes/credit-note-locks";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { PrismaService } from "../prisma/prisma.service";
import { lockLedgerDocumentRows } from "../regulated/ledger-locks";
import { candidateLineOf, priceMatchedChunk } from "../returns/inline-returns-pricing";
import { mintReturnCreditInTx } from "../returns/inline-return-credit.util";
import { DEAD_RETURN_STATUSES } from "../returns/return-statuses";
import { projectedTotals } from "./price-adjustment-ledger";

/**
 * W-3907: a price change after a return gives what "price first, return after" gives. The return's credit memo is
 * replaced (void and mint, never changed in place) in the price's own transaction, when it still is what the return
 * step worked out. Any other memo stays, the price is saved, and the answer names it.
 * discount-source: exempt (loads no invoice with its lines; `plan` gets the one `lockInvoiceForPriceAdjustment` loaded with its source)
 */
type Swap = { ret: any; rows: any[]; changed: any[]; amount: number };
export type ReturnCreditPlan = {
  swaps: Swap[];
  kept: PriceAdjustmentKeptMemo[];
  /** The memos that change whenever the goods' price does. */
  follow: string[];
};
/** As the return's own save (`INLINE_CAPTURE_TX_TIMEOUT_MS`): the order may be held by another save. */
const TX_TIMEOUT_MS = 15_000;

const total = (rows: any[], field: string): number =>
  rows.reduce((t, r) => roundMoney(t + Number(r[field] ?? 0)), 0);
const sumOf = (rows: any[]) => ({
  net: total(rows, "subtotal"),
  tax: total(rows, "taxAmount"),
  categoryTax: total(rows, "categoryTax"),
});
const creditOf = (rows: any[]): number => {
  const { net, tax, categoryTax } = sumOf(rows);
  return roundMoney(net + tax + categoryTax);
};
const sameAmounts = (a: any, b: any): boolean =>
  ["subtotal", "taxAmount", "categoryTax"].every((f) => total([a], f) === total([b], f));

/** A cent off at most: a return worked out after another one, since undone. */
const nearAmounts = (a: any, b: any): boolean =>
  ["subtotal", "taxAmount", "categoryTax"].every(
    (f) => Math.abs(total([a], f) - total([b], f)) < 0.015,
  );

const MEMO = {
  orderLinks: true,
  // scan-ok: draft-payment-not-void — a memo's payments are written CONFIRMED (see cancelStandaloneInTx)
  invoicePayments: {
    where: { status: { not: "VOID" } },
    include: { invoice: true },
    orderBy: [{ paidAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  },
};

/**
 * Where a memo sits (invoice, amount, since when, when that invoice was paid in full, how it was put there), one entry per
 * payment row, and what its orders ask for (order, amount; null: all of it).
 */
type Placed = {
  noteId: string;
  from: number;
  on: Array<[string, number, Date, Date | null, any?]>;
  asks: Array<[string, number | null]>;
};
const partOf = (p: any, memoAuto: boolean) => {
  const by = p.recordedById && { via: p.recordedVia, userId: p.recordedById };
  return { id: p.id, by, autoApplied: p.autoApplied, memoAuto, notes: p.notes };
};
const placedOf = (memo: any, places: any[] = []): Placed | null => {
  if (!memo) return null;
  const on = memo.invoicePayments.map((p: any) => [
    p.invoiceId,
    Number(p.amount),
    p.paidAt,
    // open only until this save gets to it: its day is kept here
    p.invoice.paidAt ?? places.find((b) => b.id === p.invoiceId)?.paidAt ?? null,
    partOf(p, memo.autoApplied),
  ]);
  const asks = memo.orderLinks.map((l: any) => [l.orderId, l.amount && Number(l.amount)]);
  return { noteId: memo.id, from: Number(memo.amount), on, asks };
};
const samePlaced = (a: Placed | null, b: Placed | null): boolean => {
  const key = (p: Placed | null) =>
    JSON.stringify(
      p && [p.noteId, p.from, p.on.map((o) => [o[0], o[1], o[4]?.id]).sort(), [...p.asks].sort()],
    );
  return key(a) === key(b);
};

/**
 * The placement a price change starts from: the last one that was not a price change's own. Each price change writes it
 * down on the return (`set`, with `now`, what it left), so a memo that shrank, or fell to 0.00, finds its way back.
 */
async function withPlaces(db: any, ret: any, inv: any, next: Map<string, number>): Promise<any> {
  const row = await db.auditLog.findFirst({
    where: { entityType: "Return", entityId: ret.id, action: "return.credit-placed" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const kept = row?.meta?.extra as
    { set: Placed | null; now: Placed | null; first?: boolean } | undefined;
  const own = placedOf(ret.memo);
  const untouched = !!kept && samePlaced(kept.now, own);
  const set = (untouched && kept.set) || own;
  const last = untouched ? kept.now : null;
  // No memo before the price changes: the return was worth 0.00 when it came back.
  const first = (!own && !set) || (untouched && !!kept.first);
  // A memo used in full was paying since the last of these days: what moves to another invoice still counts from then.
  const spent = !!set && total(set.on, "1") >= set.from;
  const paying = spent
    ? Math.max(...set.on.map(([, , at]) => Number(new Date(at ?? Date.now()))))
    : null;
  const noteId = own?.noteId ?? set?.noteId ?? "";
  const on = (p: Placed | null, id: string) => (p?.on ?? []).filter(([at]) => at === id);
  // Where it was, where it is, then this invoice when the return is on its order.
  const ids = [set, own].flatMap((p) => p?.on ?? []).map(([id]) => id);
  if (inv.orderId === ret.orderId) ids.push(inv.id);
  // Without a memo no settle has put it on the order's bills: they are places too.
  const orderIds = own ? [] : (set?.asks.map(([id]) => id) ?? [ret.orderId]);
  const bills: any[] = await db.invoice.findMany({
    where: {
      OR: [{ id: { in: ids } }, { orderId: { in: orderIds } }],
      status: { not: "VOID" },
      creditApplyBlocks: { none: { creditNoteId: noteId } }, // staff took it off
    },
    select: { id: true, orderId: true, issueDate: true, status: true },
    orderBy: { invoiceNumber: "asc" },
  });
  const rank = (b: any) => (ids.includes(b.id) ? ids.indexOf(b.id) : ids.length);
  const places = bills
    .sort((a, b) => rank(a) - rank(b))
    .map((b) => {
      const [was, is] = [on(set, b.id), on(own, b.id)];
      const since = (was.length > 0 ? was : is).map(([, n, at, , k]) => [n, at && new Date(at), k]);
      // The return's first credit on an invoice of its goods counts from the memo's day, not before the invoice's.
      const day = first && b.id === inv.id ? Number(ret.createdAt) : paying;
      if (day !== null && since.length === 0)
        since.push([0, new Date(Math.max(day, Number(b.issueDate)))]);
      const paidAt = [...is, ...was, ...on(last, b.id)].find(([, , , at]) => at)?.[3];
      return {
        ...b,
        was: roundMoney(was.reduce((t, [, n]) => t + n, 0)),
        is: roundMoney(is.reduce((t, [, n]) => t + n, 0)),
        priced: b.id === inv.id,
        paid: b.status === "PAID",
        next: next.get(b.id),
        since,
        paidAt: paidAt && new Date(paidAt),
      };
    });
  return { ...ret, noteId, set, first, places };
}

/** The live returns of an order invoice's goods, in the order they came back, each with its memo. */
export async function returnCreditsOf(db: any, inv: any): Promise<any[]> {
  if (!inv.orderId) return [];
  const returns: any[] = await db.return.findMany({
    where: {
      kind: "INLINE",
      status: { notIn: DEAD_RETURN_STATUSES },
      items: { some: { sourceInvoiceItemId: { in: inv.items.map((i: any) => i.id) } } },
    },
    include: { items: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (returns.length === 0) return [];
  const memos: any[] = await db.creditNote.findMany({
    where: { id: { in: returns.flatMap((r) => r.creditNoteId ?? []) } },
    include: MEMO,
  });
  return returns.map((r) => ({ ...r, memo: memos.find((m) => m.id === r.creditNoteId) }));
}

/** A return's credit pays part of it. That credit follows the price, so PAID may be RouteFlow's own doing. */
export async function paidByReturn(db: any, inv: any): Promise<boolean> {
  const ids = (inv.payments ?? []).flatMap(
    (p: any) => (p.status === "PAID" && p.creditNoteId) || [],
  );
  const where = { customerId: inv.customerId, kind: "INLINE", creditNoteId: { in: ids } };
  return ids.length > 0 && (await db.return.count({ where })) > 0;
}

/** Return, Order, Invoice, CreditNote, as the return's undo. */
export async function lockReturnCredits(
  tx: any,
  tenantId: string | null,
  inv: any,
  lastTry: boolean,
  next: Map<string, number>,
): Promise<any[]> {
  const key = (rows: any[]) =>
    rows
      .flatMap((r) => [r, r.memo, ...(r.memo?.invoicePayments ?? []), ...r.places])
      .map((d) => d?.id)
      .join();
  const read = async () => {
    const rows: any[] = [];
    for (const ret of await returnCreditsOf(tx, inv))
      rows.push(await withPlaces(tx, ret, inv, next));
    return rows;
  };
  for (let seen = await read(); ;) {
    const pays = seen.flatMap((r) => r.memo?.invoicePayments ?? []);
    if (seen.length > 0)
      await tx.$executeRaw`SELECT id FROM "Return" WHERE id IN (${Prisma.join(seen.map((r) => r.id))}) ORDER BY id FOR UPDATE`;
    const places = [...pays.map((p) => p.invoice), ...seen.flatMap((r) => r.places)];
    const orders = [inv, ...seen, ...places].flatMap((d) => d.orderId ?? []);
    // No return: the order keeps one from coming in, and the price change locks the invoice itself.
    const invoiceIds = seen.length > 0 ? [inv.id, ...places.map((p) => p.id)] : [];
    await lockLedgerDocumentRows(tx, tenantId, { orderIds: orders, invoiceIds });
    const noteIds = seen.map((r) => r.creditNoteId);
    await lockCreditNotes(tx, tenantId, noteIds);
    const now = await read();
    if (key(now) === key(seen)) return now;
    if (!lastTry)
      throw Object.assign(new Error("The invoice's returns changed"), { code: "P2034" });
    // The last try never refuses: with the order held, one more round locks what came in before it.
    seen = now;
  }
}

/** A returned slice at the invoice's prices, after what earlier slices took; null when the line doesn't hold its goods. */
function worthOf(inv: any, slice: any, earlier: any[], isTaxExempt: boolean) {
  const li = inv.items.find((i: any) => i.id === slice.sourceInvoiceItemId);
  const own = earlier.filter((e) => e.sourceInvoiceItemId === li.id);
  const split = { qty: Number(li.qty), boxes: li.boxes, pieces: li.pieces };
  const pack = li.unitsPerBox ?? packFromOwnSplit(split) ?? slice.unitsPerBox ?? null;
  const line = {
    ...candidateLineOf(inv, li, pack, refundableInvoiceOf(inv), sumOf(earlier)),
    priorPieces: total(own, "qty"),
    priorAmounts: sumOf(own),
  };
  try {
    const c = priceMatchedChunk(line, Number(slice.qty), isTaxExempt);
    const { unitPrice, subtotal, taxAmount, categoryTax } = c;
    return { ...slice, unitPrice, subtotal, taxAmount, categoryTax };
  } catch (e) {
    const code = e instanceof HttpException && (e.getResponse() as { code?: string }).code;
    if (code === API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM) return null;
    throw e;
  }
}

/** Why a return's whole credit keeps its amount, if it does. */
function staysWhole({ memo, items, ...ret }: any): PriceAdjustmentKeptMemo["reason"] | undefined {
  const stored = creditOf(items);
  if (!memo)
    return ret.refundMethod || Number(ret.heldAmount ?? stored) !== stored ? "OTHER" : undefined;
  if (Number(memo.amount) !== stored) return "APPROVED_LOWER";
  const own = memo.invoicePayments.filter(
    ({ invoice }: any) =>
      invoice.status !== "WRITTEN_OFF" &&
      items.some((i: any) => i.sourceOrderId === invoice.orderId),
  );
  if (memo.status === "VOID" || Number(memo.amountUsed) !== total(own, "amount")) return "USED";
}

/** Before any write: a slice follows its line when the old price gives back the stored amounts, to the cent. */
export function planReturnCredits(before: any, after: any, credits: any[], isTaxExempt: boolean) {
  const plan: ReturnCreditPlan = { swaps: [], kept: [], follow: [] };
  const byRow = (a: any, b: any) =>
    Number(a.createdAt) - Number(b.createdAt) || (a.id < b.id ? -1 : 1);
  const [was, now] = [before, after].map((d) => ({ ...d, items: [...d.items].sort(byRow) }));
  const [tookWas, tookNow]: any[][] = [[], []];
  for (const ret of credits) {
    const whole = staysWhole(ret);
    const slices = ret.items.map((i: any) => {
      if (!was.items.some((li: any) => li.id === i.sourceInvoiceItemId)) return [i, i, i];
      const old = worthOf(was, i, tookWas, isTaxExempt);
      const fresh = worthOf(now, i, tookNow, isTaxExempt) ?? i;
      const follows = !whole && old && nearAmounts(old, i) && i.priceSource !== "MANUAL";
      const next = follows && !sameAmounts(old, fresh) ? fresh : i;
      tookWas.push(i);
      tookNow.push(next);
      if (follows && ret.memo) plan.follow.push(ret.memo.id);
      return [next, old ?? i, fresh];
    });
    const [rows, atOld, atNew] = [0, 1, 2].map((n) => slices.map((s: any) => s[n]));
    const changed = rows.filter((r: any, n: number) => !sameAmounts(r, ret.items[n]));
    if (changed.length > 0) plan.swaps.push({ ret, rows, changed, amount: creditOf(rows) });
    // scan-ok: draft-payment-not-void — the memo's own status, no payment
    else if (ret.memo && ret.memo.status !== "VOID" && creditOf(atOld) !== creditOf(atNew)) {
      const typed = ret.items.some((i: any) => i.priceSource === "MANUAL") ? "TYPED" : "OTHER";
      const { creditNoteNumber: number, amount } = ret.memo;
      const atNewPrice = creditOf(atNew);
      plan.kept.push({ number, amount: Number(amount), atNewPrice, reason: whole ?? typed });
    }
  }
  return plan;
}

/** For the price panel, before a save: this invoice's live memos that follow a new price, and those that stay. */
export async function returnMemosOf(db: any, inv: any): Promise<ReturnMemos> {
  const own = { where: { id: inv.customerId }, select: { isTaxExempt: true } };
  const isTaxExempt = !!(await db.customer.findFirst(own))?.isTaxExempt;
  const credits = await returnCreditsOf(db, inv);
  const { follow } = planReturnCredits(inv, inv, credits, isTaxExempt);
  const standard: any[] = inv.orderId
    ? await db.return.findMany({
        where: { orderId: inv.orderId, kind: "STANDARD", status: { notIn: DEAD_RETURN_STATUSES } },
        select: { creditNoteId: true },
      })
    : [];
  const ids = [...credits, ...standard].flatMap((r) => r.creditNoteId ?? []);
  const memos: any[] = await db.creditNote.findMany({
    where: { status: { not: "VOID" }, OR: [{ invoiceId: inv.id }, { id: { in: ids } }] },
    select: { id: true, creditNoteNumber: true },
    orderBy: { creditNoteNumber: "asc" },
  });
  const named = (follows: boolean) =>
    memos.filter((m) => follow.includes(m.id) === follows).map((m) => m.creditNoteNumber);
  return { follow: named(true), stay: named(false) };
}

/** What the new total is judged against: the payments without those of the memos about to be replaced. */
export const paymentsWithout = (payments: any, { swaps }: ReturnCreditPlan): any[] =>
  (payments ?? []).filter(
    (p: any) => !swaps.some((s) => s.ret.memo && s.ret.memo.id === p.creditNoteId),
  );

const writePlaced = (tx: any, tenantId: string | null, ret: any, memo: any) =>
  writeAuditEvent(tx, {
    tenantId: tenantId!,
    action: "return.credit-placed",
    entity: { type: "Return", id: ret.id },
    actor: requestAuditActor(),
    before: null,
    after: null,
    refs: [],
    extra: { set: ret.set, now: placedOf(memo, ret.places), first: ret.first },
  });

/** All old memos void, then each return's new amounts and new memo, back where the old one sat. */
export async function swapReturnCreditsInTx(
  tx: any,
  deps: { creditNotes: CreditNotesService },
  tenantId: string | null,
  swaps: Swap[],
) {
  const { creditNotes } = deps;
  const done = { memos: [] as PriceAdjustmentMemo[], voided: [] as any[], minted: [] as any[] };
  for (const { ret } of swaps)
    if (ret.memo)
      done.voided.push((await creditNotes.cancelStandaloneInTx(tx, ret.memo.id)).voided);
  for (const { ret, rows, changed, amount } of swaps) {
    for (const { id, unitPrice, subtotal, taxAmount, categoryTax } of changed)
      await tx.returnItem.update({
        where: { id },
        data: { unitPrice, subtotal, taxAmount, categoryTax },
      });
    const { net: creditSubtotal, tax: creditTax, categoryTax: creditCategoryTax } = sumOf(rows);
    // No memo yet, and on hold or worth something: it waits for approval. Else received and without a memo, as a return worth 0.00.
    const waits = !ret.memo && (!!ret.holdReason || creditOf(ret.items) > 0);
    const state = waits
      ? { heldAmount: ret.heldAmount && amount }
      : { status: "RECEIVED", creditNoteId: null, refundMethod: null, refundAmount: null };
    await tx.return.update({
      where: { id: ret.id },
      data: { creditSubtotal, creditTax, creditCategoryTax, ...state },
    });
    if (waits) continue;
    // Read after the void, which clears an expiry that has passed.
    const old = ret.memo && (await tx.creditNote.findUnique({ where: { id: ret.memo.id } }));
    const from = Number(old?.amount ?? 0);
    const named = { old: old?.creditNoteNumber, new: null, from, to: amount };
    if (old) done.memos.push(named);
    if (!(amount > 0)) {
      await tx.orderCreditNote.deleteMany({ where: { creditNoteId: old.id } });
      await tx.return.update({ where: { id: ret.id }, data: { refundedAt: null } });
      // The last memo's: its dates and what staff took off are found there.
      await writePlaced(tx, tenantId, { ...ret, set: { ...ret.set, noteId: old.id } }, null);
      continue;
    }
    const { noteId, places } = ret;
    const set: Placed | null = ret.set;
    // After 0.00 the last memo is void, and an expiry that has passed since is cleared as the void does.
    const last = old ?? (await tx.creditNote.findUnique({ where: { id: noteId } }));
    const lapsed = !old && !!set?.on.length && last?.expiresAt && last.expiresAt <= new Date();
    const createdAt: Date = last?.createdAt ?? ret.createdAt;
    const memo = await mintReturnCreditInTx(tx, deps, ret, amount, tenantId, {
      old: {
        creditNoteNumber: old?.creditNoteNumber,
        createdAt,
        expiresAt: lapsed ? null : last?.expiresAt,
        autoApplyExcluded: last?.autoApplyExcluded,
      },
      link: { refundedAt: ret.refundedAt ?? createdAt },
    });
    const { id: creditNoteId, creditNoteNumber, customerId } = memo;
    done.minted.push({ creditNoteId, creditNoteNumber, customerId, amount });
    // What an order asks for follows the amount, unless it is a part of the memo: that part stays.
    const asks = new Map<string, number>();
    for (const [orderId, part] of set?.asks ?? [[ret.orderId, amount] as const]) {
      const whole = !set || part === null || part >= set.from;
      asks.set(orderId, whole ? amount : Math.min(part, amount));
      const data = { orderId, creditNoteId, amount: part === null ? null : asks.get(orderId) };
      const link = ret.memo?.orderLinks.find((l: any) => l.orderId === orderId);
      if (link) await tx.orderCreditNote.update({ where: { id: link.id }, data });
      else await tx.orderCreditNote.create({ data });
    }
    // A memo used in full stays so. Of one with credit left, an order gets what it asks for, or what was on its bills.
    const sum = (ns: number[]) => roundMoney(ns.reduce((t, n) => t + n, 0));
    const full = !!set && sum(set.on.map(([, n]) => n)) >= set.from;
    const mostOf = (orderId: string) => {
      const sat = sum(places.map((p: any) => (p.orderId === orderId ? p.was : 0)));
      return full ? amount : Math.max(sat, asks.get(orderId) ?? 0);
    };
    if (old) {
      named.new = creditNoteNumber;
      await writeReplacedNoteEventsInTx(tx, old, memo);
    }
    const blocks = { where: { creditNoteId: noteId }, data: { creditNoteId } };
    await tx.creditNoteApplyBlock.updateMany(blocks);
    await creditNotes.applyReturnCreditInTx(tx, creditNoteId, places, mostOf, tenantId);
    const now = await tx.creditNote.findUnique({ where: { id: creditNoteId }, include: MEMO });
    await writePlaced(tx, tenantId, ret, now);
  }
  return done;
}

/** One price change, over one invoice or more: each its own transaction, started again when its returns changed. */
export class ReturnCreditSwaps {
  readonly said = { memos: [] as PriceAdjustmentMemo[], kept: [] as PriceAdjustmentKeptMemo[] };
  /** The invoices this save has yet to price, each with its new total. */
  readonly next = new Map<string, number>();
  private readonly deps: { prisma: PrismaService; creditNotes: CreditNotesService; gateway: any };
  private tries = 0;
  private credits: any[] = [];
  private changes: ReturnCreditPlan = { swaps: [], kept: [], follow: [] };

  constructor(service: unknown) {
    this.deps = service as typeof this.deps;
  }

  async run(body: (tx: any, after: AfterCommit) => Promise<void>): Promise<void> {
    this.tries = 0;
    await retryOnTxConflict("price adjustment", () =>
      withAfterCommit(this.deps.prisma, body, { timeout: TX_TIMEOUT_MS }),
    );
  }

  async lock(tx: any, inv: any): Promise<void> {
    const lastTry = ++this.tries >= TX_CONFLICT_MAX_ATTEMPTS;
    this.next.delete(inv.id);
    const tenantId = this.deps.prisma.getTenantId();
    this.credits = await lockReturnCredits(tx, tenantId, inv, lastTry, this.next);
  }

  /** The invoice as the price change is to judge it. */
  plan(live: any, updates: any[], isTaxExempt: boolean, flatRate?: number | null) {
    const after = projectedTotals(live, updates, isTaxExempt, flatRate ?? undefined);
    this.changes = planReturnCredits(live, { ...live, ...after }, this.credits, isTaxExempt);
    return { ...live, payments: paymentsWithout(live.payments, this.changes) };
  }

  async commit(tx: any, after: AfterCommit): Promise<void> {
    const { prisma, gateway } = this.deps;
    const { swaps, kept } = this.changes;
    const tenantId = prisma.getTenantId();
    const { memos, voided, minted } = await swapReturnCreditsInTx(tx, this.deps, tenantId, swaps);
    after.push(() => {
      for (const note of voided) if (note) gateway.emitCreditNoteVoided(tenantId, note);
      for (const note of minted) gateway.emitCreditNoteCreated(tenantId, note);
      this.said.kept.push(...kept);
      // A return from two invoices changes twice: the first old memo and the last new one are named.
      for (const memo of memos) {
        const earlier = this.said.memos.find((m) => m.new === memo.old);
        if (earlier) Object.assign(earlier, { new: memo.new, to: memo.to });
        else this.said.memos.push(memo);
      }
    });
  }
}
