import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { toPieces } from "@routeflow/pricing";
import { isPostDeliveryOrderStatus } from "../common/terminal-order-statuses";
import { PrismaService } from "../prisma/prisma.service";
import { lineFigures } from "./line-stock-proof";
import { moveLineStock, type StockReturn, type StockStep } from "./line-stock";
import { stockSaves, type StockSave } from "./line-stock-record";
import { orderStockReference } from "./order-stock";

/** Longer than any order transaction may take, so the save is in the database, or was undone, by then. */
const WAIT_MS = 30_000;
const MAX_WAITING = 200;

/**
 * W-3345 step 1: after a save, what the new stock rule (line-stock.ts) would have moved, beside what did move. Only written
 * to the log: ids, figures and one reason, no names. It reads after the save, on its own connection, so it can neither
 * fail nor slow one. Where the rule would have to guess, the log says "not compared" and why.
 *
 * Not seen here: a return undone, and a sale placed, merged or set back, for which the rule has no step.
 */
@Injectable()
export class LineStockCompare implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LineStockCompare.name);
  /** Since this server started. */
  readonly totals = { same: 0, differs: 0, notCompared: 0, failed: 0 };
  private waiting = 0;
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    stockSaves.note = (save) => {
      const at = new Date();
      if (this.waiting >= MAX_WAITING) return this.skip(save, null, "busy");
      this.waiting++;
      setTimeout(() => {
        this.last = this.last.then(() => this.compare(save, at)).finally(() => this.waiting--);
      }, WAIT_MS).unref();
    };
  }
  onModuleDestroy() {
    stockSaves.note = undefined;
  }

  async compare(save: StockSave, at: Date): Promise<void> {
    try {
      const ids = new Set([...save.held, ...save.final].map((l) => l.productId));
      // One after the other: one connection is all it takes from the saves of that moment.
      for (const id of ids) if (id) await this.compareProduct(save, id, at);
    } catch (e) {
      this.totals.failed++;
      this.write("warn", save, null, { failed: (e as Error)?.message?.slice(-300) });
    }
  }

  private async compareProduct(save: StockSave, productId: string, at: Date) {
    const db = this.prisma;
    const { tenantId, order } = save;
    const skip = (why: string) => this.skip(save, productId, why);
    const product = await db.product.findFirst({ where: { id: productId, tenantId } });
    const pieces = (l: StockSave["held"][number], qty: unknown) =>
      toPieces(l, qty, product?.unitsPerBox);
    let held = save.held.filter((l) => l.productId === productId);
    const final = save.final.filter((l) => l.productId === productId);
    const live = held.filter((l) => l.status !== "CANCELLED");

    // A list saved as new lines: one line for one line is the same line under a new id.
    const gone = live.filter((h) => !final.some((f) => f.id === h.id));
    const added = final.filter((f) => !live.some((h) => h.id === f.id));
    const renamed = new Map<string, string>();
    if (save.recreated && gone.length && added.length) {
      if (gone.length > 1 || added.length > 1) return skip("madeNew");
      renamed.set(gone[0].id!, added[0].id!);
    }
    const idOf = (l: { id?: string }) => renamed.get(l.id!) ?? l.id!;

    const steps: StockStep[] = [];
    if (save.event === "CANCEL" || save.event === "DELETE")
      steps.push({ kind: "takeBack", saleId: order.id });
    else {
      for (const h of live) {
        const f = final.find((x) => x.id === idOf(h));
        const more = (f ? pieces(f, f.qty) : 0) - pieces(h, h.qty);
        if (more > 0) steps.push({ kind: "raise", lineId: idOf(h), pieces: more });
        if (more < 0) steps.push({ kind: "cut", lineId: idOf(h), pieces: -more });
      }
      for (const f of final.filter((x) => !live.some((h) => idOf(h) === x.id)))
        steps.push({
          kind: "newLine",
          saleId: order.id,
          lineId: f.id!,
          pieces: pieces(f, f.qty),
          at: +at,
        });
    }
    const today = save.moved.get(productId) ?? 0;
    if (steps.length === 0 && today === 0) return;
    if (save.reopened || save.event === "DEMOTE") return skip("noStep");
    if (save.answered) return skip("answered");

    const now = await db.order.findFirst({
      where: { id: order.id, tenantId },
      select: {
        createdAt: true,
        customerId: true,
        customer: { select: { isWalkIn: true } },
        lineItems: { where: { productId } },
      },
    });
    if (now?.customer.isWalkIn) return skip("walkIn");
    const seen = new Set([...held, ...final].map((l) => l.id));
    const others = (now?.lineItems ?? []).filter((l) => !seen.has(l.id));
    const old = (l: { outPieces?: unknown; status?: string; deliveredQty?: unknown }) =>
      l.outPieces == null && !(l.status === "CANCELLED" && !Number(l.deliveredQty));
    // A save that moves no goods doesn't bring a line's figures up to date: here they are worked out like there, only read.
    const all = [...held, ...others];
    const figures = await lineFigures(db, orderStockReference(order.id), all as never);
    const before = new Map(all.map((l) => [l.id, String(l.outPieces)]));
    const fill = <L extends { id?: string; outPieces?: unknown }>(l: L): L =>
      before.get(l.id) === String(l.outPieces) ? { ...l, ...figures.get(l.id!) } : l;
    held = held.map(fill);
    if ([...held, ...others.map(fill)].some(old)) return skip("oldLine");
    const outNow = (now?.lineItems ?? []).filter((l) => seen.has(l.id)).map(fill);
    const expected = held.reduce((n, l) => n + Number(l.outPieces ?? 0), today);
    if (Math.abs(outNow.reduce((n, l) => n + Number(l.outPieces), 0) - expected) > 0.0005)
      return skip("undoneOrChanged");

    const cut = steps.some((s) => s.kind === "cut");
    const delivered = isPostDeliveryOrderStatus(order.status);
    const partly = live.some((l) => {
      const saved = outNow.find((x) => x.id === l.id)?.deliveredQty ?? l.deliveredQty;
      const least = Math.min(Number(saved ?? 0), Number(l.deliveredQty ?? 0));
      return delivered ? least < Number(l.qty) : least > 0;
    });
    if (cut && partly) return skip("partDelivery");

    const first = await db.stockMovement.findFirst({
      where: { tenantId, productId, type: "SALE", reference: orderStockReference(order.id) },
      orderBy: { createdAt: "asc" },
    });
    const firstOut = first?.createdAt ?? now?.createdAt ?? at;
    const since = { gt: firstOut, lt: at };
    if (cut && delivered) {
      const where = { tenantId, productId };
      const counted =
        (await db.stockCountLine.findFirst({
          where: { ...where, mode: "REPLACE", updatedAt: since },
        })) ??
        (await db.stockMovement.findFirst({
          where: { ...where, reference: "PRODUCT_COUNT", createdAt: since },
        })) ??
        (await db.auditLog.findFirst({
          where: { tenantId, entityId: productId, action: "stock.counted", createdAt: since },
        }));
      if (counted) return skip("countedSinceItLeft");
    }

    // Returns of this sale. One on another sale of the customer can hold a cut back: named, not worked out here.
    const found = !now
      ? []
      : await db.return.findMany({
          where: {
            tenantId,
            customerId: now.customerId,
            status: { in: ["RECEIVED", "REFUNDED"] },
            items: { some: { productId } },
          },
          include: { items: { where: { productId } } },
        });
    const returns: StockReturn[] = [];
    for (const r of found) {
      const [item] = r.items;
      const saleId = item.sourceOrderId ?? r.orderId;
      if (saleId !== order.id && !(cut && delivered)) continue;
      if (r.items.some((i) => !i.restock)) return skip("brokenGoods");
      if (r.items.length > 1) return skip("returnOnTwoLines");
      const rows = await db.stockMovement.findMany({
        where: { tenantId, productId, type: "RETURN", reference: `RET-${r.id.slice(0, 8)}` },
        orderBy: { createdAt: "asc" },
      });
      if (rows.length === 0) return skip("returnWithoutRow");
      if (rows[0].createdAt > at || (saleId !== order.id && rows[0].createdAt < firstOut)) continue;
      if (saleId !== order.id) return skip("returnOnAnotherSale");
      const lineId = item.sourceOrderItemId && idOf({ id: item.sourceOrderItemId });
      const back = rows.reduce((n, m) => n + Number(m.quantity), 0);
      const none = { restock: true, counted: false, alreadyBack: [], took: [], onTruck: 0 };
      returns.push({ id: r.id, saleId, lineId, pieces: back, at: +rows[0].createdAt, ...none });
    }
    const empty = { back: 0, saidBack: 0, kept: 0, missed: 0, missedBefore: 0, ended: 0 };
    const { parts } = moveLineStock(
      {
        lines: [...held, ...others.map(fill)].map((l) => ({
          id: idOf(l),
          saleId: order.id,
          billed: l.status === "CANCELLED" ? 0 : pieces(l, l.qty),
          delivered: pieces(l, l.deliveredQty ?? 0),
          out: Number(l.outPieces ?? 0),
          ...empty,
        })),
        sales: [{ id: order.id, delivered, firstOutAt: +firstOut, usedFound: [] }],
        returns,
        found: [],
        look: null,
        lookMisses: 0,
      },
      steps,
    );
    const rule = Math.round(parts.reduce((n, p) => n - p.stock, 0) * 1000) / 1000 || 0;
    // Marked, for the papers can't say if the returned pieces were the moved ones: a return, then one save that moves
    // pieces between two lines. Ruled 2026-12-29: they weren't.
    const guess = returns.length > 0 && cut && steps.some((s) => s.kind !== "cut");
    if (rule === today) this.totals.same++;
    else this.totals.differs++;
    if (rule === today && !guess) return;
    this.write("log", save, productId, {
      today,
      rule,
      ...(guess ? { guess: "returnThenMovedBetweenLines" } : {}),
      steps: steps.map((s) => [
        s.kind,
        "lineId" in s ? s.lineId : null,
        "pieces" in s ? s.pieces : 0,
      ]),
      why: parts.map((p) => [p.why, p.lineId, p.pieces, p.stock]),
    });
  }

  private skip(save: StockSave, productId: string | null, notCompared: string) {
    this.totals.notCompared++;
    this.write("log", save, productId, { notCompared });
  }
  private write(as: "log" | "warn", s: StockSave, productId: string | null, figures: object) {
    const where = { tenantId: s.tenantId, orderId: s.order.id, status: s.order.status, productId };
    const line = { ...where, event: s.event, ...figures, totals: this.totals };
    this.logger[as](`stock rule beside today's: ${JSON.stringify(line)}`);
  }
}
