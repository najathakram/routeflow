import { randomUUID } from "crypto";
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { toPieces } from "@routeflow/pricing";
import { isTestTenantSlug } from "../common/test-tenant-slug";
import { isPostDeliveryOrderStatus } from "../common/terminal-order-statuses";
import { afterCommit, PrismaService } from "../prisma/prisma.service";
import { figuresAddUp, lineFigures } from "./line-stock-proof";
import { moveLineStock, type StockReturn, type StockStep } from "./line-stock";
import { goodsKept, stockSaves, type StockSave } from "./line-stock-record";
import { needsLivePack, orderStockReference } from "./order-stock";

const MAX_WAITING = 200;
const COUNTS = "STOCK_RULE_COUNTS";
const sum = <T>(all: readonly T[], of: (one: T) => number) =>
  Math.round(all.reduce((n, one) => n + of(one), 0) * 1000) / 1000 || 0;

/**
 * W-3345 step 1: after a save, what the new stock rule (line-stock.ts) would have moved, beside what did move. Only written
 * to the log: ids, figures and one reason, no names. It reads after the save's commit, on its own connection, so it can
 * neither fail nor slow one, and a save that was undone, refused or only a preview is never looked at. Where the rule
 * would have to guess, the log says "not compared" and why.
 *
 * Not seen here: a return undone, and a sale placed, merged or set back, for which the rule has no step. Sending an order
 * out moves no stock by either rule.
 */
@Injectable()
export class LineStockCompare implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LineStockCompare.name);
  /** This server's day (UTC) by outcome, no test business: one AuditLog row, written whole after every look. */
  totals: Record<string, number> = {};
  private day = "";
  private rowId = "";
  private testing = false;
  private waiting = 0;
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    stockSaves.note = (save) => {
      const at = new Date();
      const saved = afterCommit.getStore();
      if (!saved) return this.skip(save, "noTransaction");
      saved.push(() => {
        if (this.waiting >= MAX_WAITING) return this.skip(save, "busy");
        this.waiting++;
        const note = { ...save, kept: goodsKept.get(saved) };
        this.last = this.last.then(() => this.compare(note, at)).finally(() => this.waiting--);
      });
    };
  }
  async onModuleDestroy() {
    stockSaves.note = undefined;
    if (this.waiting) this.count("restart", this.waiting, false);
    await this.keepCounts();
  }

  async compare(save: StockSave, at: Date): Promise<void> {
    const notCompared: Record<string, number> = {};
    try {
      const business = await this.prisma.tenant.findFirst({ where: { id: save.tenantId ?? "" } });
      this.testing = isTestTenantSlug(business?.slug);
      const ids = new Set([...save.held, ...save.final].map((l) => l.productId));
      // One after the other: one connection is all it takes from the saves of that moment.
      for (const id of ids) {
        const why = id && (await this.compareProduct(save, id, at));
        if (!why) continue;
        this.count(why);
        notCompared[why] = (notCompared[why] ?? 0) + 1;
      }
    } catch (e) {
      this.count("failed");
      this.write("warn", save, null, { failed: (e as Error)?.message?.slice(-300) });
    }
    if (Object.keys(notCompared).length) this.write("log", save, null, { notCompared });
    this.testing = false;
    await this.keepCounts();
  }

  /** Answers why it isn't compared; nothing when it is. */
  private async compareProduct(
    save: StockSave,
    productId: string,
    at: Date,
  ): Promise<string | void> {
    const db = this.prisma;
    const { tenantId, order } = save;
    let held = save.held.filter((l) => l.productId === productId);
    const final = save.final.filter((l) => l.productId === productId);
    let live = held.filter((l) => l.status !== "CANCELLED");
    /** The line's own pack, then the one its goods left in, then the product's. */
    let packNow: unknown = null;
    const pieces = (l: StockSave["held"][number], qty: unknown) =>
      toPieces(l, qty, live.find((h) => idOf(h) === idOf(l))?.packAtSale ?? packNow);

    // A list saved as new lines: one line for one line is the same line under a new id.
    const gone = live.filter((h) => !final.some((f) => f.id === h.id));
    const added = final.filter((f) => !live.some((h) => h.id === f.id));
    const renamed = new Map<string, string>();
    if (save.recreated && gone.length && added.length) {
      if (gone.length > 1 || added.length > 1) return "madeNew";
      renamed.set(gone[0].id!, added[0].id!);
    }
    const idOf = (l: { id?: string }) => renamed.get(l.id!) ?? l.id!;

    const stepsOf = (): StockStep[] => {
      if (save.event === "CANCEL" || save.event === "DELETE")
        return [{ kind: "takeBack", saleId: order.id }];
      const steps: StockStep[] = [];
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
      return steps;
    };
    const today = save.moved.get(productId) ?? 0;
    if (stepsOf().length === 0 && today === 0) return;
    if (save.reopened || save.event === "DEMOTE") return "noStep";
    if (save.answered) return "answered";
    if (live.some((l) => save.kept?.has(l.id))) return "goodsKept";

    const now = await db.order.findFirst({
      where: { id: order.id, tenantId },
      select: {
        createdAt: true,
        customerId: true,
        customer: { select: { isWalkIn: true } },
        lineItems: { where: { productId } },
      },
    });
    if (now?.customer.isWalkIn) return "walkIn";
    const seen = new Set([...held, ...final].map((l) => l.id));
    const others = (now?.lineItems ?? []).filter((l) => !seen.has(l.id));
    const old = (l: { outPieces?: unknown; status?: string; deliveredQty?: unknown }) =>
      l.outPieces == null && !(l.status === "CANCELLED" && !Number(l.deliveredQty));
    // A save that moves no goods doesn't bring a line's figures up to date: here they are worked out like there, only read.
    // This save's pieces count too: its SALE rows are in.
    const all = [...held, ...others];
    const moved = { productId, qty: 0, outPieces: today };
    const figures = await lineFigures(db, orderStockReference(order.id), [...all, moved] as never);
    const before = new Map(all.map((l) => [l.id, String(l.outPieces)]));
    const fill = <L extends { id?: string; outPieces?: unknown }>(l: L): L =>
      before.get(l.id) === String(l.outPieces) ? { ...l, ...figures.get(l.id!) } : l;
    held = held.map(fill);
    const lines = [...held, ...others.map(fill)];
    if (lines.some(old)) return "oldLine";
    const outNow = (now?.lineItems ?? []).filter((l) => seen.has(l.id)).map(fill);
    // The save itself left a line empty: nothing says in which size its goods left.
    if (outNow.some(old)) return "sizeUnknown";
    const expected = held.reduce((n, l) => n + Number(l.outPieces ?? 0), today);
    // A line that is gone took its figures along: there the SALE rows below are the check.
    const allThere = gone.every((l) => idOf(l) !== l.id || outNow.some((n) => n.id === l.id));
    const off = outNow.reduce((n, l) => n + Number(l.outPieces), -expected);
    if (allThere && Math.abs(off) > 0.0005) return "changed";
    // An older server sells without writing the figures: what the lines held, and this save's pieces, against the rows.
    if (!(await figuresAddUp(db, orderStockReference(order.id), [...lines, moved] as never)))
      return "figuresBehind";
    live = held.filter((l) => l.status !== "CANCELLED");
    if (live.some((l) => needsLivePack(l) && l.packAtSale == null && Number(l.outPieces)))
      return "sizeUnknown";
    packNow = (await db.product.findFirst({ where: { id: productId, tenantId } }))?.unitsPerBox;
    const steps = stepsOf();

    const cut = steps.some((s) => s.kind === "cut");
    const delivered = isPostDeliveryOrderStatus(order.status);
    const partly = live.some((l) => {
      const saved = outNow.find((x) => x.id === l.id)?.deliveredQty ?? l.deliveredQty;
      const least = Math.min(Number(saved ?? 0), Number(l.deliveredQty ?? 0));
      return delivered ? least < Number(l.qty) : least > 0;
    });
    // Goods the customer got stay out, and the rule's step for a cancel or a delete takes all of them back.
    if ((cut || steps[0]?.kind === "takeBack") && partly) return "partDelivery";

    const first = await db.stockMovement.findFirst({
      where: { tenantId, productId, type: "SALE", reference: orderStockReference(order.id) },
      orderBy: { createdAt: "asc" },
    });
    const firstOut = first?.createdAt ?? now?.createdAt ?? at;
    const since = { gt: firstOut, lt: at };
    if (cut && delivered) {
      const where = { tenantId, productId };
      const product = { tenantId, entityType: "Product", entityId: productId };
      const counted =
        (await db.stockCountLine.findFirst({
          where: { ...where, mode: "REPLACE", updatedAt: since },
        })) ??
        (await db.stockMovement.findFirst({
          where: { ...where, reference: "PRODUCT_COUNT", createdAt: since },
        })) ??
        (await db.auditLog.findFirst({
          where: { ...product, action: "stock.counted", createdAt: since },
        }));
      if (counted) return "countedSinceItLeft";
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
      if (r.items.some((i) => !i.restock)) return "brokenGoods";
      if (r.items.length > 1) return "returnOnTwoLines";
      const rows = await db.stockMovement.findMany({
        where: { tenantId, productId, type: "RETURN", reference: `RET-${r.id.slice(0, 8)}` },
        orderBy: { createdAt: "asc" },
      });
      if (rows.length === 0) return "returnWithoutRow";
      if (rows[0].createdAt > at || (saleId !== order.id && rows[0].createdAt < firstOut)) continue;
      if (saleId !== order.id) return "returnOnAnotherSale";
      const lineId = item.sourceOrderItemId && idOf({ id: item.sourceOrderItemId });
      const back = rows.reduce((n, m) => n + Number(m.quantity), 0);
      const none = { restock: true, counted: false, alreadyBack: [], took: [], onTruck: 0 };
      returns.push({ id: r.id, saleId, lineId, pieces: back, at: +rows[0].createdAt, ...none });
    }
    const empty = { back: 0, saidBack: 0, kept: 0, missed: 0, missedBefore: 0, ended: 0 };
    const { parts } = moveLineStock(
      {
        lines: lines.map((l) => ({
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
    const rule = sum(parts, (p) => -p.stock);
    // Marked, for the papers can't say if the returned pieces were the moved ones: a return, then one save that moves
    // pieces between two lines. Ruled 2026-12-29: they weren't.
    const guess = returns.length > 0 && cut && steps.some((s) => s.kind !== "cut");
    // W-3342: a plain line takes the bare count of its bill as packs, also the pieces of a box added there. Both rules then
    // get the same wrong paper, and only the bill still says how many pieces are right.
    let bill = rule;
    if (final.length > 0 && final.every((l) => l.boxes == null) && Number(packNow) > 1) {
      const invoice = { orderId: order.id, tenantId, status: { not: "VOID" as const } };
      const billed = await db.invoiceItem.findMany({ where: { productId, invoice } });
      const sameCount = sum(billed, (i) => Number(i.qty)) === sum(final, (l) => Number(l.qty));
      if (sameCount && billed.some((i) => i.boxes != null)) {
        const pack = live[0]?.packAtSale ?? packNow;
        const right = sum(billed, (i) => toPieces(i, i.qty, pack));
        bill = sum([rule, right, -sum(final, (l) => pieces(l, l.qty))], (n) => n);
      }
    }
    const same = rule === today && bill === today;
    this.count(same ? "same" : "differs");
    if (same && !guess) return;
    this.write("log", save, productId, {
      today,
      rule,
      ...(bill === rule ? {} : { bill }),
      ...(guess ? { guess: "returnThenMovedBetweenLines" } : {}),
      steps: steps.map((s) => [
        s.kind,
        "lineId" in s ? s.lineId : null,
        "pieces" in s ? s.pieces : 0,
      ]),
      why: parts.map((p) => [p.why, p.lineId, p.pieces, p.stock]),
    });
  }

  /** A save nobody looks at. `testing` is of the one being looked at, so it doesn't count here. */
  private skip(save: StockSave, why: string) {
    this.count(why, 1, false);
    this.write("log", save, null, { notCompared: { [why]: 1 } }, false);
  }
  private count(outcome: string, n = 1, testing = this.testing) {
    if (testing) return;
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.day) [this.day, this.rowId, this.totals] = [day, randomUUID(), {}];
    this.totals[outcome] = (this.totals[outcome] ?? 0) + n;
  }
  private async keepCounts() {
    if (!this.rowId) return;
    const [id, meta] = [this.rowId, { ...this.totals }];
    const create = { id, action: COUNTS, entityType: COUNTS, entityId: this.day, meta };
    await this.prisma.auditLog
      .upsert({ where: { id }, create, update: { meta } })
      .catch((e: Error) => this.logger.warn(`counts not written: ${e.message.slice(-300)}`));
  }
  private write(
    as: "log" | "warn",
    s: StockSave,
    productId: string | null,
    figures: object,
    testing = this.testing,
  ) {
    const where = { tenantId: s.tenantId, orderId: s.order.id, status: s.order.status, productId };
    const line = { ...where, event: s.event, ...(testing ? { test: true } : {}), ...figures };
    this.logger[as](`stock rule beside today's: ${JSON.stringify(line)}`);
  }
}

/** Yesterday (UTC) in one line for the nightly mail, over every server's row. */
export async function stockRuleDay(db: any): Promise<string> {
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const rows = await db.auditLog.findMany({ where: { entityType: COUNTS, entityId: day } });
  const n: Record<string, number> = {};
  for (const row of rows)
    for (const [outcome, count] of Object.entries(row.meta as Record<string, number>))
      n[outcome] = (n[outcome] ?? 0) + count;
  const { same = 0, differs = 0, ...skipped } = n;
  const why = Object.entries(skipped).map(([reason, count]) => `${reason} ${count}`);
  return `New stock rule on ${day}: ${same + differs} stock changes compared, ${differs} different. Not compared: ${why.join(", ") || "0"}.`;
}
