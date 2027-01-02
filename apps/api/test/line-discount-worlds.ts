import { randomUUID } from "crypto";
import { computeLineSubtotal, heldLineDiscount, roundMoney } from "@routeflow/pricing";
import { latestEditRevisionNumber } from "../src/orders/order-revisions";
import { UpdateFromOrderService } from "../src/invoices/update-from-order";
import { InvoiceSaleEditor } from "../src/invoices/correction/invoice-line-to-order-edit";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "../src/invoices/correction/testing/invoice-led-db-harness";

/** W-3647: a sale whose lines hold discounts, saved from every door on real Postgres. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../scripts/lib/test-tenants.cjs");
const RUN = randomUUID().slice(0, 8);
let seq = 0;

/** A line: quantity, price, its discount; `line`/`product` are more columns of the rows. */
export interface Line {
  qty: number;
  price: number;
  less: number;
  line?: Record<string, unknown>;
  product?: Record<string, unknown>;
}
export type Who = "TENANT_ADMIN" | "DRIVER" | "CUSTOMER";
/** Delivered and sent (made by the real sale), an undelivered order with its draft, or one not billed yet. */
export type State = "SENT" | "UNDELIVERED" | "NO_BILL";
export interface Opt {
  lines?: Line[];
  /** The order's own discount. */
  off?: number;
  taxRate?: string;
  walkIn?: boolean;
  /** Money on the invoice: [amount, status]. */
  paid?: [number, string?];
  /** NO_BILL: nothing records what the lines' amounts lack. */
  unrecorded?: boolean;
  /** Both invoice switches off, as a new business has them. */
  switchesOff?: boolean;
}
export const A: Line = { qty: 10, price: 20, less: 10 };
export const B: Line = { qty: 5, price: 10, less: 5 };
export const ONE = { lines: [A] };

export async function lineDiscountWorlds() {
  let taxRate: string | null = null;
  const created: string[] = [];
  const h: any = await buildInvoiceLedHarness();
  const config = {
    get: async (key: string) => (key === "settings.taxRate" ? taxRate : null),
    getAll: async () => ({}),
    set: async () => undefined,
  };
  h.orders.systemConfig = config;
  h.invoicesService.systemConfig = config;
  // the invoice page before delivery: open for every business here
  const inner = h.orders.featureConfig;
  const off = new Set<string>();
  const featureConfig = {
    getEffectiveMode: async (t: string, key: string) =>
      key === "invoice_edit_before_delivery" && !off.has(t) ? "on" : inner.getEffectiveMode(t, key),
  };
  h.orders.featureConfig = featureConfig;
  h.invoicesService.featureConfig = featureConfig;
  new InvoiceSaleEditor(h.prisma, h.invoicesService, h.orders, featureConfig as any).onModuleInit();
  h.orders.fromOrder = new UpdateFromOrderService(h.prisma, h.invoicesService);
  const close = async () => {
    await deleteTestTenants(h.prisma, created);
    await h.prisma.$disconnect();
  };

  /** The business changes its tax after the sale was made. */
  const taxNow = async (tenantId: string, rate: string) => {
    taxRate = rate;
    const where = { tenantId, key: "settings.taxRate" };
    await h.prisma.systemConfig.updateMany({ where, data: { value: rate } });
  };

  async function world(state: State, o: Opt = {}) {
    const p = h.prisma;
    const spec = o.lines ?? [A, B];
    taxRate = o.taxRate ?? null;
    const slug = assertTestTenant(`qa-w3647-${RUN}-${++seq}`, "line-discount-worlds.ts");
    const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
    created.push(tenantId);
    h.switchOn.add(tenantId);
    if (o.taxRate)
      await p.systemConfig.create({
        data: { tenantId, key: "settings.taxRate", value: o.taxRate },
      });
    await p.systemConfig.create({
      data: { tenantId, key: "invoices.correctIssued", value: "true" },
    });
    await p.tenantFeatureConfig.create({
      data: {
        tenantId,
        featureKey: "invoice_edit_before_delivery",
        mode: "on",
        reason: "test",
      },
    });
    const users: any = {};
    for (const role of ["TENANT_ADMIN", "DRIVER", "CUSTOMER"]) {
      const name = `${role.toLowerCase()}-${slug}`;
      const data = { email: `${name}@example.invalid`, username: name, role, tenantId };
      users[role] = {
        sub: (await p.user.create({ data })).id,
        username: name,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      };
    }
    const admin = users.TENANT_ADMIN;
    const customer = await p.customer.create({
      data: {
        userId: users.CUSTOMER.sub,
        businessName: "Acme",
        contactName: "T",
        tenantId,
        isWalkIn: !!o.walkIn,
      },
    });
    const run = (fn: () => Promise<any>) => h.tenantCtx.run(tenantId, fn);
    const products: any[] = [];
    for (const [i, l] of spec.entries())
      products.push(
        await p.product.create({
          data: {
            name: "ABC"[i],
            unit: "ea",
            pricePerUnit: l.price,
            currentStock: 500,
            tenantId,
            ...l.product,
          },
        }),
      );
    const nameOf = (r: any) => products.find((x) => x.id === r.productId)?.name ?? "new";

    const inv = () =>
      p.invoice.findFirstOrThrow({
        where: { tenantId, status: { not: "VOID" } },
        orderBy: { createdAt: "asc" },
        include: { items: true, payments: true },
      });
    const order = () =>
      p.order.findFirstOrThrow({
        where: { tenantId },
        include: { lineItems: { where: { status: { not: "CANCELLED" } } } },
      });
    /** What the invoice page sends: the stored lines, `change` on the named one. */
    const body = async (change: Record<string, any> = {}, header = {}) => {
      const s = await inv();
      return {
        expectedUpdatedAt: s.updatedAt.toISOString(),
        ...(s.status === "DRAFT"
          ? { expectedOrderRevisionNumber: await latestEditRevisionNumber(p, s.orderId) }
          : {}),
        items: s.items.map((r: any) => ({
          id: r.id,
          productId: r.productId,
          description: r.description,
          qty: r.unitLabel ? r.boxes : Number(r.qty),
          ...(r.unitLabel ? { unitLabel: r.unitLabel } : {}),
          ...(r.boxes != null && !r.unitLabel ? { boxes: r.boxes, pieces: r.pieces ?? 0 } : {}),
          ...(r.promoFreeUnits ? { promoFreeUnits: r.promoFreeUnits } : {}),
          unitPrice: Number(r.unitPrice),
          discount: Number(r.lineDiscount ?? r.discount), // the box, in full
          taxRate: Number(r.taxRate),
          notes: r.notes,
          ...change[nameOf(r)],
        })),
        ...header,
      };
    };
    const save = async (change?: any, header?: any) => {
      const dto = await body(change, header);
      const { id } = await inv();
      return run(() => h.invoicesService.update(id, dto, admin));
    };
    const preview = async (change?: any, header?: any) => {
      const dto = await body(change, header);
      const { id } = await inv();
      const r: any = await run(() => h.invoicesService.previewEdit(id, dto, admin));
      return { after: r.totalAfter, refuse: r.wouldRefuse };
    };
    /** An edit on the order page, which always sends the quantity beside a price. */
    const edit = async (change: Record<string, any>, who: Who = "TENANT_ADMIN", more = {}) => {
      const o = await order();
      const items = o.lineItems.flatMap((l: any) =>
        change[nameOf(l)] ? [{ id: l.id, qty: Number(l.qty), ...change[nameOf(l)] }] : [],
      );
      return run(() =>
        h.orders.updateOrderItems(o.id, { items, ackSentRevert: true, ...more }, users[who]),
      );
    };
    /** A full list, as the customer's page and the staff builder send it. */
    const list = async (qty: Record<string, number>, who: Who, prices = {} as any) => {
      const o = await order();
      const buyer = who === "CUSTOMER"; // the customer's page names its lines
      const items = o.lineItems.map((l: any) => ({
        ...(buyer ? { orderItemId: l.id } : {}),
        productId: l.productId,
        qty: qty[nameOf(l)] ?? Number(l.qty),
        ...(buyer ? {} : { unitPrice: prices[nameOf(l)] ?? Number(l.unitPrice) }),
      }));
      const dto = {
        items,
        ...(buyer ? { namesLines: true } : { replaceAll: true, ackSentRevert: true }),
      };
      const opts = buyer ? { buyerLineIds: true } : undefined;
      return run(() => h.orders.updateOrderItems(o.id, dto, users[who], opts));
    };
    const line = (r: any) =>
      `${nameOf(r)} ${Number(r.qty)}x${Number(r.unitPrice)}` +
      `${r.discount != null ? ` less ${Number(r.discount)}` : ""} = ${Number(r.subtotal)}`;
    /** Every live invoice, oldest first: its total and its line of A. */
    const bills = async () =>
      (
        await p.invoice.findMany({
          where: { tenantId, status: { not: "VOID" } },
          orderBy: { createdAt: "asc" },
          include: { items: true },
        })
      ).map((i: any) =>
        i.items
          .filter((r: any) => nameOf(r) === "A")
          .map(line)
          .join(),
      );
    /** Bills this many of A on a draft of its own. */
    const part = async (qty: number) => {
      const o = await order();
      const { id } = o.lineItems.find((l: any) => nameOf(l) === "A");
      return run(() =>
        h.invoicesService.createPartialFromOrder(o.id, { items: [{ orderItemId: id, qty }] }),
      );
    };
    const show = async () => {
      const [i, o] = [await inv(), await order()];
      const credits = await p.advancePayment.findMany({ where: { tenantId } });
      // on every order: a line's amount is its own figures less its discount, never below 0, or the order's discount took it
      for (const l of o.lineItems as any[]) {
        const n = (v: unknown) => (v == null ? null : Number(v));
        const [qty, unitPrice, freeUnits] = [l.qty, l.unitPrice, l.promoFreeUnits].map(Number);
        const pack = { boxes: n(l.boxes), pieces: n(l.pieces), unitsPerBox: n(l.unitsPerBox) };
        const own = computeLineSubtotal({ qty, unitPrice, freeUnits, ...pack });
        const less = roundMoney(Math.max(0, own - Number(l.lineDiscount ?? own - l.subtotal)));
        const goods = roundMoney(o.lineItems.reduce((s: number, x: any) => s + +x.subtotal, 0));
        if (goods > Number(o.discountAmount) || !Number(o.discountAmount))
          expect(Number(l.subtotal)).toBe(less);
      }
      return {
        total: Number(i.total),
        invoice: i.items.map(line).sort(),
        order: o.lineItems.map(line).sort(),
        orderTotal: Number(o.total),
        paid: roundMoney(i.payments.reduce((n: number, x: any) => n + Number(x.amount), 0)),
        credit: roundMoney(credits.reduce((n: number, x: any) => n + Number(x.amount), 0)),
      };
    };
    /** "Adjust prices" on the invoice of A (or `line`) at `index`; `bulk` runs it over the customer's invoices. */
    const adjust = async (newUnitPrice: number, { index = 0, bulk = false, line = "A" } = {}) => {
      const all = await p.invoice.findMany({
        where: { tenantId, status: { not: "VOID" } },
        orderBy: { createdAt: "asc" },
        include: { items: true },
      });
      const { id, items } = all[index];
      const row = items.find((r: any) => nameOf(r) === line);
      const scope = bulk ? "ALL_CUSTOMER_SINCE" : "SINGLE";
      const dto = { scope, items: [{ itemId: row.id, newUnitPrice }] };
      const since = bulk ? { sinceDate: "2020-01-01" } : {};
      return run(() => h.invoicesService.applyPriceAdjustment(id, { ...dto, ...since }, admin));
    };
    const voidAt = async (index: number) => {
      const all = await p.invoice.findMany({
        where: { tenantId, status: { not: "VOID" } },
        orderBy: { createdAt: "asc" },
      });
      return run(() => h.invoicesService.voidInvoice(all[index].id, admin));
    };
    /** Edit payment, as the page sends it. */
    const editPay = async (amount: number, more = {}, index = 0) => {
      const i = await inv();
      const rows = [...i.payments].sort((a: any, b: any) => +a.createdAt - +b.createdAt);
      const dto = { amount, method: "ZELLE", status: rows[index].status, ...more };
      return run(() => h.invoicesService.updatePayment(i.id, rows[index].id, dto, { user: admin }));
    };
    const pay = async (amount: number, status = "PAID", more = {}) => {
      const { id } = await inv();
      const data = { tenantId, invoiceId: id, amount, method: "ZELLE", status, ...more };
      return p.invoicePayment.create({ data });
    };
    const onRun = async () => {
      const own = { tenantId };
      const route = await p.route.create({ data: { ...own, name: slug } });
      const stop = { routeId: route.id, stopNumber: 1, customerId: customer.id };
      const { id: routeStopId } = await p.routeStop.create({ data: { ...own, ...stop } });
      const { id: driverId } = await p.driver.create({
        data: { ...own, userId: users.DRIVER.sub },
      });
      const { id: routeRunId } = await p.routeRun.create({
        data: {
          ...own,
          routeId: route.id,
          scheduledDate: new Date(),
          status: "IN_PROGRESS",
          driverId,
        },
      });
      const { id: routeRunStopId } = await p.routeRunStop.create({
        data: { ...own, routeRunId, routeStopId, stopNumber: 1 },
      });
      const { id } = await order();
      await p.order.update({ where: { id }, data: { routeRunId, routeRunStopId } });
    };

    const amount = (l: Line) => {
      const units = Number(l.line?.boxes ?? l.qty) - Number(l.line?.promoFreeUnits ?? 0);
      return roundMoney(units * l.price - l.less);
    };
    if (state === "SENT") {
      await run(() =>
        h.orders.createSale(
          {
            customerId: customer.id,
            deliveredNow: true,
            items: spec.map((l, i) => ({
              productId: products[i].id,
              qty: l.qty,
              ...(l.line?.boxes ? { boxes: l.line.boxes, pieces: l.line.pieces ?? 0 } : {}),
            })),
            ...(o.off ? { discountAmount: o.off } : {}),
          },
          admin,
        ),
      );
      // the discounts are typed through the real save, on the invoice while it is a draft
      const { id } = await inv();
      await p.invoice.update({ where: { id }, data: { status: "DRAFT" } });
      const typed = Object.fromEntries(spec.map((l, i) => ["ABC"[i], { discount: l.less }]));
      await save(typed, { expectedOrderRevisionNumber: undefined });
      await p.invoice.update({ where: { id }, data: { status: "SENT" } });
    } else {
      const subtotal = roundMoney(spec.reduce((n, l) => n + amount(l), 0));
      const off = o.off ?? 0;
      const tax = roundMoney(((subtotal - off) * Number(o.taxRate ?? 0)) / 100);
      const total = roundMoney(subtotal - off + tax);
      const made = await p.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          status: state === "NO_BILL" ? "CONFIRMED" : "PENDING",
          fulfillPath: "PICKUP",
          subtotal,
          discountAmount: off,
          tax,
          total,
        },
      });
      const rows: any[] = [];
      for (const [position, l] of spec.entries()) {
        const money = { qty: l.qty, unitPrice: l.price, subtotal: amount(l), ...l.line };
        const at = { tenantId, position, productId: products[position].id };
        const { id } = await p.orderItem.create({
          data: {
            ...at,
            orderId: made.id,
            invoicedQty: state === "NO_BILL" ? 0 : l.qty,
            status: "PENDING",
            ...money,
          },
        });
        rows.push({
          ...at,
          orderItemId: id,
          description: products[position].name,
          discount: l.less,
          taxRate: Number(o.taxRate ?? 0) / 100,
          ...money,
        });
      }
      await h.bookSale(
        tenantId,
        made.id,
        spec.map((l, i) => ({ productId: products[i].id, qty: l.qty })),
      );
      if (state !== "NO_BILL")
        await p.invoice.create({
          data: {
            tenantId,
            customerId: customer.id,
            orderId: made.id,
            invoiceNumber: `INV-W3647-${RUN}-${seq}`,
            status: "DRAFT",
            subtotal,
            discount: off,
            taxAmount: tax,
            total,
            items: { create: rows },
          },
        });
    }
    /** Each line on an invoice of its own, by its category, all of the same sale; their ids. */
    const split = async (rate = 0) => {
      const {
        items,
        payments: _p,
        id: _id,
        createdAt: _c,
        updatedAt: _u,
        ...head
      } = (await inv()) as any;
      (void _p, _c, _u);
      const group = { invoiceGroupId: randomUUID() };
      const ids: string[] = [_id];
      for (const row of [...items].sort((x: any, y: any) => nameOf(x).localeCompare(nameOf(y)))) {
        const [subtotal, taxAmount] = [
          Number(row.subtotal),
          roundMoney(Number(row.subtotal) * rate),
        ];
        const figures = { ...group, subtotal, taxAmount, total: roundMoney(subtotal + taxAmount) };
        const name = nameOf(row);
        if (name === "A") {
          await p.invoice.update({ where: { id: _id }, data: figures });
          continue;
        }
        const data = { ...head, ...figures, invoiceNumber: `${head.invoiceNumber}-${name}` };
        const { id } = await p.invoice.create({ data });
        const own = { tenantId, name, invoiceTreatment: "SEPARATE_INVOICE" };
        const { id: trackedCategoryId } = await p.trackedCategory.create({ data: own as any });
        const tracked = { data: { trackedCategoryId } };
        await p.product.update({ where: { id: row.productId }, ...tracked });
        await p.orderItem.update({ where: { id: row.orderItemId }, ...tracked });
        await p.invoiceItem.update({
          where: { id: row.id },
          data: { invoiceId: id, trackedCategoryId },
        });
        ids.push(id);
      }
      return ids;
    };
    /** What a save leaves on the order: each line's discount. */
    const record = async (orderId: string) => {
      for (const l of await p.orderItem.findMany({ where: { orderId } })) {
        const lineDiscount = heldLineDiscount(l);
        await p.orderItem.update({ where: { id: l.id }, data: { lineDiscount } });
      }
    };
    if (state === "NO_BILL" && !o.unrecorded) await record((await order()).id);
    if (o.paid) await pay(...o.paid);
    if (o.switchesOff) {
      off.add(tenantId);
      h.switchOn.delete(tenantId);
      await p.tenantFeatureConfig.deleteMany({ where: { tenantId } });
    }
    return {
      p,
      products,
      tenantId,
      customer,
      users,
      inv,
      order,
      save,
      preview,
      edit,
      list,
      show,
      bills,
      part,
      nameOf,
      record,
      pay,
      adjust,
      voidAt,
      split,
      editPay,
      onRun,
      run,
      body,
    };
  }
  return { h, world, close, taxNow };
}
export type World = Awaited<ReturnType<Awaited<ReturnType<typeof lineDiscountWorlds>>["world"]>>;
