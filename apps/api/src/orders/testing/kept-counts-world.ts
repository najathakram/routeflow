/**
 * W-2900: one order, its stops and its invoices in memory, driven step by step through the real code: the stop close, the
 * draft's rebuild, a saved invoice with its check, Reopen, Deliver again and Undo. No database, and no stock rows: what a
 * settle books is counted here. A spec that uses it mocks `settleStockForEdit` and hands the mock over.
 */
import { computeLineSubtotal, roundMoney, sumInvoiceTotals } from "@routeflow/pricing";
import { InvoicesService } from "../../invoices/invoices.service";
import { recomputeOrderFromInvoices } from "../../invoices/order-backsync";
import { SplitInvoiceFakeDb, fakeOrderLine } from "../../invoices/testing/split-invoice-fake-db";
import { buildSplitInvoicesService } from "../../invoices/testing/split-invoice-service";
import { assertWholeSaleDraftNotBelowDelivered } from "../../invoices/whole-sale-draft-guard";
import {
  lockStopOrdersAndFit,
  reconcileDeliveredStopOrders,
} from "../../routes/complete-payment-reconcile";
import { deliveredQtyRecompute } from "../../routes/delivered-so-far";
import { RoutesService } from "../../routes/routes.service";
import { applyStopOutcomes } from "../../routes/stop-outcome";
import { createMockPrisma } from "../../testing/prisma-mock";
import { holdsLiveDeliveredLine } from "../delivered-line-lock";
import { shouldSkipInPlaceResync } from "../merge-idempotency";
import { resyncsInPlace } from "../order-carrier-guard";
import { syncInvoicesAfterEdit } from "../order-edit-invoice-sync";
import { updateStatusWithShipMarker } from "../order-ship-state";
import { buildStatusUpdateData } from "../order-status-claim";
import { orderTotalsOf } from "../order-totals";

type Row = Record<string, any>;
export interface SeedLine {
  id: string;
  qty: number;
  price: number;
  /** Sold by the box of this many: `qty` counts boxes here, and so do the steps. */
  pack?: number;
  lineDiscount?: number;
  /** One free in every `free` units. */
  free?: number;
  /** A levy per piece. */
  levy?: number;
  /** Typed on the order by name: no product behind it. */
  unlisted?: true;
}
export interface Seed {
  lines: SeedLine[];
  taxRate?: number;
  discount?: number;
  /** The switch "the invoice leads". */
  led?: boolean;
  /** Billed before the visit: one draft (the default), two drafts that share the first line, two that share none, or sent. */
  bills?: "draft" | "two" | "apart" | "sent";
}
export type Typed = { qty?: number; price?: number } | null;
export type Step =
  | { visit: Record<string, number>; unbilled?: true }
  | {
      save: Record<string, Typed>;
      charge?: number;
      add?: Array<{ of: string; qty: number; price: number }>;
    }
  | { reopen: true }
  | { send: true }
  | { undo: true }
  | { page: Record<string, number> }
  | { updateFromOrder: true };

const clone = <T>(v: T): T => structuredClone(v);
const fits = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([k, c]) => {
    if (c === undefined) return true;
    if (k === "OR") return c.some((w: Row) => fits(row, w));
    if (k === "AND") return [c].flat().every((w: Row) => fits(row, w));
    const v = row[k] ?? null;
    if (c === null || typeof c !== "object") return v === c;
    return Object.entries<any>(c).every(([op, x]) => {
      if (op === "in") return x.includes(v);
      if (op === "notIn") return !x.includes(v);
      if (op === "not") return v !== x;
      if (op === "gt") return Number(v) > x;
      if (op === "lte") return Number(v) <= x;
      throw new Error(`kept-counts-world: unknown filter ${k}.${op}`);
    });
  });
const written = (row: Row, data: Row) => {
  for (const [k, v] of Object.entries<any>(data))
    if (v !== undefined)
      row[k] = v?.increment === undefined ? v : roundMoney(Number(row[k] ?? 0) + v.increment);
};

let built: { p: any; invoices: any } | undefined;
async function services() {
  if (!built) {
    const p: any = createMockPrisma();
    built = { p, invoices: await buildSplitInvoicesService(InvoicesService, p) };
  }
  return built;
}

/** A saved invoice, as the app does it: a draft is checked first, then the order follows. */
async function checkedBackSync(host: object, tx: unknown, inv: Row, rows: Array<{ data: Row }>) {
  if (inv.status === "DRAFT") await assertWholeSaleDraftNotBelowDelivered(tx as never, "o1", rows);
  const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  await recomputeOrderFromInvoices({ ...host, logger } as never, "o1", tx);
}

export class KeptCountsWorld {
  readonly db = new SplitInvoiceFakeDb();
  visits: Row[] = [];
  audit: Row[] = [];
  revisions: Row[] = [];
  /** What the credit check was asked to judge, oldest first. */
  judged: number[] = [];
  /** Pieces booked out of stock, by order line. */
  out: Record<string, number> = {};
  private stops = 0;
  private constructor(
    private readonly seed: Seed,
    private readonly p: any,
    private readonly invoices: any,
    private readonly settle: jest.Mock,
  ) {}

  static async open(seed: Seed, settle: jest.Mock): Promise<KeptCountsWorld> {
    const { p, invoices } = await services();
    const w = new KeptCountsWorld(seed, p, invoices, settle);
    w.install();
    await w.start();
    return w;
  }

  get order(): Row {
    return this.db.orders.get("o1")!;
  }
  private of = (id: string) => this.seed.lines.find((l) => l.id === id);
  private tx: any;

  private install() {
    const { p, db } = this;
    db.install(p);
    const table = (name: string, rows: () => Row[]) => {
      const t = p[name];
      t.findMany.mockImplementation(async ({ where }: Row = {}) =>
        clone(rows().filter((r) => fits(r, where))),
      );
      t.findFirst.mockImplementation(async ({ where }: Row = {}) =>
        clone(rows().find((r) => fits(r, where)) ?? null),
      );
      t.count.mockImplementation(
        async ({ where }: Row = {}) => rows().filter((r) => fits(r, where)).length,
      );
      const add = (data: Row) => (rows().push({ id: `${name}${rows().length}`, ...data }), data);
      t.create.mockImplementation(async ({ data }: Row) => clone(add(clone(data))));
      t.createMany.mockImplementation(async ({ data }: Row) => ({
        count: [data].flat().map((d: Row) => add(clone(d))).length,
      }));
      t.updateMany.mockImplementation(async ({ where, data }: Row) => {
        const hit = rows().filter((r) => fits(r, where));
        for (const r of hit) written(r, data);
        return { count: hit.length };
      });
    };
    table("deliveryMutation", () => this.visits);
    table("auditLog", () => this.audit);
    table("orderRevision", () => this.revisions);
    p.deliveryMutation.deleteMany.mockImplementation(async ({ where }: Row) => {
      const was = this.visits.length;
      this.visits = this.visits.filter((v) => !fits(v, where));
      return { count: was - this.visits.length };
    });
    p.orderRevision.aggregate.mockImplementation(async () => ({
      _max: { revisionNumber: this.revisions.length || null },
    }));
    p.trackedCategory.findMany.mockResolvedValue([]);
    p.regulatedSalesLedger.findMany.mockResolvedValue([]);
    p.product.findMany.mockResolvedValue([]);
    p.customer.findFirst.mockResolvedValue({ isTaxExempt: false });
    p.return.count.mockResolvedValue(0);

    // the order, with its lines as the real client reads them
    const hydrate = (l: Row) => ({
      ...clone(l),
      invoiceItems: db.invoiceItems
        .filter((i) => i.orderItemId === l.id)
        .map((i) => ({
          ...clone(i),
          invoice: { status: db.invoices.find((v) => v.id === i.invoiceId)!.status },
        })),
      order: {
        status: this.order.status,
        deliveryMutations: this.visits.filter((v) => v.type === "REFUSED").slice(0, 1),
      },
    });
    const lines = (where?: Row) => db.orderItems.filter((l) => fits(l, where)).map(hydrate);
    const readOrder = async ({ where = {}, include }: Row) => {
      const { id, status } = where;
      if (id !== "o1" || (status && status !== this.order.status)) return null;
      const bills = include?.invoices;
      return {
        ...clone(this.order),
        customer: { id: "c1", isTaxExempt: false },
        ...{ routeRun: { status: "IN_PROGRESS" }, routeRunStop: { status: "COMPLETED" } },
        ...(include?.lineItems ? { lineItems: lines(include.lineItems.where) } : {}),
        ...(bills ? { invoices: db.invoicesOf("o1") } : {}),
      };
    };
    for (const m of ["findUnique", "findFirst", "findUniqueOrThrow"])
      p.order[m].mockImplementation(readOrder);
    p.order.findMany.mockImplementation(async () => [clone(this.order)]);
    p.order.count.mockResolvedValue(0); // nobody moved it off the stop
    p.order.updateMany.mockImplementation(async ({ where, data }: Row) => {
      if (!fits(this.order, where)) return { count: 0 };
      written(this.order, data);
      return { count: 1 };
    });
    p.order.update.mockImplementation(async ({ where, data }: Row) => {
      if (!fits(this.order, where)) throw Object.assign(new Error("gone"), { code: "P2025" });
      written(this.order, data);
      return clone(this.order);
    });
    p.orderItem.findMany.mockImplementation(async ({ where }: Row = {}) => {
      const { order: _order, ...own } = where ?? {};
      return lines(own);
    });
    p.orderItem.findFirst.mockImplementation(
      async ({ where }: Row = {}) => lines(where)[0] ?? null,
    );
    p.orderItem.count.mockImplementation(async ({ where }: Row = {}) => lines(where).length);
    p.orderItem.updateMany.mockImplementation(async ({ where, data }: Row) => {
      const hit = db.orderItems.filter((l) => fits(l, where));
      for (const l of hit) written(l, data);
      return { count: hit.length };
    });
    p.orderItem.create.mockImplementation(async ({ data }: Row) => {
      const made = fakeOrderLine({ deliveredQty: 0, ...data, id: `N${db.orderItems.length}` });
      db.orderItems.push(made);
      return clone(made);
    });
    const readRows = p.invoiceItem.findMany.getMockImplementation();
    p.invoiceItem.findMany.mockImplementation(async ({ where = {}, ...args }: Row) => {
      const { invoice, ...own } = where;
      const rows: Row[] = await readRows({ ...args, where: own });
      const status = (r: Row) => db.invoices.find((i) => i.id === r.invoiceId)!.status;
      return rows
        .filter((r) => !invoice || fits({ orderId: "o1", status: status(r) }, invoice))
        .map((r) => ({ ...r, invoice: { status: status(r) } }));
    });
    const firstInvoice = p.invoice.findFirst.getMockImplementation();
    p.invoice.findFirst.mockImplementation(async (args: Row) =>
      args.where.OR || args.where.status === "WRITTEN_OFF" ? null : firstInvoice(args),
    );

    // a refused step leaves nothing behind
    p.$executeRaw = jest.fn(async () => 0);
    this.tx = { ...p.forTenant(), $executeRaw: p.$executeRaw, $queryRaw: jest.fn(async () => []) };
    p.tenantTransaction = jest.fn(async (fn: (t: unknown) => unknown) => fn(this.tx));
    this.settle.mockReset();
    this.settle.mockImplementation(async (...a: any[]) => this.book(a[3], a[4], a[7]));
  }

  /** What `settleStockForEdit` books: a line counts at least what of it was delivered. */
  private book(held: Row[], now: Row[], o?: { correctedDelivered?: Map<string, number> }) {
    for (const id of new Set([...held, ...now].map((l) => l.id as string))) {
      const was = held.find((h) => h.id === id && h.status !== "CANCELLED");
      const is = now.find((l) => l.id === id);
      const came = Number(was?.deliveredQty ?? 0);
      const had = was ? Math.max(Number(was.qty), came) : 0;
      const has = Math.max(Number(is?.qty ?? 0), o?.correctedDelivered?.get(id) ?? came);
      this.out[id] = roundMoney((this.out[id] ?? 0) + has - had);
    }
  }

  private figures(id: string, count: number, price: number, row: Row = {}) {
    const s = this.of(id);
    const qty = roundMoney(count * (s?.pack ?? 1));
    const shape = s?.pack
      ? { boxes: Math.floor(qty / s.pack), pieces: qty % s.pack, unitsPerBox: s.pack }
      : { boxes: null, pieces: null, unitsPerBox: null };
    const freeUnits = s?.free ? Math.floor(count / s.free) : 0;
    const own = computeLineSubtotal({ ...shape, qty, unitPrice: price, freeUnits });
    const off = Math.min(own, Number(row.lineDiscount ?? 0));
    return {
      ...shape,
      qty,
      unitPrice: price,
      subtotal: roundMoney(own - off),
      promoFreeUnits: freeUnits || null,
      categoryTaxAmount: roundMoney(qty * (s?.levy ?? 0)),
    };
  }

  private async start() {
    const { seed, db } = this;
    const taxRate = seed.taxRate ?? 0;
    const lines = seed.lines.map((s, position) => {
      const levy = s.levy
        ? {
            trackedCategoryId: "cat",
            categoryTaxType: "EXCISE_PER_UNIT",
            categoryTaxRate: s.levy,
            categoryPriceIncludesTax: false,
          }
        : {};
      const lineDiscount = s.lineDiscount ?? 0;
      const money = this.figures(s.id, s.qty, s.price, { lineDiscount });
      return fakeOrderLine({
        ...{ id: s.id, productId: s.unlisted ? null : `p${s.id}`, name: s.id },
        ...{ ...money, lineDiscount, ...levy },
        ...{ invoicedQty: 0, deliveredQty: 0, position },
        product: { name: s.id, unitsPerBox: s.pack ?? null, trackedCategoryId: null },
      });
    });
    const order: Row = {
      ...{ id: "o1", customerId: "c1", orderNumber: "O1", status: "OUT_FOR_DELIVERY" },
      ...{ fulfillPath: "ROUTE", shippingFee: 0, discountAmount: seed.discount ?? 0 },
      ...{ routeRunId: "run", routeRunStopId: "s0", notes: null, orderDate: new Date(0) },
    };
    db.addOrder(order, lines);
    this.retotal(taxRate);
    for (const l of lines) this.out[l.id] = Number(l.qty);
    if (seed.bills === "two") {
      const [first, ...rest] = seed.lines;
      const half = Math.floor(first.qty / 2);
      await this.bill([{ id: first.id, count: half }], taxRate);
      const others = rest.map((l) => ({ id: l.id, count: l.qty }));
      await this.bill([{ id: first.id, count: first.qty - half }, ...others], taxRate);
    } else if (seed.bills === "apart") {
      for (const own of [seed.lines.slice(0, 1), seed.lines.slice(1)])
        await this.bill(
          own.map((l) => ({ id: l.id, count: l.qty })),
          taxRate,
        );
    } else {
      await this.invoices.createInvoiceFromOrder("o1", this.tx);
      if (seed.bills === "sent") db.invoices[0].status = "SENT";
    }
  }

  private async bill(rows: Array<{ id: string; count: number }>, taxRate: number) {
    const { db } = this;
    const id = `i${db.invoices.length + 1}`;
    db.invoices.push({
      ...{ id, orderId: "o1", customerId: "c1", tenantId: "t", invoiceNumber: id, status: "DRAFT" },
      ...{ deliveryBatchId: null, depositPercent: null, dueDate: null, discount: 0 },
      ...{ shippingFee: 0, payments: [], createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 1)) },
    });
    for (const { id: of, count } of rows) {
      const l = db.line(of);
      const money = this.figures(of, count, Number(l.unitPrice));
      const at = { invoiceId: id, orderItemId: of, productId: l.productId, description: of };
      db.invoiceItems.push({ id: `${id}${of}`, ...at, ...money, taxRate, priceType: "STANDARD" });
      l.invoicedQty = roundMoney(Number(l.invoicedQty) + money.qty);
    }
    this.sum(db.invoices.at(-1)!);
  }

  private sum(inv: Row) {
    const rows = this.db.invoiceItems.filter((i) => i.invoiceId === inv.id);
    const t = sumInvoiceTotals(rows as never, {
      discount: Number(inv.discount ?? 0),
      shipping: Number(inv.shippingFee ?? 0),
      discountBase: "LEGACY_POST_TAX",
    });
    Object.assign(inv, { subtotal: t.subtotal, taxAmount: t.tax, total: t.total });
  }

  private retotal(taxRate: number) {
    const { order, db } = this;
    const live = db.orderItems.filter((l) => l.status !== "CANCELLED");
    const t = orderTotalsOf(live as never, {
      ...{ taxRate, isTaxExempt: false, discount: Number(order.discountAmount) },
      ...{ shipping: Number(order.shippingFee), discountBase: "LEGACY_POST_TAX" },
    });
    Object.assign(order, { subtotal: t.subtotal, tax: t.regularTax, total: t.total });
  }

  /** One step. Returns "refused" with its code when the app refuses it: then nothing has changed. */
  async step(s: Step): Promise<string> {
    const { db } = this;
    const before = clone({
      ...{ order: this.order, items: db.orderItems, invoices: db.invoices },
      ...{ rows: db.invoiceItems, visits: this.visits, audit: this.audit },
      ...{ revisions: this.revisions, out: this.out },
    });
    try {
      if ("visit" in s) await this.visit(s.visit, s.unbilled);
      else if ("save" in s) await this.save(s);
      else if ("reopen" in s) await this.reopen();
      else if ("send" in s) db.invoices[0].status = "SENT";
      else if ("undo" in s) await this.undo();
      else if ("page" in s) await this.page(s.page);
      else await this.invoices.reconcileOrderDraftInvoice("o1", { basis: "order", tx: this.tx });
      return "ok";
    } catch (e: any) {
      const code = e?.getResponse?.()?.code ?? e?.getResponse?.()?.message;
      if (!code) throw e;
      db.orders.set("o1", before.order);
      db.orderItems = before.items;
      db.invoices = before.invoices;
      db.invoiceItems = before.rows;
      const { visits, audit, revisions, out } = before;
      Object.assign(this, { visits, audit, revisions, out });
      return `refused ${code}`;
    }
  }

  private async visit(counts: Record<string, number>, unbilled?: true) {
    const { db, tx } = this;
    if (/DELIVERED|REFUSED/.test(this.order.status)) await this.reopen();
    const stopId = `s${++this.stops}`;
    Object.assign(this.order, { routeRunId: "run", routeRunStopId: stopId });
    const orders = [{ ...this.order }] as any;
    const deliveries = Object.entries(counts).map(([orderItemId, n]) => ({
      orderItemId,
      quantityDelivered: roundMoney(n * (this.of(orderItemId)?.pack ?? 1)),
    }));
    // the app sends each line with something left
    const sent = deliveries.filter(
      (d) => d.quantityDelivered > 0 || db.line(d.orderItemId)?.status !== "CANCELLED",
    );
    await lockStopOrdersAndFit(tx, stopId, orders, sent);
    for (const { orderItemId, quantityDelivered } of sent)
      this.visits.push({
        ...{ id: `v${this.visits.length}${stopId}`, orderId: "o1", orderItemId, note: null },
        ...{ type: quantityDelivered ? "DELIVERED" : "REFUSED", quantityDelivered, qty: null },
        ...{ routeRunStopId: stopId, driverId: "d1" },
      });
    const ids = sent.map((d) => d.orderItemId);
    for (const u of await deliveredQtyRecompute(tx, "o1", ids))
      db.line(u.id).deliveredQty = u.deliveredQty;
    await applyStopOutcomes(tx, orders, new Date(0));
    if (!unbilled)
      await reconcileDeliveredStopOrders(this.invoices, tx, orders, new Set(["o1"]), "u1");
  }

  private async save({ save, charge, add }: Extract<Step, { save: unknown }>) {
    const { db, tx, p } = this;
    const inv = db.invoices.find((invoice) => invoice.status !== "VOID")!;
    const mine = (i: Row) => i.invoiceId === inv.id;
    const taxRate = this.seed.taxRate ?? 0;
    for (const [id, typed] of Object.entries(save)) {
      const row = db.invoiceItems.find((i) => mine(i) && i.orderItemId === id);
      if (!typed) db.invoiceItems = db.invoiceItems.filter((i) => i !== row);
      else if (row) {
        const count = typed.qty ?? Number(row.qty) / (this.of(id)?.pack ?? 1);
        Object.assign(row, this.figures(id, count, typed.price ?? Number(row.unitPrice), row));
      }
    }
    for (const [n, a] of (add ?? []).entries())
      db.invoiceItems.push({
        ...{ id: `t${db.invoiceItems.length}${n}`, invoiceId: inv.id, orderItemId: null },
        ...{ productId: `p${a.of}`, description: a.of, priceType: "STANDARD", taxRate },
        ...this.figures(a.of, a.qty, a.price),
      });
    if (charge)
      db.invoiceItems.push({
        ...{ id: `f${db.invoiceItems.length}`, invoiceId: inv.id, orderItemId: null, taxRate: 0 },
        ...{ productId: null, description: "Fuel", qty: 1, unitPrice: charge, subtotal: charge },
        ...{ categoryTaxAmount: 0, promoFreeUnits: null },
      });
    this.sum(inv);
    const rows = db.invoiceItems.filter(mine).map((data) => ({ data }));
    await checkedBackSync({ prisma: p, featureConfig: this.switches }, tx, inv, rows);
  }

  private switches = { getEffectiveMode: async () => (this.seed.led ? "on" : "off") };

  private async reopen() {
    const order = clone(this.order) as any;
    const creditGate = async (_point: string, o: Row) => void this.judged.push(o.projectedTotal);
    await updateStatusWithShipMarker(
      { prisma: this.p, creditGate } as never,
      order,
      { status: "CONFIRMED" as never },
      { sub: "u1", role: "OPERATOR" } as never,
      buildStatusUpdateData(order, "CONFIRMED" as never, {
        isDeliveredDemotion: order.status === "DELIVERED",
      }),
    );
  }

  private async undo() {
    const { p } = this;
    const id = `s${this.stops}`;
    const run = { id: "run", status: "IN_PROGRESS", driverId: "d1", settlementNote: null };
    p.routeRun.findUnique.mockImplementation(async () => ({
      ...run,
      stops: [
        {
          ...{ id, status: "COMPLETED", podHistory: [], podPhotoUrls: [] },
          orders: [{ ...clone(this.order), lineItems: clone(this.db.orderItems) }],
        },
      ],
    }));
    p.transaction.findMany.mockResolvedValue([]);
    const gateway = new Proxy({}, { get: () => jest.fn() });
    const routes = new RoutesService(
      ...([
        p,
        gateway,
        {},
        {},
        this.invoices,
        {},
        {},
        this.switches,
      ] as unknown as ConstructorParameters<typeof RoutesService>),
    );
    await routes.reopenStop("run", id, { sub: "u1", role: "OPERATOR" } as never);
  }

  private async page(counts: Record<string, number>) {
    const { db } = this;
    const linesBefore = clone(db.orderItems);
    for (const [id, n] of Object.entries(counts)) {
      const l = db.line(id);
      const was = Number(l.qty);
      const money = this.figures(id, n, Number(l.unitPrice), l);
      Object.assign(l, money, { status: n ? "PENDING" : "CANCELLED" });
      this.out[id] = roundMoney(this.out[id] + Number(l.qty) - was);
    }
    this.retotal(this.seed.taxRate ?? 0);
    const routing = {
      postDeliveryEdit: resyncsInPlace(
        this.order.status,
        { withCarrier: false, billsShip: false } as never,
        holdsLiveDeliveredLine(linesBefore as never),
      ),
      skipInPlaceResync: shouldSkipInPlaceResync(linesBefore as never),
      ...{ fullyBilledBefore: false, linesBefore, unbilled: 0 },
    };
    const report = { db: this.p.forTenant(), logger: { error: jest.fn() } };
    await syncInvoicesAfterEdit(this.invoices, "o1", routing as never, "u1", true, report as never);
  }

  /** The order's lines and money, its invoices, and the pieces out of stock. */
  read() {
    const { db, order } = this;
    const lines = db.orderItems
      .filter((l) => l.status !== "CANCELLED")
      .map((l) => `${l.id} ${+l.qty}@${+l.unitPrice}=${+l.subtotal}/${+l.invoicedQty}`);
    const live = db.invoices.filter((inv) => inv.status !== "VOID");
    const bills = live.map((i) => {
      const rows = db.invoiceItems.filter((r) => r.invoiceId === i.id);
      const text = rows.map((r) => `${r.description}:${+r.qty}=${+r.subtotal}`).sort();
      return `[${text.join(" ")}] ${+i.total}`;
    });
    return {
      status: order.status as string,
      lines: lines.join(" "),
      subtotal: +order.subtotal,
      tax: +order.tax,
      order: +order.total,
      bills: bills.join(", "),
      billed: roundMoney(live.reduce((n, i) => n + Number(i.total), 0)),
      out: { ...this.out },
    };
  }
}
