jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { roundMoney } from "@routeflow/pricing";
import { describeDb } from "../common/testing/db-spec";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "./correction/testing/invoice-led-db-harness";
import { UpdateFromOrderService } from "./update-from-order";
import { PickupCompleteService } from "../orders/counter-sale/pickup-complete.service";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

/**
 * W-3086: an order's discount over its invoices, on real Postgres. The order: A 10 x 5.00, B 5 x 4.00, C 2 x 3.00 = 76.00,
 * discount 15.20, tax 8.25% of 60.80 = 5.02, total 65.82. A bill reads "total (discount)".
 */
const RUN = randomUUID().slice(0, 8);
const STALE = "INVOICE_TAX_STATE_STALE";
type Qty = [line: number, qty: number];
const A: Qty = [0, 10];
const B: Qty = [1, 5];
const C: Qty = [2, 2];
interface Opt {
  lines?: [number, number][];
  disc?: number;
  fee?: number;
  /** Tax before the discount (an order of before the cutover). */
  legacy?: boolean;
  exempt?: boolean;
  /** B has a category that bills on its own invoice. */
  cat?: boolean;
  /** B's levy: per piece, or a share already in its price. */
  levy?: "piece" | "in price";
  pickup?: boolean;
  delivered?: boolean;
  /** The business is invoice-first: an order edit restates the invoices inside its own save. */
  led?: boolean;
}

describeDb("W-3086: an order's discount is shared over its invoices", () => {
  let h: any;
  let seq = 0;
  const created: string[] = [];
  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const config = {
      get: async (key: string) => (key === "settings.taxRate" ? "8.25" : null),
      getAll: async () => ({}),
      set: async () => undefined,
    };
    h.orders.systemConfig = config;
    h.invoicesService.systemConfig = config;
    h.orders.fromOrder = new UpdateFromOrderService(h.prisma, h.invoicesService);
  }, 120_000);
  afterAll(async () => {
    if (h) await deleteTestTenants(h.prisma, created);
    await h?.prisma?.$disconnect();
  }, 600_000);

  async function world(o: Opt = {}) {
    seq += 1;
    const p = h.prisma;
    const slug = assertTestTenant(`qa-w3086-${RUN}-${seq}`, "order-discount-share.db.spec.ts");
    const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
    created.push(tenantId);
    if (o.led) h.switchOn.add(tenantId);
    await p.systemConfig.create({ data: { tenantId, key: "settings.taxRate", value: "8.25" } });
    const userOf = async (role: string) => {
      const name = `${role.toLowerCase()}-${slug}`;
      const data = { email: `${name}@example.invalid`, username: name, role, tenantId };
      return (await p.user.create({ data })).id;
    };
    const buyer = await userOf("CUSTOMER");
    const customer = await p.customer.create({
      data: {
        userId: buyer,
        businessName: "Acme Retail",
        contactName: "T",
        tenantId,
        isTaxExempt: !!o.exempt,
      },
    });
    const admin = await userOf("TENANT_ADMIN");
    const spec = o.lines ?? [
      [10, 5],
      [5, 4],
      [2, 3],
    ];
    const cat = o.cat
      ? (await p.trackedCategory.create({ data: { tenantId, name: `own ${slug}` } })).id
      : null;
    const goods = roundMoney(spec.reduce((s, [q, u]) => s + q * u, 0));
    const disc = o.disc ?? 15.2;
    const tax = o.exempt ? 0 : roundMoney((o.legacy ? goods : goods - disc) * 0.0825);
    const levy = o.levy === "piece" ? 3 : o.levy ? 0.95 : 0;
    const order = await p.order.create({
      data: {
        customerId: customer.id,
        tenantId,
        status: o.delivered ? "DELIVERED" : "CONFIRMED",
        ...(o.pickup ? { fulfillPath: "PICKUP" } : {}),
        subtotal: goods,
        discountAmount: disc,
        tax,
        shippingFee: o.fee ?? 0,
        total: roundMoney(goods - disc + tax + (o.fee ?? 0) + levy),
        ...(o.legacy ? { createdAt: new Date("2026-06-01T00:00:00Z") } : {}),
      },
    });
    const ids: string[] = [];
    for (const [i, [q, u]] of spec.entries()) {
      const own = i === 1 && cat ? { trackedCategoryId: cat } : {};
      const product = await p.product.create({
        data: {
          name: `${"ABC"[i]} ${slug}`,
          unit: "ea",
          pricePerUnit: u,
          currentStock: 500,
          tenantId,
          ...own,
        },
      });
      const line = await p.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          status: o.delivered ? "DELIVERED" : "PENDING",
          ...(o.delivered ? { deliveredQty: q } : {}),
          qty: q,
          invoicedQty: 0,
          unitPrice: u,
          subtotal: roundMoney(q * u),
          ...own,
          ...(i === 1 && levy
            ? {
                categoryTaxAmount: levy,
                categoryTaxType: o.levy === "piece" ? "EXCISE_PER_UNIT" : "PERCENT_OF_SALE",
                categoryTaxRate: o.levy === "piece" ? levy / q : 0.05,
                categoryPriceIncludesTax: o.levy === "in price",
              }
            : {}),
        },
      });
      ids.push(line.id);
    }
    const user: any = {
      sub: admin,
      username: "a",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    const run = <T>(f: () => Promise<T>): Promise<T> => h.tenantCtx.run(tenantId, f);
    const all = () =>
      p.invoice.findMany({
        where: { orderId: order.id },
        orderBy: { createdAt: "asc" },
        include: { items: true },
      });
    const at = async (i: number) => (await all())[i];
    const live = async () => (await all()).filter((i: any) => i.status !== "VOID");
    const money = (v: unknown) => roundMoney(Number(v)).toFixed(2);
    const s = {
      ids,
      at,
      live,
      run,
      part: (...items: Qty[]) =>
        run(() =>
          h.invoicesService.createPartialFromOrder(order.id, {
            items: items.map(([i, qty]) => ({ orderItemId: ids[i], qty })),
          }),
        ),
      rest: () => run(() => h.invoicesService.createInvoiceFromOrder(order.id)),
      edit: (...items: any[]) =>
        run(() => h.orders.updateOrderItems(order.id, { items, ackSentRevert: true }, user)),
      /** A new product of this price on the order. */
      add: async (unitPrice: number, qty = 1) => {
        const name = `D ${randomUUID()}`;
        const data = { name, unit: "ea", pricePerUnit: unitPrice, currentStock: 500, tenantId };
        const { id } = await p.product.create({ data });
        return s.edit({ productId: id, qty, unitPrice });
      },
      off: (i: number) => s.edit({ id: ids[i], action: "CANCEL" }),
      /** Shipping on the order page: sent only when it was changed. */
      ship: (shippingFee: number, ...items: any[]) => {
        const dto = { items, shippingFee, replaceAll: false, ackSentRevert: true };
        return run<any>(() => h.orders.updateOrderItems(order.id, dto, user));
      },
      list: (items: any[]) => {
        const dto = { items, replaceAll: true, ackSentRevert: true };
        return run(() => h.orders.updateOrderItems(order.id, dto, user));
      },
      /** The order on a driver's run; their user. */
      onRoute: async () => {
        const own = { tenantId };
        const route = await p.route.create({ data: { ...own, name: slug } });
        const stop = { routeId: route.id, stopNumber: 1, customerId: customer.id };
        const { id: routeStopId } = await p.routeStop.create({ data: { ...own, ...stop } });
        const userId = await userOf("DRIVER");
        const { id: driverId } = await p.driver.create({ data: { ...own, userId } });
        const run = { routeId: route.id, scheduledDate: new Date(), status: "IN_PROGRESS" };
        const { id: routeRunId } = await p.routeRun.create({ data: { ...own, ...run, driverId } });
        const { id: routeRunStopId } = await p.routeRunStop.create({
          data: { ...own, routeRunId, routeStopId, stopNumber: 1 },
        });
        await p.order.update({ where: { id: order.id }, data: { routeRunId, routeRunStopId } });
        return { ...user, sub: userId, role: "DRIVER" };
      },
      /** The same edit by someone else, or a request the driver approves at the door. */
      by: async (who: "driver" | "customer" | "request" | "office list", item: any) => {
        const items = [{ id: ids[0], ...item }];
        if (who === "customer" || who === "office list") {
          const them = who === "customer" ? { ...user, sub: buyer, role: "CUSTOMER" } : user;
          const rows = await p.orderItem.findMany({ where: { orderId: order.id } });
          const list = rows
            .filter((li: any) => li.id !== ids[0] || item.qty)
            .map((li: any) => ({
              productId: li.productId,
              qty: li.id === ids[0] ? item.qty : +li.qty,
            }));
          return run(() =>
            h.orders.updateOrderItems(order.id, { items: list, replaceAll: true }, them),
          );
        }
        const driver = await s.onRoute();
        if (who === "driver")
          return run(() => h.orders.updateOrderItems(order.id, { items }, driver));
        const ask = item.qty
          ? { type: "CHANGE_QTY", payload: { newQty: item.qty } }
          : { type: "REMOVE_ITEM", payload: { orderItemId: ids[0] } };
        const cr = await p.changeRequest.create({
          data: { tenantId, orderId: order.id, orderItemId: ids[0], ...ask },
        });
        return run(() => h.orders.approveChangeRequestAtStop(cr.id, driver));
      },
      drop: async (i: number) => {
        const { id } = await at(i);
        return run(() => h.invoicesService.deleteInvoice(id, user));
      },
      deliver: async (...came: number[]) => {
        for (const [i, qty] of came.entries()) {
          const li = await p.orderItem.findUnique({ where: { id: ids[i] } });
          const data = {
            tenantId,
            orderId: order.id,
            orderItemId: ids[i],
            productId: li.productId,
            type: qty ? "DELIVERED" : "REFUSED",
            quantityDelivered: qty - Number(li.deliveredQty ?? 0),
          };
          await p.deliveryMutation.create({ data });
          await p.orderItem.update({ where: { id: ids[i] }, data: { deliveredQty: qty } });
        }
        const short = spec.some(([qty], i) => (came[i] ?? 0) < qty);
        const none = came.every((qty) => !qty);
        const status = none ? "REFUSED" : short ? "PARTIALLY_DELIVERED" : "DELIVERED";
        await p.order.update({ where: { id: order.id }, data: { status } });
        await run(() =>
          p
            .forTenant()
            .$transaction((tx: any) =>
              h.invoicesService.reconcileDeliveredOrdersInTx(tx, [order.id]),
            ),
        );
      },
      save: async (i: number, dto: any) => {
        const { id } = await at(i);
        return run(() => h.invoicesService.update(id, dto, user));
      },
      lines: async (i: number, change: object = {}, head: object = {}) =>
        s.save(i, {
          ...head,
          items: (await at(i)).items.map((it: any) => ({
            id: it.id,
            orderItemId: it.orderItemId,
            productId: it.productId,
            description: it.description,
            qty: Number(it.qty),
            unitPrice: Number(it.unitPrice),
            taxRate: Number(it.taxRate),
            ...change,
          })),
        }),
      void: async (i: number) => {
        const { id } = await at(i);
        return run(() => h.invoicesService.voidInvoice(id, user, { reason: "test" }));
      },
      unvoid: async (i: number) => {
        const { id } = await at(i);
        return run(() => h.invoicesService.unvoidInvoice(id, user, { reason: "test" }));
      },
      /** The void's own line is not in the history. */
      forget: async (i: number) =>
        p.auditLog.deleteMany({
          where: { tenantId, entityId: (await at(i)).id, action: "invoice.voided" },
        }),
      /** The void's line as it was before this change: its time, not what the other invoices had. */
      oldVoid: async (i: number) => {
        const where = { tenantId, entityId: (await at(i)).id, action: "invoice.voided" };
        const { id, meta } = await p.auditLog.findFirst({ where });
        await p.auditLog.update({ where: { id }, data: { meta: { ...meta, extra: undefined } } });
      },
      /** Written straight onto the row: a figure stored before this fix, or typed on a page that is closed now. */
      stored: async (
        i: number,
        data: { discount: number; taxAmount?: number; status?: string },
      ) => {
        const inv = await at(i);
        const taxAmount = data.taxAmount ?? Number(inv.taxAmount);
        const total = Number(inv.subtotal) - data.discount + taxAmount + Number(inv.shippingFee);
        await p.invoice.update({
          where: { id: inv.id },
          data: { ...data, total: roundMoney(total) },
        });
      },
      /** The order says other goods than its drafts, as an edit before this change could leave it. */
      behind: async (i: number, qty: number, added: number) => {
        const [was, price] = spec[i];
        const data = {
          qty,
          deliveredQty: qty,
          invoicedQty: qty,
          subtotal: roundMoney(qty * price),
        };
        await p.orderItem.update({ where: { id: ids[i] }, data });
        const name = `D ${randomUUID()}`;
        const product = await p.product.create({
          data: { name, unit: "ea", pricePerUnit: added, currentStock: 500, tenantId },
        });
        const line = { tenantId, orderId: order.id, productId: product.id, status: "DELIVERED" };
        const one = { qty: 1, deliveredQty: 1, invoicedQty: 0, unitPrice: added, subtotal: added };
        await p.orderItem.create({ data: { ...line, ...one } });
        const by = { increment: roundMoney(added - (was - qty) * price) };
        await p.order.update({ where: { id: order.id }, data: { subtotal: by, total: by } });
      },
      /** The delivery undone, then done again. */
      /** All of it, or one line of an order that is open again. */
      undeliver: async (i?: number) => {
        const where = { orderId: order.id, ...(i !== undefined && { id: ids[i] }) };
        await p.orderItem.updateMany({ where, data: { deliveredQty: 0, status: "PENDING" } });
        await p.order.update({ where: { id: order.id }, data: { status: "CONFIRMED" } });
      },
      redeliver: async () => {
        const where = { orderId: order.id, status: { not: "CANCELLED" } };
        for (const { id, qty } of await p.orderItem.findMany({ where }))
          await p.orderItem.update({
            where: { id },
            data: { deliveredQty: qty, status: "DELIVERED" },
          });
        await p.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } });
      },
      send: async (i: number) => {
        const { id } = await at(i);
        return run(() => h.invoicesService.send(id, { principal: user }));
      },
      takeBack: async (i: number) => {
        const { id } = await at(i);
        return run(() => h.invoicesService.revertInvoiceToDraft(id, user));
      },
      /** A's row on the draft, or another line's, is behind the order. */
      lineTo: async (i: number, qty: number, line = 0) => {
        const { id } = (await at(i)).items.find((it: any) => it.orderItemId === ids[line]);
        const subtotal = qty * spec[line][1];
        await p.invoiceItem.update({ where: { id }, data: { qty, subtotal } });
      },
      sent: async (i: number) =>
        p.invoice.update({ where: { id: (await at(i)).id }, data: { status: "SENT" } }),
      fromOrder: async (i: number): Promise<{ bill: number; order: number }> => {
        const { id } = await at(i);
        const svc = new UpdateFromOrderService(h.prisma, h.invoicesService);
        const ask = (choices: any) => run<any>(() => svc.preview(id, choices));
        const choices = Object.fromEntries(
          (await ask({})).rows.map((r: any) => [
            r.key,
            r.kind === "UNPAIRED" ? "REMOVE" : "USE_ORDER",
          ]),
        );
        const seen = await ask(choices);
        const body = {
          choices,
          expectedUpdatedAt: seen.updatedAt,
          expectedNewTotal: seen.newInvoiceTotal,
          expectedOrderTotal: seen.orderTotalAfter,
        };
        await run(() => svc.apply(id, body as never, admin));
        return { bill: Number(seen.newInvoiceTotal), order: Number(seen.orderTotalAfter) };
      },
      pickup: () => {
        const methods = { get: async () => ({ methods: ["PICKUP"], counter: "off" }) };
        const gateway = { emitRouteProgress: jest.fn() };
        const svc = new PickupCompleteService(
          h.orders,
          h.invoicesService,
          h.prisma,
          methods as never,
          gateway as never,
        );
        return run(() => svc.complete(order.id, {} as never, user, `k-${order.id}`));
      },
      due: () => run(() => h.invoicesService.pickupDue(order.id)),
      bills: async () => (await live()).map((i: any) => `${money(i.total)} (${money(i.discount)})`),
      sum: async (key = "total") =>
        roundMoney((await live()).reduce((t: number, i: any) => t + Number(i[key]), 0)),
      /** The discount before and after, as the invoice's history has it. */
      history: async (i: number) => {
        const where = { tenantId, entityId: (await at(i)).id, action: "invoice.revised" };
        const rows = await p.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
        return rows.map((r: any) => [r.meta.before.discount, r.meta.after.discount]);
      },
      /** Each line of the revision list as staff read it. */
      revisions: async (i: number) => {
        const { id } = await at(i);
        const rows: any[] = await run(() => h.invoicesService.revisions(id));
        return rows.map((r) => `${r.source} ${r.before.discount} to ${r.after.discount}`);
      },
      /** Its change lines as they were written before this change. */
      oldLines: async (i: number) => {
        const where = { tenantId, entityId: (await at(i)).id, action: "invoice.revised" };
        for (const { id, meta } of await p.auditLog.findMany({ where }))
          await p.auditLog.update({
            where: { id },
            data: { meta: { ...meta, extra: undefined, unsent: undefined } },
          });
      },
      /** "Revised {date}" on the invoice, on the list and on the customer's copy of it; and staff's count. */
      revised: async (i: number) => {
        const { id } = await at(i);
        const one: any = await run(() => h.invoicesService.findOne(id, user));
        const list: any = await run(() => h.invoicesService.findAll({}, user));
        const row = (list.data ?? list.items ?? list).find((r: any) => r.id === id);
        return [one.revisedAt, row.revisedAt, one.revisionCount];
      },
      order: () => p.order.findUnique({ where: { id: order.id } }),
      /** The sale as its creation books it: the goods leave stock. */
      book: async () => {
        const rows = await p.orderItem.findMany({ where: { orderId: order.id } });
        const sold = rows.map((r: any) => ({ productId: r.productId, qty: Number(r.qty) }));
        await h.bookSale(tenantId, order.id, sold);
      },
      /** The first invoice's own page: line A changed, and rows typed below it. */
      typeA: async (change: object, ...more: object[]) => {
        const rows = (await at(0)).items.map((it: any) => ({
          id: it.id,
          orderItemId: it.orderItemId,
          productId: it.productId,
          description: it.description,
          qty: Number(it.qty),
          unitPrice: Number(it.unitPrice),
          taxRate: Number(it.taxRate),
          ...(it.orderItemId === ids[0] ? change : {}),
        }));
        return s.save(0, { items: [...rows, ...more] });
      },
      note: (orderNotes: string) =>
        run(() =>
          h.orders.updateOrderItems(order.id, { items: [], orderNotes, ackSentRevert: true }, user),
        ),
      /** Money on an invoice that is still a draft: a deposit, or cash at the door. */
      paidOn: async (i: number, amount: number, more: object = {}) => {
        const data = {
          tenantId,
          invoiceId: (await at(i)).id,
          amount,
          method: "CASH",
          status: "PAID",
        };
        await p.invoicePayment.create({ data: { ...data, ...more } });
      },
      /** Each bill "total paid", the order, the customer's credit, and the pieces that left stock. */
      money: async () => {
        const moved = await p.stockMovement.aggregate({
          where: { tenantId },
          _sum: { quantity: true },
        });
        const kept = await p.advancePayment.aggregate({
          where: { tenantId },
          _sum: { balance: true },
        });
        const bills: string[] = [];
        for (const { id, status, total } of await live()) {
          const paid = await p.invoicePayment.aggregate({
            where: { invoiceId: id },
            _sum: { amount: true },
          });
          bills.push(`${status} ${money(total)} paid ${money(paid._sum.amount ?? 0)}`);
        }
        return {
          bills,
          order: Number((await s.order()).total),
          credit: Number(kept._sum.balance ?? 0),
          stock: Number(moved._sum.quantity ?? 0),
        };
      },
      /** Staff say how much of this line was really delivered, on an order still open. */
      correct: async (i: number, qty: number, status = "PARTIALLY_DELIVERED") => {
        await p.order.update({ where: { id: order.id }, data: { status } });
        return s.edit({ id: ids[i], qty, correctDelivered: true });
      },
      /** "Update invoice and save": the order's edit with this invoice, as the box showed it. Returns the box. */
      withInvoice: async (i: number, item: object, differs = "USE_ORDER") => {
        const invoiceId = (await at(i)).id;
        const items = [{ id: ids[0], ...item }];
        const ask = (more: object) => {
          const dto = { replaceAll: false, ackSentRevert: true, items };
          const invoiceUpdate = { invoiceId, choices: {}, ...more };
          return run<any>(() =>
            h.orders.updateOrderItems(order.id, { ...dto, invoiceUpdate }, user),
          ).catch((e: any) => e.result ?? Promise.reject(e));
        };
        const { rows } = (await ask({ dryRun: true })).invoicePreview;
        const choices = Object.fromEntries(
          rows
            .filter((r: any) => r.allowed.length)
            .map((r: any) => [r.key, r.allowed.includes("REMOVE") ? "REMOVE" : differs]),
        );
        const box = (await ask({ dryRun: true, choices })).invoicePreview;
        await ask({
          choices,
          expectedUpdatedAt: box.updatedAt,
          expectedNewTotal: box.newInvoiceTotal,
          expectedOrderTotal: box.orderTotalAfter,
        });
        return box;
      },
      pay: async (i: number, amount: number) => {
        const { id } = await at(i);
        const by = { by: { via: "STAFF", userId: admin } };
        return run(() => h.invoicesService.recordPayment(id, { amount, method: "CASH" }, by));
      },
      /** A credit memo that cites no line of this invoice. */
      memo: async (i: number, amount: number) => {
        const { id: invoiceId } = await at(i);
        const creditNoteNumber = `CN-${slug}-${invoiceId}`;
        const data = { tenantId, creditNoteNumber, customerId: customer.id, invoiceId, amount };
        return p.creditNote.create({ data });
      },
    };
    return s;
  }
  type World = Awaited<ReturnType<typeof world>>;
  type Step = (s: World) => Promise<unknown>;
  const codeOf = (f: Promise<unknown>): Promise<string> =>
    f.then(
      () => "saved",
      (e: any) => e?.response?.code ?? String(e?.message),
    );
  /** A sent with no discount: what the old split left behind. */
  const oldA: Step[] = [(s) => s.part(A), (s) => s.stored(0, { discount: 0 }), (s) => s.sent(0)];
  const each = async (s: World, steps: Step[]) => {
    for (const step of steps) await step(s);
  };

  type Row = [name: string, opt: Opt, steps: Step[], bills: string[], order: number | null];
  // The comment on a row is what the code before this change stored.
  const TABLE: Row[] = [
    // 53.30 + 27.72 = 81.02 for an order of 65.82
    [
      "A, then B and C",
      {},
      [(s) => s.part(A), (s) => s.part(B, C)],
      ["43.30 (10.00)", "22.52 (5.20)"],
      65.82,
    ],
    // 31.98 + 21.32 + 27.72 = 81.02
    [
      "6 of A, 4 of A, B and C",
      {},
      [(s) => s.part([0, 6]), (s) => s.part([0, 4]), (s) => s.part(B, C)],
      ["25.98 (6.00)", "17.32 (4.00)", "22.52 (5.20)"],
      65.82,
    ],
    // 53.30 + 22.52 = 75.82
    [
      "A, then the rest",
      {},
      [(s) => s.part(A), (s) => s.rest()],
      ["43.30 (10.00)", "22.52 (5.20)"],
      65.82,
    ],
    // 27.72 + 43.30 = 71.02
    [
      "B and C, then the rest",
      {},
      [(s) => s.part(B, C), (s) => s.rest()],
      ["22.52 (5.20)", "43.30 (10.00)"],
      65.82,
    ],
    // 6.40 + 43.30 + 17.32 = 67.02
    [
      "C, then the rest by category",
      { cat: true },
      [(s) => s.part(C), (s) => s.rest()],
      ["5.20 (1.20)", "43.30 (10.00)", "17.32 (4.00)"],
      65.82,
    ],
    // 27.72 + 43.30 = 71.02
    [
      "void A, bill it again",
      {},
      [(s) => s.part(A), (s) => s.part(B, C), (s) => s.void(0), (s) => s.rest()],
      ["22.52 (5.20)", "43.30 (10.00)"],
      65.82,
    ],
    // 91.02
    [
      "a fee of 10.00",
      { fee: 10 },
      [(s) => s.part(A), (s) => s.part(B, C)],
      ["53.30 (10.00)", "22.52 (5.20)"],
      75.82,
    ],
    // 82.28
    [
      "tax before the discount",
      { legacy: true },
      [(s) => s.part(A), (s) => s.part(B, C)],
      ["44.13 (10.00)", "22.94 (5.20)"],
      67.07,
    ],
    // 76.00
    [
      "a tax-exempt customer",
      { exempt: true },
      [(s) => s.part(A), (s) => s.part(B, C)],
      ["40.00 (10.00)", "20.80 (5.20)"],
      60.8,
    ],
    // 82.28 for 82.27: the cent is the tax
    [
      "no discount",
      { disc: 0 },
      [(s) => s.part(A), (s) => s.part(B, C)],
      ["54.13 (0.00)", "28.14 (0.00)"],
      82.27,
    ],
    // 10.75 for 9.74
    [
      "thirds of 1.00",
      {
        disc: 1,
        lines: [
          [1, 3.33],
          [1, 3.33],
          [1, 3.34],
        ],
      },
      [(s) => s.part([0, 1]), (s) => s.part([1, 1]), (s) => s.part([2, 1])],
      ["3.25 (0.33)", "3.24 (0.33)", "3.25 (0.34)"],
      9.74,
    ],
    // 69.82
    [
      "6 of A come, then the last 4 on the same draft",
      {},
      [(s) => s.deliver(6, 5, 2), (s) => s.deliver(10, 5, 2)],
      ["65.82 (15.20)"],
      65.82,
    ],
    // 44.50 + 17.32 = 61.82
    [
      "a full draft, 6 of A come, sent, then the last 4",
      {},
      [
        (s) => s.rest(),
        (s) => s.deliver(6, 5, 2),
        (s) => s.sent(0),
        (s) => s.deliver(10, 5, 2),
        (s) => s.rest(),
      ],
      ["44.17 (15.20)", "21.65 (0.00)"],
      65.82,
    ],
    // -4.99 + 16.68
    [
      "by category, A taken off",
      { cat: true },
      [(s) => s.rest(), (s) => s.off(0)],
      ["0.00 (6.00)", "11.69 (9.20)"],
      11.69,
    ],
    // 82.28
    [
      "A, updated from the order",
      { delivered: true },
      [(s) => s.part(A), (s) => s.fromOrder(0)],
      ["65.82 (15.20)"],
      65.82,
    ],
    // typing was refused: INVOICE_TAX_STATE_STALE
    [
      "12.00 typed on A, then B and C",
      { delivered: true },
      [(s) => s.part(A), (s) => s.save(0, { discount: 12 }), (s) => s.part(B, C)],
      ["41.14 (12.00)", "24.68 (3.20)"],
      65.82,
    ],
    // F7: 91.84, 68.03, 74.52, 102.67
    [
      "F7: B's price 4.00 to 6.00 between the parts",
      {},
      [
        (s) => s.part(A),
        (s) => s.edit({ id: s.ids[1], qty: 5, unitPrice: 6, overrideReason: "x" }),
        (s) => s.rest(),
      ],
      ["76.64 (15.20)"],
      76.64,
    ],
    [
      "F7: B cut to 2 beside both parts",
      {},
      [(s) => s.part(A), (s) => s.part(B, C), (s) => s.edit({ id: s.ids[1], qty: 2 })],
      ["43.30 (10.00)", "9.53 (5.20)"],
      52.83,
    ],
    [
      "F7: A up to 14 beside both parts",
      {},
      [(s) => s.part(A), (s) => s.part(B, C), (s) => s.edit({ id: s.ids[0], qty: 14 })],
      ["64.95 (10.00)", "22.52 (5.20)"],
      87.47,
    ],
    // the builder of W-2667: 54.61, 56.00, 54.39 for 53.00
    [
      "53.00: void B and C, the rest",
      {
        exempt: true,
        disc: 3,
        lines: [
          [10, 3],
          [5, 4],
          [2, 3],
        ],
      },
      [(s) => s.part(A), (s) => s.part(B, C), (s) => s.void(1), (s) => s.rest()],
      ["28.39 (1.61)", "24.61 (1.39)"],
      53,
    ],
    [
      "53.00: void B and C, by hand again",
      {
        exempt: true,
        disc: 3,
        lines: [
          [10, 3],
          [5, 4],
          [2, 3],
        ],
      },
      [(s) => s.part(A), (s) => s.part(B, C), (s) => s.void(1), (s) => s.part(B, C)],
      ["28.39 (1.61)", "24.61 (1.39)"],
      53,
    ],
    [
      "53.00: void A, the rest",
      {
        exempt: true,
        disc: 3,
        lines: [
          [10, 3],
          [5, 4],
          [2, 3],
        ],
      },
      [(s) => s.part(A), (s) => s.part(B, C), (s) => s.void(0), (s) => s.rest()],
      ["24.61 (1.39)", "28.39 (1.61)"],
      53,
    ],
    // guards: right, or left alone, before this change too
    [
      "6 of A come, sent, then the last 4",
      {},
      [(s) => s.deliver(6, 5, 2), (s) => s.sent(0), (s) => s.deliver(10, 5, 2), (s) => s.rest()],
      ["48.50 (11.20)", "17.32 (4.00)"],
      65.82,
    ],
    [
      "old A, then the rest: nothing is made up",
      {},
      [...oldA, (s) => s.rest()],
      ["53.30 (0.00)", "22.52 (5.20)"],
      null,
    ],
    [
      "old A, then B and C: nothing is made up",
      {},
      [...oldA, (s) => s.part(B, C)],
      ["53.30 (0.00)", "22.52 (5.20)"],
      null,
    ],
    [
      "old A, the rest, 3.00 typed on it",
      { delivered: true },
      [...oldA, (s) => s.rest(), (s) => s.save(1, { discount: 3 })],
      ["53.30 (0.00)", "24.90 (3.00)"],
      null,
    ],
  ];
  it.each(TABLE)(
    "%s",
    async (_name, opt, steps, bills, order) => {
      const s = await world(opt);
      await each(s, steps);
      expect(await s.bills()).toEqual(bills);
      if (order === null) return;
      expect([await s.sum(), Number((await s.order()).total)]).toEqual([order, order]);
    },
    60_000,
  );

  it.each([0, 1])(
    "F6: 0.00 typed on the whole draft stays 0.00 after %i more plain saves of the order",
    async (more) => {
      const s = await world({ delivered: true });
      await each(s, [(w) => w.rest(), (w) => w.save(0, { discount: 0 })]);
      for (let i = 0; i <= more; i++) await s.edit({ id: s.ids[1], qty: 5, notes: `n${i}` });
      expect((await s.bills()).map((b: string) => b.split(" ")[1])).toEqual(["(0.00)"]);
    },
    60_000,
  );

  it.each([
    [{ exempt: true }, ["40.00 (10.00)", "20.80 (5.20)"]],
    [{}, ["43.30 (10.00)", "22.52 (5.20)"]],
  ])(
    "F4: the whole discount typed on B and C while A is void, then A comes back (%j)", // 50.00 + 10.80, or refused
    async (opt, bills) => {
      const s = await world({ delivered: true, ...opt });
      await each(s, [(w) => w.part(A), (w) => w.void(0), (w) => w.part(B, C)]);
      await s.save(1, { discount: 15.2 });
      await s.unvoid(0);
      expect(await s.bills()).toEqual(bills);
    },
    60_000,
  );

  it("F4: void and un-void alone move nothing, and an un-void with no draft left to fit still saves", async () => {
    const s = await world({ exempt: true });
    await each(s, [(w) => w.part(A), (w) => w.part(B, C), (w) => w.void(0), (w) => w.unvoid(0)]);
    expect(await s.bills()).toEqual(["40.00 (10.00)", "20.80 (5.20)"]);
    await s.void(0);
    await s.stored(1, { discount: 15.2, status: "SENT" });
    expect(await codeOf(s.unvoid(0))).toBe("saved");
    expect(await s.bills()).toEqual(["40.00 (10.00)", "10.80 (15.20)"]);
  }, 60_000);

  describe.each([1, 2, 3, 4, 5, 6])("F5: at once, try %i", () => {
    const THIRDS: Opt = {
      disc: 1,
      lines: [
        [1, 3.33],
        [1, 3.33],
        [1, 3.34],
      ],
    };
    it("two parts, three parts: the order's total to the cent", async () => {
      const two = await world({ fee: 7 });
      await Promise.all([two.part(A), two.part(B, C)]);
      expect([await two.sum("discount"), await two.sum()]).toEqual([15.2, 72.82]);
      const three = await world(THIRDS);
      await Promise.all([0, 1, 2].map((i) => three.part([i, 1])));
      expect([await three.sum("discount"), await three.sum()]).toEqual([1, 9.74]);
    }, 60_000);

    it("a part and the whole discount typed on the other", async () => {
      const s = await world({ delivered: true });
      await s.part(A);
      await Promise.all([s.save(0, { discount: 15.2 }), s.part(B, C)]);
      expect(await s.sum("discount")).toBeLessThanOrEqual(20.4);
      expect((await s.at(0)).discount.toString()).toBe("15.2");
    }, 60_000);
  });

  it("F8: the tax check takes the second tax for a stored 0.00 only", async () => {
    const typed = async (discount: number, taxAmount: number, whole = false) => {
      const s = await world({ delivered: true });
      await (whole ? s.rest() : s.part(A));
      await s.stored(0, { discount, taxAmount });
      return codeOf(s.save(0, whole ? { shippingFee: 1 } : { discount: 5 }));
    };
    expect(await typed(0, 3.3)).toBe("saved"); // the shape the old split left: refused before
    expect(await typed(25, 3.3)).toBe(STALE);
    expect(await typed(15.2, 3.3)).toBe(STALE);
    expect(await typed(25, 5.02, true)).toBe(STALE);
  }, 60_000);

  it.each([3, 19, 24])(
    "%d.00 typed on A, A cut to 1, updated from the order: never below 0.00", // 2.00, -14.00, -19.00
    async (typed) => {
      for (const disc of [0, 15.2]) {
        const s = await world({ exempt: true, disc });
        await each(s, [(w) => w.part(A), (w) => w.part(B, C)]);
        await s.stored(0, { discount: typed });
        await s.edit({ id: s.ids[0], qty: 1 });
        await s.fromOrder(0);
        for (const i of await s.live()) {
          expect(Number(i.total)).toBeGreaterThanOrEqual(0);
          expect(Number(i.discount)).toBeLessThanOrEqual(Number(i.subtotal));
        }
        // as on one invoice for the whole order: what no longer fits A comes off B and C
        expect(await s.sum()).toBe(roundMoney(31 - typed - (disc ? 5.2 : 0)));
      }
    },
    60_000,
  );

  const AC: [number, number][] = [
    [10, 5],
    [5, 4],
  ];
  it("15.00 typed on C's draft, C cut to 2, then D added: 43.00, then 49.00 in all", async () => {
    const s = await world({ exempt: true, disc: 0, lines: AC });
    await each(s, [(w) => w.part([0, 10]), (w) => w.part([1, 5])]);
    await s.stored(1, { discount: 15 });
    await s.edit({ id: s.ids[1], qty: 2 });
    expect(await s.bills()).toEqual(["43.00 (7.00)", "0.00 (8.00)"]); // 50.00 and 5.00, nothing followed
    await s.add(6);
    expect(await s.sum()).toBe(49);
    await s.edit({ id: s.ids[1], qty: 2, notes: "again" });
    expect(await s.sum()).toBe(49);
  }, 60_000);

  /**
   * Saved before this change: A on one draft, C with 15.00 typed on the other. Then C cut to 2 and D added on the order,
   * which no draft followed: drafts 50.00 and 5.00, order lines 64.00.
   */
  const leftBehind = async (first: "DRAFT" | "SENT") => {
    const s = await world({ exempt: true, disc: 0, lines: AC, delivered: true });
    await each(s, [(w) => w.part([0, 10]), (w) => w.part([1, 5])]);
    await s.stored(1, { discount: 15 });
    await s.stored(0, { discount: 0, status: first });
    await s.behind(1, 2, 6);
    return s;
  };
  it.each([
    ["DRAFT" as const, ["49.00 (1.00)", "0.00 (14.00)"], 49],
    // no draft has room for the last 1.00, and a sent invoice does not move
    ["SENT" as const, ["50.00 (0.00)", "0.00 (14.00)"], 50],
  ])(
    "the first one %s: the second updated from the order is never below 0.00", // 50.00 and -1.00
    async (first, bills, order) => {
      const s = await leftBehind(first);
      const seen = await s.fromOrder(1);
      const now = async () => [await s.bills(), await s.sum(), Number((await s.order()).total)];
      expect(await now()).toEqual([bills, order, order]);
      expect(seen).toEqual({ bill: 0, order });
      await s.lines(1);
      expect(await now()).toEqual([bills, order, order]);
      for (const i of first === "DRAFT" ? [0, 1] : [1])
        expect(await codeOf(s.send(i))).toBe("saved");
    },
    60_000,
  );
  it("the second voided instead, the rest billed: the order in full", async () => {
    const s = await leftBehind("DRAFT");
    await each(s, [(w) => w.void(1), (w) => w.rest()]);
    expect([await s.bills(), await s.sum()]).toEqual([["50.00 (0.00)", "14.00 (0.00)"], 64]);
  }, 60_000);

  // The same edits on the order as one invoice, with the same discounts typed: the split bills the same.
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])(
    "a split order costs what it costs on one invoice, whatever is cut or added (run %i)",
    async (nr) => {
      let seed = nr * 7919;
      const next = (below: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % below;
      };
      const opt = { exempt: true, disc: next(2) ? 15.2 : 0 };
      const split = await world(opt);
      await each(split, [(w) => w.part(A), (w) => w.part(B), (w) => w.part(C)]);
      if (next(3)) await split.stored(next(2), { discount: 1 + next(20) });
      const one = await world(opt);
      await one.rest();
      await one.stored(0, { discount: await split.sum("discount") });
      const log: string[] = [];
      for (let i = 0; i < 6; i++) {
        const [kind, line, qty, price] = [next(4), next(3), 1 + next(12), 1 + next(9)];
        log.push(kind ? `line ${line} to ${qty}` : `new at ${price}`);
        for (const w of [split, one])
          await (kind ? w.edit({ id: w.ids[line], qty }) : w.add(price));
        expect([log, await split.sum()]).toEqual([log, await one.sum()]);
        for (const bill of await split.live()) expect(Number(bill.total)).toBeGreaterThanOrEqual(0);
      }
    },
    120_000,
  );

  describe("a line edit on the draft's own page that leaves the discount", () => {
    const priced = async (steps: Step[], more: Opt = {}) => {
      const s = await world({ exempt: true, delivered: true, ...more });
      await each(s, [(w) => w.part(A), (w) => w.part(B, C), ...steps]);
      return s;
    };
    it.each([{}, { discount: 24 }])(
      "fits it, and the other draft takes the rest (sent: %j)",
      async (head) => {
        const s = await priced([(w) => w.save(0, { discount: 24 })]);
        expect(await codeOf(s.lines(0, { unitPrice: 1 }, head))).toBe("saved"); // refused before
        expect(await s.bills()).toEqual(["0.00 (10.00)", "6.80 (19.20)"]);
        expect(Number((await s.order()).total)).toBe(6.8);
        expect(await codeOf(s.lines(0))).toBe("saved");
        expect(await s.bills()).toEqual(["0.00 (10.00)", "6.80 (19.20)"]);
        expect(await s.history(0)).toEqual([[24, 10]]);
      },
      60_000,
    );

    it("saves too with no other draft to take the rest, and a sent invoice does not move", async () => {
      const s = await priced([(w) => w.save(0, { discount: 24 }), (w) => w.sent(1)]);
      expect(await codeOf(s.lines(0, { unitPrice: 1 }))).toBe("saved");
      expect(await s.bills()).toEqual(["0.00 (10.00)", "20.80 (5.20)"]);
      expect(await s.history(0)).toEqual([[24, 10]]);
    }, 60_000);

    it("stays refused where the discount is typed above the goods, or the invoice is the order's only one", async () => {
      const s = await priced([]);
      const more = /cannot exceed subtotal/;
      expect(await codeOf(s.lines(0, { unitPrice: 1 }, { discount: 30 }))).toMatch(more);
      const one = await world({ exempt: true, delivered: true });
      await one.rest();
      expect(await codeOf(one.lines(0, { unitPrice: 0.1 }))).toMatch(more);
    }, 60_000);
  });

  it("24.00 typed on A, void and un-void: B and C keep their own 5.20", async () => {
    const s = await world({ exempt: true, delivered: true });
    await each(s, [(w) => w.part(A), (w) => w.part(B, C), (w) => w.save(0, { discount: 24 })]);
    await each(s, [(w) => w.void(0), (w) => w.save(1, { notes: "seen" }), (w) => w.unvoid(0)]);
    expect(await s.bills()).toEqual(["26.00 (24.00)", "20.80 (5.20)"]);
  }, 60_000);

  it("a pickup asks what it then bills, with A off a draft whose discount was more than what is left", async () => {
    const s = await world({ cat: true, pickup: true }); // billed -4.99 and 16.68
    await each(s, [(w) => w.rest(), (w) => w.off(0)]);
    expect(await s.due()).toBe(11.69);
    await s.pickup();
    expect([await s.bills(), await s.sum()]).toEqual([["0.00 (6.00)", "11.69 (9.20)"], 11.69]);
  }, 60_000);

  // The chair's amendment: a part's tax is the order's while its own lines agree, else its own lines'.
  const KINDS: Array<[string, Opt]> = [
    ["taxed", {}],
    ["no discount", { disc: 0 }],
    ["tax before the discount", { legacy: true }],
    ["exempt", { exempt: true }],
    ["a fee", { fee: 7 }],
    ["a levy per piece", { levy: "piece" }],
    ["a levy in the price", { levy: "in price" }],
  ];
  it.each(KINDS)(
    "%s: with nobody typing, the parts' tax and total are the order's to the cent",
    async (_name, opt) => {
      const ways: Array<[Opt, Step[]]> = [
        [{ cat: true }, [(s) => s.rest(), (s) => s.void(1), (s) => s.rest()]],
        [{}, [(s) => s.part(A), (s) => s.part(B), (s) => s.part(C)]],
        [{}, [(s) => s.part([0, 3]), (s) => s.part([0, 3], [1, 2]), (s) => s.rest()]],
      ];
      for (const [more, steps] of ways) {
        const s = await world({ ...opt, ...more });
        const before = await s.order();
        await each(s, steps);
        const levy = opt.levy === "piece" ? 3 : opt.levy ? 0.95 : 0;
        expect(await s.sum("taxAmount")).toBe(roundMoney(Number(before.tax) + levy));
        expect(await s.sum()).toBe(Number(before.total));
      }
    },
    60_000,
  );

  it.each(KINDS.flatMap(([name, opt]) => [0, 1].map((typed) => [name, typed, opt] as const)))(
    "%s: %d.00 typed on one part, the other billed again: its next edits all save", // refused with the order's tax
    async (_name, typed, opt) => {
      const edits: Step[] = [
        (s) => s.save(2, { discount: 3 }),
        (s) => s.lines(2, { unitPrice: 1.5 }),
        (s) => s.lines(2),
        (s) => s.save(2, { shippingFee: 1 }),
      ];
      for (const edit of edits) {
        const s = await world({ ...opt, cat: true, delivered: true });
        await each(s, [(w) => w.rest(), (w) => w.save(0, { discount: typed })]);
        await each(s, [(w) => w.void(1), (w) => w.rest()]);
        expect([await codeOf(edit(s)), await codeOf(s.lines(2))]).toEqual(["saved", "saved"]);
      }
    },
    90_000,
  );

  // A rebuild split the order's tax by goods before the discount: 235.89 for 235.39, 168.76 for 168.50
  it.each<[string, Opt, Step[]]>([
    [
      "two parts, B cut to 8",
      {
        lines: [
          [8, 26.76],
          [9, 26.49],
        ],
        disc: 208.55,
      },
      [(s) => s.part([0, 8]), (s) => s.rest(), (s) => s.edit({ id: s.ids[1], qty: 8 })],
    ],
    [
      "three parts, C cut to 3",
      {
        lines: [
          [10, 9.76],
          [5, 6.58],
          [10, 10.63],
          [10, 11.49],
        ],
        disc: 121.63,
      },
      [
        (s) => s.part([0, 10], [1, 5]),
        (s) => s.part([2, 10]),
        (s) => s.part([3, 10]),
        (s) => s.edit({ id: s.ids[2], qty: 3 }),
      ],
    ],
  ])(
    "%s: any part voided and billed again, the sum stays the order's",
    async (_name, opt, steps) => {
      for (let i = 0; i < steps.length - 1; i++) {
        const s = await world(opt);
        await each(s, [...steps, (w) => w.void(i), (w) => w.rest()]);
        expect(await s.sum()).toBe(Number((await s.order())?.total));
      }
    },
    60_000,
  );

  // A was 43.08 after a plain note (on master 53.30, then 53.08)
  it.each<[string, Opt, Step, string[]]>([
    ["B cut to 1", {}, (s) => s.edit({ id: s.ids[1], qty: 1 }), ["43.30 (10.00)", "5.20 (5.20)"]],
    ["B up to 9", {}, (s) => s.edit({ id: s.ids[1], qty: 9 }), ["43.30 (10.00)", "39.84 (5.20)"]],
    // A bills more than the order's 10.83: the draft's tax stops at 0.00
    ["C off, 60.00 less", { disc: 60 }, (s) => s.off(2), ["11.40 (39.47)", "0.00 (20.00)"]],
  ])(
    "A sent and delivered, %s, the rest billed again: A keeps its tax and plain saves move nothing",
    async (_name, opt, edit, bills) => {
      const s = await world(opt);
      const start: Step[] = [(w) => w.part(A), (w) => w.part(B, C), (w) => w.sent(0)];
      await each(s, [...start, (w) => w.deliver(10), edit, (w) => w.void(1)]);
      await s.rest();
      for (const notes of ["n", "m"]) {
        expect(await codeOf(s.edit({ id: s.ids[1], notes }))).toBe("saved");
        expect(await s.bills()).toEqual(bills);
      }
    },
    60_000,
  );

  // the draft that took the rest of a typed discount kept the tax of before it: its next save was refused
  it.each([1, 0])(
    "8.00 typed on A, A cut to %d on the order: both drafts still save",
    async (qty) => {
      const s = await world({ disc: 0, delivered: true });
      await each(s, [(w) => w.part(A), (w) => w.part(B, C), (w) => w.save(0, { discount: 8 })]);
      await s.undeliver();
      await each(s, [qty ? (w) => w.edit({ id: w.ids[0], qty }) : (w) => w.off(0)]);
      expect(await s.bills()).toEqual(
        qty ? ["0.00 (5.00)", "24.90 (3.00)"] : ["0.00 (0.00)", "19.49 (8.00)"],
      );
      await s.redeliver();
      expect(await codeOf(s.lines(1))).toBe("saved");
      if (qty) expect(await codeOf(s.lines(0))).toBe("saved");
    },
    60_000,
  );

  it("0.00 typed on A, then B and C: the tax goes with the goods the customer pays", async () => {
    const s = await world({ delivered: true });
    await each(s, [(w) => w.part(A), (w) => w.save(0, { discount: 0 }), (w) => w.part(B, C)]);
    expect(await s.bills()).toEqual(["54.13 (0.00)", "22.52 (5.20)"]);
  }, 60_000);

  describe("an un-void gives back only what a draft took after the void", () => {
    const EXEMPT: Opt = { exempt: true, delivered: true };
    const two: Step[] = [(s) => s.part(A), (s) => s.part(B, C)];
    it.each<[string, Step[], string[]]>([
      [
        "8.00 typed before it",
        [(s) => s.save(1, { discount: 8 }), (s) => s.void(0)],
        ["40.00 (10.00)", "18.00 (8.00)"],
      ],
      [
        "24.00 typed before it",
        [(s) => s.save(1, { discount: 24 }), (s) => s.void(0)],
        ["40.00 (10.00)", "2.00 (24.00)"],
      ],
      [
        "8.00 typed before it, both saved again after it",
        [
          (s) => s.save(1, { discount: 8 }),
          (s) => s.void(0),
          (s) => s.save(1, { notes: "seen" }),
          (s) => s.edit({ id: s.ids[1], qty: 5, notes: "n" }),
        ],
        ["40.00 (10.00)", "18.00 (8.00)"],
      ],
      [
        "15.20 typed after it",
        [(s) => s.void(0), (s) => s.save(1, { discount: 15.2 })],
        ["40.00 (10.00)", "20.80 (5.20)"],
      ],
      [
        "8.00 typed before it, 12.00 after it",
        [(s) => s.save(1, { discount: 8 }), (s) => s.void(0), (s) => s.save(1, { discount: 12 })],
        ["40.00 (10.00)", "18.00 (8.00)"],
      ],
      [
        "an older void, 8.00 typed before it",
        [(s) => s.save(1, { discount: 8 }), (s) => s.void(0), (s) => s.oldVoid(0)],
        ["40.00 (10.00)", "18.00 (8.00)"],
      ],
      // a void with no line of its own in the history: as before this change
      [
        "15.20 typed, the void's line missing",
        [(s) => s.void(0), (s) => s.save(1, { discount: 15.2 }), (s) => s.forget(0)],
        ["40.00 (10.00)", "10.80 (15.20)"],
      ],
    ])(
      "%s",
      async (_name, steps, bills) => {
        const s = await world(EXEMPT);
        await each(s, [...two, ...steps, (w) => w.unvoid(0)]);
        expect(await s.bills()).toEqual(bills);
      },
      60_000,
    );
  });

  it("an older void, B and C billed after it with 15.20 typed: they keep their own 5.20", async () => {
    const s = await world({ exempt: true, delivered: true });
    await each(s, [(w) => w.part(A), (w) => w.void(0), (w) => w.oldVoid(0), (w) => w.part(B, C)]);
    await each(s, [(w) => w.save(1, { discount: 15.2 }), (w) => w.unvoid(0)]);
    expect(await s.bills()).toEqual(["40.00 (10.00)", "20.80 (5.20)"]);
  }, 60_000);

  describe("one History line per invoice whose stored discount a save changes", () => {
    const EXEMPT: Opt = { exempt: true };
    it("the order's one draft: 40.00 typed, A cut to 1 and back", async () => {
      const s = await world({ ...EXEMPT, delivered: true });
      await each(s, [(w) => w.rest(), (w) => w.save(0, { discount: 40 }), (w) => w.undeliver()]);
      await s.edit({ id: s.ids[0], qty: 1 });
      expect([await s.bills(), await s.revisions(0)]).toEqual([
        ["0.00 (31.00)"],
        ["order-edit 40 to 31"],
      ]);
      await s.edit({ id: s.ids[0], qty: 1, notes: "n" });
      await s.edit({ id: s.ids[0], qty: 10 });
      expect([await s.bills(), await s.revisions(0)]).toEqual([
        ["36.00 (40.00)"],
        ["order-edit 40 to 31", "order-edit 31 to 40"],
      ]);
    }, 60_000);

    it("two drafts: the one that is cut and the one that takes the rest", async () => {
      const s = await world({ ...EXEMPT, delivered: true });
      await each(s, [(w) => w.part(A), (w) => w.part(B, C), (w) => w.save(0, { discount: 24 })]);
      await s.undeliver();
      for (const notes of ["cut", "again"]) {
        await s.edit({ id: s.ids[0], qty: 1, notes });
        expect(await s.bills()).toEqual(["0.00 (5.00)", "1.80 (24.20)"]);
        expect([await s.revisions(0), await s.revisions(1)]).toEqual([
          ["order-edit 24 to 5"],
          ["order-edit 5.2 to 24.2"],
        ]);
      }
    }, 60_000);

    it("4 of A came with 18.00 typed, the count lowered to 1", async () => {
      const s = await world(EXEMPT);
      await each(s, [(w) => w.rest(), (w) => w.deliver(4), (w) => w.save(0, { discount: 18 })]);
      await each(s, [(w) => w.deliver(1), (w) => w.deliver(1)]);
      expect([await s.bills(), await s.revisions(0)]).toEqual([
        ["0.00 (5.00)"],
        ["order-edit 18 to 5"],
      ]);
    }, 60_000);

    it("the price of A cut on the order with B and C not billed", async () => {
      const s = await world({ ...EXEMPT, delivered: true });
      await each(s, [(w) => w.part(A), (w) => w.save(0, { discount: 24 })]);
      await s.edit({ id: s.ids[0], qty: 10, unitPrice: 1, overrideReason: "x" });
      expect([await s.bills(), await s.revisions(0)]).toEqual([
        ["0.00 (10.00)"],
        ["order-edit 24 to 10"],
      ]);
    }, 60_000);

    it("an edit on the invoice's page: both say so, the save says where the rest went, and no customer reads Revised", async () => {
      const s = await world({ ...EXEMPT, delivered: true });
      await each(s, [(w) => w.part(A), (w) => w.part(B, C), (w) => w.save(0, { discount: 24 })]);
      const saved: any = await s.lines(0, { unitPrice: 1 });
      expect(saved.notice).toBe(
        "This invoice now has a discount of $10.00, and $14.00 is on the order's other invoices.",
      );
      const plain: any = await s.lines(0);
      expect(plain.notice).toBeUndefined();
      expect([await s.revisions(0), await s.revisions(1)]).toEqual([
        ["invoice-edit 24 to 10"],
        ["invoice-edit 5.2 to 19.2"],
      ]);
      await s.sent(1);
      expect([await s.revised(0), await s.revised(1)]).toEqual([
        [null, null, 1],
        [null, null, 1],
      ]);
      // a sent one that is changed does read Revised
      await s.edit({ id: s.ids[1], qty: 6 });
      expect(await s.revised(1)).toEqual([expect.any(Date), expect.any(Date), 2]);
      // a line of before this change still marks it, as it did
      await s.oldLines(0);
      expect(await s.revised(0)).toEqual([expect.any(Date), expect.any(Date), 1]);
    }, 60_000);

    it("an un-void that takes some back", async () => {
      const s = await world({ ...EXEMPT, delivered: true });
      await each(s, [(w) => w.part(A), (w) => w.part(B, C), (w) => w.void(0)]);
      await each(s, [(w) => w.save(1, { discount: 15.2 }), (w) => w.unvoid(0)]);
      expect([await s.revisions(0), await s.revisions(1)]).toEqual([
        [],
        ["invoice-edit 15.2 to 5.2"],
      ]);
    }, 60_000);
  });

  // A is on no invoice when it leaves. 11.69 is B and C less 15.20, with 8.25% tax.
  describe("goods taken off the order before they were billed give their discount to the open drafts", () => {
    const OFF = { action: "CANCEL" };
    const BC: Step = (s) => s.part(B, C);
    const off: Step = (s) => s.off(0);
    const typed =
      (discount: number): Step =>
      (s) =>
        s.save(0, { discount });
    const billed = async (s: World) => {
      const { total } = await s.order();
      return [await s.bills(), roundMoney((await s.sum()) - Number(total))];
    };
    it.each<[string, Opt, Step[], string[], number]>([
      ["A off", {}, [BC, off], ["11.69 (15.20)"], 0],
      ["A cut to 1", {}, [BC, (s) => s.edit({ id: s.ids[0], qty: 1 })], ["17.10 (15.20)"], 0],
      ["3.00 typed, A off", {}, [BC, typed(3), off], ["11.69 (15.20)"], 0],
      ["8.00 typed, A off", {}, [BC, typed(8), off], ["11.69 (15.20)"], 0],
      ["24.00 typed: it stays", { exempt: true }, [BC, typed(24), off], ["2.00 (24.00)"], -8.8],
      [
        "B and C on two drafts, the larger first",
        {},
        [(s) => s.part(B), (s) => s.part(C), off],
        ["6.50 (14.00)", "5.20 (1.20)"],
        0.01,
      ],
      ["all the goods of the draft", { disc: 26, exempt: true }, [BC, off], ["0.00 (26.00)"], 0],
      ["a levy per piece", { levy: "piece" }, [BC, off], ["14.69 (15.20)"], 0],
      ["a fee", { fee: 10 }, [BC, off], ["21.69 (15.20)"], 0],
      ["tax before the discount", { legacy: true }, [BC, off], ["12.95 (15.20)"], 0],
    ])(
      "%s",
      async (_n, o, steps, bills, apart) => {
        const s = await world({ ...o, delivered: true });
        const last = steps.findIndex((step) => step === off);
        const cut = last < 0 ? steps.length - 1 : last;
        await each(s, steps.slice(0, cut));
        await s.undeliver();
        await each(s, steps.slice(cut));
        expect(await billed(s)).toEqual([bills, apart]);
        const lines = await s.revisions(0);
        for (const notes of ["n", "m"]) {
          await s.edit({ id: s.ids[2], qty: 2, notes });
          // the order's own tax over two drafts takes the cent back
          expect(await billed(s)).toEqual([
            apart === 0.01 ? ["6.49 (14.00)", bills[1]] : bills,
            Math.min(apart, 0),
          ]);
        }
        expect(await s.revisions(0)).toEqual(lines);
      },
      60_000,
    );

    it.each<[string, Step]>([
      ["voided", (s) => s.void(0)],
      ["deleted", (s) => s.drop(0)],
    ])(
      "A's draft %s, A off, delivered and sent",
      async (how, gone) => {
        const s = await world({ delivered: true });
        await each(s, [(w) => w.part(A), (w) => w.rest(), gone, (w) => w.undeliver(), off]);
        expect(await billed(s)).toEqual([["11.69 (15.20)"], 0]);
        const i = how === "voided" ? 1 : 0;
        expect(await s.revisions(i)).toEqual(["order-edit 5.2 to 15.2"]);
        await s.redeliver();
        await s.send(i);
        expect(await billed(s)).toEqual([["11.69 (15.20)"], 0]);
      },
      60_000,
    );

    it.each<["driver" | "customer" | "request", object, string]>([
      ["driver", OFF, "11.69 (15.20)"],
      ["driver", { qty: 1 }, "17.10 (15.20)"],
      ["customer", OFF, "11.69 (15.20)"],
      ["customer", { qty: 1 }, "17.10 (15.20)"],
      ["request", {}, "11.69 (15.20)"],
      ["request", { qty: 1 }, "17.10 (10.20)"],
    ])(
      "by the %s: %j",
      async (who, item, bill) => {
        const s = await world({ delivered: true });
        await each(s, [BC, (w) => w.undeliver(), (w) => w.by(who, item)]);
        expect(await billed(s)).toEqual([[bill], 0]);
        expect(await s.revisions(0)).toEqual([
          `order-edit 5.2 to ${bill.includes("10.20") ? 10.2 : 15.2}`,
        ]);
      },
      60_000,
    );

    it.each<["driver" | "request"]>([["driver"], ["request"]])(
      "by the %s, B and C on two drafts",
      async (who) => {
        const s = await world({ delivered: true });
        await each(s, [(w) => w.part(B), (w) => w.part(C), (w) => w.undeliver()]);
        await s.by(who, who === "request" ? {} : OFF);
        expect(await billed(s)).toEqual([["6.50 (14.00)", "5.20 (1.20)"], 0.01]);
      },
      60_000,
    );

    // The buyer saves the whole list. With A billed short and the switch off that takes the drafts' links, as on master,
    // so the discount A leaves behind reaches neither draft. Master bills 27.72.
    it("KNOWN GAP W-3328: by the customer, B and C on two drafts bill 22.52, the right figure is 11.69", async () => {
      const s = await world({ delivered: true });
      await each(s, [(w) => w.part(B), (w) => w.part(C), (w) => w.undeliver()]);
      await s.by("customer", OFF);
      expect(Number((await s.order()).total)).toBe(11.69);
      expect(await billed(s)).toEqual([["17.32 (4.00)", "5.20 (1.20)"], 10.83]); // wrong: 0 apart once W-3328 lands
    }, 60_000);

    it.each<["customer" | "office list", object, number, string]>([
      ["customer", OFF, 12, "11.69 (15.20)"],
      ["customer", OFF, 22.5, "11.69 (15.20)"],
      ["customer", { qty: 1 }, 22.5, "17.10 (15.20)"],
      ["office list", OFF, 22.5, "11.69 (15.20)"],
    ])(
      "by the %s, %j, beside a credit memo of %d: the discount alone is no cut into it",
      async (who, item, amount, bill) => {
        const s = await world({ delivered: true });
        await each(s, [BC, (w) => w.memo(0, amount), (w) => w.undeliver()]);
        expect(await codeOf(s.by(who, item))).toBe("saved");
        expect(await billed(s)).toEqual([[bill], 0]);
      },
      60_000,
    );

    describe("with the invoice-first switch on", () => {
      const ONE = { qty: 1 };
      type Who = "office" | Parameters<World["by"]>[0];
      const change = (s: World, who: Who, item: object) =>
        who === "office" ? s.edit({ id: s.ids[0], ...item }) : s.by(who, item);

      it.each<[Who, object, string]>([
        ["office", OFF, "11.69 (15.20)"],
        ["office", ONE, "17.10 (10.20)"],
        ["office list", OFF, "11.69 (15.20)"],
        ["office list", ONE, "17.10 (10.20)"],
        ["driver", OFF, "11.69 (15.20)"],
        ["driver", ONE, "17.10 (10.20)"],
        ["customer", OFF, "11.69 (15.20)"],
        ["customer", ONE, "17.10 (10.20)"],
        ["request", {}, "11.69 (15.20)"],
        ["request", ONE, "17.10 (10.20)"],
      ])(
        "by the %s: %j",
        async (who, item, bill) => {
          const s = await world({ delivered: true, led: true });
          await each(s, [BC, (w) => w.undeliver(), (w) => change(w, who, item)]);
          expect(await billed(s)).toEqual([[bill], 0]);
          const { orderItemId } = (await s.at(0)).items.find((it: any) => Number(it.qty) === 2);
          for (const notes of ["n", "m"]) {
            await s.edit({ id: orderItemId, qty: 2, notes }); // it may bill A's last piece, with its share: the same total
            expect(await billed(s)).toEqual([[expect.stringContaining(bill.slice(0, 5))], 0]);
          }
        },
        60_000,
      );

      it.each<[Who]>([["office"], ["office list"], ["driver"], ["customer"]])(
        "by the %s, B and C on two drafts",
        async (who) => {
          const s = await world({ delivered: true, led: true });
          await each(s, [(w) => w.part(B), (w) => w.part(C), (w) => w.undeliver()]);
          await change(s, who, OFF);
          expect(await billed(s)).toEqual([["6.49 (14.00)", "5.20 (1.20)"], 0]);
        },
        60_000,
      );

      it("a pickup afterwards sends 11.69", async () => {
        const s = await world({ pickup: true, led: true });
        await each(s, [BC, off, (w) => w.pickup()]);
        expect(await billed(s)).toEqual([["11.69 (15.20)"], 0]);
        expect((await s.at(0)).status).toBe("SENT");
      }, 60_000);
    });

    it.each([[false], [true]])(
      "the driver brings 4 of A, then the office corrects it to 1 (switch on: %s)",
      async (led) => {
        const s = await world({ delivered: true, led });
        await each(s, [BC, (w) => w.undeliver(), (w) => w.deliver(4, 5, 2)]);
        await s.correct(0, 1);
        expect(await billed(s)).toEqual([["17.10 (15.20)"], 0]);
      },
      60_000,
    );

    const A4: Step = (s) => s.part([0, 4]);
    it.each<[string, Step[], [number, number, string?], string[]]>([
      ["10 to 4", [A4, BC], [0, 4], ["17.32 (4.00)", "16.02 (11.20)"]],
      ["10 to 4, Confirmed", [A4, BC], [0, 4, "CONFIRMED"], ["17.32 (4.00)", "16.02 (11.20)"]],
      ["10 to 1", [A4, BC], [0, 1], ["1.08 (4.00)", "16.02 (11.20)"]],
      ["10 to 4, all on one draft", [(s) => s.part([0, 4], B, C)], [0, 4], ["33.34 (15.20)"]],
      [
        "10 to 4, its own invoice sent",
        [A4, BC, (s) => s.sent(0)],
        [0, 4],
        ["17.32 (4.00)", "16.02 (11.20)"],
      ],
      [
        "10 to 4, B and C sent",
        [A4, BC, (s) => s.sent(1)],
        [0, 4],
        ["10.82 (10.00)", "22.52 (5.20)"],
      ],
      ["10 to 4, billed whole", [(s) => s.rest()], [0, 4], ["33.34 (15.20)"]],
    ])(
      "a delivered line corrected, %s",
      async (_n, steps, change, bills) => {
        const s = await world({ delivered: true });
        await each(s, steps);
        await s.correct(...change);
        expect(await billed(s)).toEqual([bills, 0]);
        for (const notes of ["n", "m"]) {
          await s.edit({ id: s.ids[2], qty: 2, notes });
          expect(await billed(s)).toEqual([bills, 0]);
        }
      },
      60_000,
    );

    it.each([
      ["up to 12", "CONFIRMED", 12],
      ["to 0", "CONFIRMED", 0],
    ])(
      "a delivered line corrected %s leaves the drafts as they are",
      async (_n, status, qty) => {
        const s = await world({ delivered: true });
        await each(s, [A4, BC, (w) => w.correct(0, qty, status)]);
        expect(await s.bills()).toEqual(["17.32 (4.00)", "22.52 (5.20)"]);
      },
      60_000,
    );

    it("an invoice taken back by an order edit keeps its mark when only a price follows", async () => {
      const s = await world({ delivered: true });
      await each(s, [(w) => w.part(B), (w) => w.part(C), typed(12), (w) => w.sent(0)]);
      await s.undeliver();
      await s.edit({ id: s.ids[1], qty: 5, notes: "n" });
      expect((await s.at(0)).status).toBe("DRAFT");
      await s.edit({ id: s.ids[1], qty: 5, unitPrice: 2 });
      expect(Number((await s.at(0)).discount)).toBe(10);
      await s.sent(0);
      expect(await s.revised(0)).toEqual([expect.any(Date), expect.any(Date), expect.any(Number)]);
    }, 60_000);

    // A is worth 5.00 now, so 5.00 of its 10.00 is free. A was never billed, so no draft takes it (W-2846).
    it.each([
      [false, "17.10 (10.20)"],
      [true, "17.10 (10.20)"],
    ])(
      "A's price cut to 0.50 on a delivered order (switch on: %s)",
      async (led, bill) => {
        const s = await world({ delivered: true, led });
        await each(s, [BC, (w) => w.edit({ id: w.ids[0], qty: 10, unitPrice: 0.5 })]);
        expect(await billed(s)).toEqual([[bill], 0]);
        await s.edit({ id: s.ids[2], qty: 2, notes: "n" });
        expect(await billed(s)).toEqual([[bill], 0]);
      },
      60_000,
    );

    it.each<[string, boolean, object, string]>([
      ["off", false, OFF, "11.69 (15.20)"],
      ["on", true, OFF, "11.69 (15.20)"],
      ["off", false, { qty: 1 }, "17.10 (15.20)"],
      ["on", true, { qty: 1 }, "17.10 (15.20)"],
    ])(
      "Update invoice and save, switch %s: %s %j: the box shows what is stored",
      async (_n, led, item, bill) => {
        for (const behind of [true, false]) {
          const s = await world({ delivered: true, led });
          await each(s, [BC, (w) => w.undeliver(behind ? 0 : undefined)]);
          if (behind) {
            await s.lineTo(0, 4, 1); // B is behind the order, so the save alone is refused and the page opens the box
            const plain = s.edit({ id: s.ids[0], ...item });
            expect(await codeOf(plain)).toBe("ORDER_INVOICES_NEED_REVIEW");
          }
          const box = await s.withInvoice(0, item);
          const [stored, order] = [await s.at(0), await s.order()];
          expect([box.newInvoiceTotal, box.orderTotalAfter]).toEqual([
            Number(stored.total),
            Number(order.total),
          ]);
          const shown = box.rows.filter((r: any) => r.order?.qty).map((r: any) => r.order.subtotal);
          expect(shown.sort()).toEqual(stored.items.map((it: any) => Number(it.subtotal)).sort());
          expect(await billed(s)).toEqual([[bill], 0]);
          await s.edit({ id: s.ids[2], qty: 2, notes: "n" });
          expect(await billed(s)).toEqual([[bill], 0]);
        }
      },
      60_000,
    );

    it.each([
      [5, false],
      [20, false],
      [5, true],
      [20, true],
    ])(
      "Update invoice and save beside a credit memo of %d (switch on: %s) saves, as on master",
      async (amount, led) => {
        const s = await world({ delivered: true, led });
        await each(s, [BC, (w) => w.memo(0, amount), (w) => w.undeliver(0)]);
        await s.lineTo(0, 4, 1);
        expect((await s.withInvoice(0, OFF)).newInvoiceTotal).toBe(11.69);
        expect(await billed(s)).toEqual([["11.69 (15.20)"], 0]);
      },
      60_000,
    );

    // B and C hold a typed 0.00; A's share is handed on once, by the box, and not again by the switch's own rebuild
    it.each([false, true])(
      "Update invoice and save after 0.00 was typed (switch on: %s): the box shows what is stored",
      async (led) => {
        const s = await world({ delivered: true, led });
        await each(s, [BC, (w) => w.save(0, { discount: 0 }), (w) => w.undeliver(0)]);
        await s.lineTo(0, 4, 1);
        const box = await s.withInvoice(0, OFF);
        expect([box.newInvoiceTotal, box.orderTotalAfter]).toEqual([16.45, 16.45]);
        expect(await billed(s)).toEqual([["16.45 (10.80)"], 0]);
      },
      60_000,
    );

    // on master the switch's own rebuild wrote the order's figure over the one the box said it keeps
    it.each([false, true])(
      "Update invoice and save, a line kept as the invoice has it (switch on: %s): the box shows what is stored",
      async (led) => {
        const s = await world({ delivered: true, led });
        await each(s, [BC, (w) => w.undeliver(0)]);
        await s.lineTo(0, 4, 1);
        const box = await s.withInvoice(0, { qty: 9 }, "KEEP_INVOICE");
        expect(box.newInvoiceTotal).toBe(56.96);
        expect(await billed(s)).toEqual([["56.96 (14.38)"], -3.44]);
      },
      60_000,
    );

    // on master the box also put B's old price back on the order, so the new one was lost
    it.each([
      ["KEEP_INVOICE", 45.86, "45.86 (10.63)", -2.63],
      ["USE_ORDER", 48.49, "48.49 (11.20)", 0],
    ])(
      "Update invoice and save, switch on, C's line %s and the sent B's price changed: B follows in the same save",
      async (choice, total, bill, off) => {
        const s = await world({ delivered: true, led: true });
        const parts: Step[] = [(w) => w.part(B), (w) => w.sent(0), (w) => w.part(C)];
        await each(s, [...parts, (w) => w.undeliver(0)]);
        await s.lineTo(1, 1, 2);
        const box = await s.withInvoice(1, { id: s.ids[1], qty: 5, unitPrice: 3 }, choice);
        expect([box.newInvoiceTotal, box.orderTotalAfter]).toEqual([total, 60.4]);
        expect(await billed(s)).toEqual([["11.91 (4.00)", bill], off]);
      },
      60_000,
    );

    it.each([
      [true, { qty: 9 }, 56.96, null], // W-2846: a line the person kept short stays short, so nothing moves
      [true, { id: 1, qty: 5, unitPrice: 3 }, 62.1, 62.11],
      [false, { id: 1, qty: 5, unitPrice: 3 }, 62.1, 57.77], // the price follows, not the pieces
    ])(
      "switch on %s, %j kept: the save that moves the draft says so, the edit of a draft in step does not",
      async (led, item: any, totalBefore, totalAfter) => {
        const whole = await world({ delivered: true, led });
        await whole.rest();
        const quiet: any = await whole.edit({ id: whole.ids[2], qty: 2, unitPrice: 4 });
        expect(Number((await whole.at(0)).total)).toBe(67.98);
        expect(quiet.invoicesRestated).toBeUndefined();

        const s = await world({ delivered: true, led });
        await each(s, [BC, (w) => w.undeliver(0)]);
        const plain = { id: s.ids[2], qty: 2 };
        await s.lineTo(0, 4, 1);
        await s.withInvoice(0, { ...item, id: s.ids[item.id ?? 0] }, "KEEP_INVOICE");
        const said: any = await s.edit({ ...plain, notes: "n" });
        const { id: invoiceId, invoiceNumber } = await s.at(0);
        const row = { invoiceId, invoiceNumber, fromStatus: "DRAFT", toStatus: "DRAFT" };
        expect(said.invoicesRestated).toEqual(
          totalAfter == null ? undefined : [{ ...row, totalBefore, totalAfter }],
        );
        expect(Number((await s.at(0)).total)).toBe(totalAfter ?? totalBefore);
        const again: any = await s.edit({ ...plain, notes: "m" });
        expect(again.invoicesRestated).toBeUndefined();
      },
      60_000,
    );

    it("goods the customer takes off may still not go below a credit memo, as on master", async () => {
      const s = await world({ delivered: true });
      await each(s, [(w) => w.rest(), (w) => w.memo(0, 60), (w) => w.undeliver()]);
      expect(await codeOf(s.by("customer", OFF))).toBe("ORDER_EDIT_BELOW_CREDIT");
    }, 60_000);

    it("a sent bill never changes: C's draft takes what fits, and none is left when both are sent", async () => {
      const s = await world({ exempt: true, delivered: true });
      await each(s, [(w) => w.part(B), (w) => w.part(C), (w) => w.sent(0), (w) => w.undeliver(0)]);
      await s.off(0);
      expect(await s.bills()).toEqual(["16.00 (4.00)", "0.00 (6.00)"]);
      const t = await world({ exempt: true, delivered: true });
      await each(t, [(w) => w.part(B), (w) => w.part(C), (w) => w.sent(0), (w) => w.sent(1)]);
      await each(t, [(w) => w.undeliver(0), off]);
      expect(await t.bills()).toEqual(["16.00 (4.00)", "4.80 (1.20)"]);
      expect([await t.revisions(0), await t.revisions(1)]).toEqual([[], []]);
    }, 60_000);

    it("A off and the price of B cut in one save: one line on each draft", async () => {
      const s = await world({ exempt: true, delivered: true });
      await each(s, [(w) => w.part(B), (w) => w.part(C), typed(12), (w) => w.undeliver()]);
      await s.edit({ id: s.ids[0], ...OFF }, { id: s.ids[1], qty: 5, unitPrice: 2 });
      expect(await s.bills()).toEqual(["0.00 (10.00)", "0.80 (5.20)"]);
      expect([await s.revisions(0), await s.revisions(1)]).toEqual([
        ["order-edit 12 to 10"],
        ["order-edit 1.2 to 5.2"],
      ]);
    }, 60_000);
  });

  it.each<[string, Step]>([
    ["taken back", (s) => s.takeBack(0)],
    ["taken back by an edit of its order", (s) => s.edit({ id: s.ids[1], qty: 5, notes: "n" })],
    ["never sent", async () => undefined],
  ])(
    "Update from order on a draft that was %s",
    async (was, back) => {
      const s = await world({ exempt: true });
      await s.rest();
      if (was !== "never sent") await s.sent(0);
      await back(s);
      expect((await s.at(0)).status).toBe("DRAFT");
      await s.lineTo(0, 3);
      await s.fromOrder(0);
      await s.sent(0);
      const date = was === "never sent" ? null : expect.any(Date);
      expect(await s.revised(0)).toEqual([date, date, 1]);
    },
    60_000,
  );

  it("a plain save beside 3.00 typed on the last part moves nothing", async () => {
    const s = await world({ exempt: true, delivered: true });
    await each(s, [(w) => w.part(A), (w) => w.part(B, C), (w) => w.save(1, { discount: 3 })]);
    await s.edit({ id: s.ids[1], qty: 5, notes: "n" });
    expect(await s.bills()).toEqual(["40.00 (10.00)", "23.00 (3.00)"]);
    expect([await s.revisions(0), await s.revisions(1)]).toEqual([[], []]);
  }, 60_000);

  describe("the discount a save cut comes back with the goods", () => {
    /** 10 x 11.00 and 2 x 5.00, C's 5 x 10.00 on the second invoice; 100.00 typed on the first. */
    const start = async (two: boolean, typed = 100, more: Opt = {}) => {
      const lines: [number, number][] = [
        [10, 11],
        [2, 5],
        ...(two ? [[5, 10] as [number, number]] : []),
      ];
      const s = await world({ exempt: true, delivered: true, disc: 0, lines, ...more });
      await each(s, two ? [(w) => w.part(A, [1, 2]), (w) => w.part([2, 5])] : [(w) => w.rest()]);
      await s.save(0, { discount: typed });
      return s;
    };
    const cut: Step = (s) => s.edit({ id: s.ids[0], qty: 1 });
    const back: Step = (s) => s.edit({ id: s.ids[0], qty: 10 });
    const price =
      (unitPrice: number): Step =>
      (s) =>
        s.edit({ id: s.ids[0], qty: 10, unitPrice, overrideReason: "x" });
    const open: Step = (s) => s.undeliver();
    const plain: Step = async (s) => {
      const { id: orderId } = await s.order();
      const { id } = await h.prisma.orderItem.findFirst({ where: { orderId, qty: 2 } });
      return s.edit({ id, qty: 2, notes: "n" });
    };
    const short: Step = async (s) =>
      s.deliver(...((await s.live()).length > 1 ? [1, 2, 5] : [1, 2]));
    const rest: Step = async (s) =>
      s.deliver(...((await s.live()).length > 1 ? [10, 2, 5] : [10, 2]));
    /** The whole order as a list, which makes its lines anew. */
    const list =
      (qty: number): Step =>
      async (s) => {
        const { id: orderId } = await s.order();
        const where = { orderId, status: { not: "CANCELLED" } };
        const lines = await h.prisma.orderItem.findMany({ where, orderBy: { unitPrice: "desc" } });
        const items = lines.map((l: any, i: number) => ({
          productId: l.productId,
          qty: i ? Number(l.qty) : qty,
        }));
        return s.list(items);
      };
    const again: Step = async (s) => {
      const { productId } = await h.prisma.orderItem.findUnique({ where: { id: s.ids[0] } });
      return s.edit({ productId, qty: 10, unitPrice: 11 });
    };
    /** The invoice's own page, A at this price or quantity. */
    const own =
      (change: object, head: object = {}): Step =>
      async (s) => {
        const { items, updatedAt } = await s.at(0);
        const line = (it: any) => ({
          id: it.id,
          orderItemId: it.orderItemId,
          productId: it.productId,
          description: it.description,
          qty: Number(it.qty),
          unitPrice: Number(it.unitPrice),
          ...(it.orderItemId === s.ids[0] ? change : {}),
        });
        const expectedUpdatedAt = updatedAt.toISOString();
        return s.save(0, { ...head, expectedUpdatedAt, items: items.map(line) });
      };
    /** The last word: the only kind of business the door is for, or two invoices only (the order's one invoice is refused). */
    const DOORS: [string, Step[], Step, ("off" | "on" | "two")?][] = [
      ["count on the order", [open, cut], back],
      ["price on the order", [open, price(1.1)], price(11)],
      ["price 0.00 on the order", [open, price(0)], price(11)],
      ["price on a delivered order", [price(1.1)], price(11)],
      ["A off and on again", [open, (s) => s.off(0)], again],
      ["a driver's count", [open, (s) => s.by("driver", { qty: 1 })], back],
      ["a full list", [open, list(1)], list(10), "off"],
      ["a short delivery, then the rest", [open, short], rest, "on"],
      ["price on its own page", [own({ unitPrice: 1.1 })], own({ unitPrice: 11 }), "two"],
      ["cut on the order, back on its page", [price(1.1)], own({ unitPrice: 11 })],
      [
        "Update invoice and save",
        [open, (s) => s.withInvoice(0, { qty: 1 })],
        (s) => s.withInvoice(0, { qty: 10 }),
      ],
    ];
    it.each(
      DOORS.flatMap(([name, a, b, only]) =>
        [false, true].flatMap((led) =>
          [false, true]
            .filter((two) => !only || (only === "two" ? two : led === (only === "on")))
            .map((two) => [name, led, two, a, b] as const),
        ),
      ),
    )(
      "%s (switch on: %s, two invoices: %s)",
      async (_name, led, two, a, b) => {
        const s = await start(two, 100, { led });
        const bills = await s.bills();
        await each(s, a);
        expect(await s.bills()).not.toEqual(bills);
        await b(s);
        expect(await s.bills()).toEqual(bills);
        await plain(s);
        expect(await s.bills()).toEqual(bills);
      },
      60_000,
    );

    it.each([
      ["40.00 typed", 40, {}, ["80.00 (40.00)", "50.00 (0.00)"]],
      ["taxed", 100, { exempt: false }, null],
      ["a levy per piece and shipping", 100, { exempt: false, levy: "piece", fee: 7 }, null],
      ["a levy in the price", 100, { exempt: false, levy: "in price" }, null],
    ] as [string, number, Opt, string[] | null][])(
      "%s",
      async (_name, typed, more, bills) => {
        const s = await start(true, typed, more);
        const was = [await s.bills(), await s.sum("taxAmount")];
        if (bills) expect(was[0]).toEqual(bills);
        await each(s, [open, cut, plain]);
        expect(await s.bills()).not.toEqual(was[0]);
        await back(s);
        expect([await s.bills(), await s.sum("taxAmount")]).toEqual(was);
      },
      60_000,
    );

    it("the order's own 40.00 over two invoices", async () => {
      const lines: [number, number][] = [
        [10, 11],
        [2, 5],
        [5, 10],
      ];
      const s = await world({ exempt: true, delivered: true, disc: 40, lines });
      await each(s, [(w) => w.part(A, [1, 2]), (w) => w.part([2, 5]), open]);
      const bills = await s.bills();
      await cut(s);
      expect(await s.sum("discount")).toBe(40);
      await back(s);
      expect(await s.bills()).toEqual(bills);
    }, 60_000);

    it("the order's own 40.00, a short delivery and then the rest, the switch on: 40.00, not 59.00", async () => {
      const s = await start(false, 40, { led: true, disc: 40 });
      await each(s, [open, short, rest]);
      expect(await s.bills()).toEqual(["80.00 (40.00)"]);
    }, 60_000);

    it("half back, then all; and goods that were never cut bring nothing", async () => {
      const s = await start(true);
      await each(s, [open, cut, (w) => w.edit({ id: w.ids[0], qty: 5 })]);
      expect(await s.bills()).toEqual(["0.00 (65.00)", "44.00 (6.00)"]);
      await back(s);
      expect(await s.bills()).toEqual(["20.00 (100.00)", "50.00 (0.00)"]);
      await s.edit({ id: s.ids[0], qty: 12 });
      expect(await s.bills()).toEqual(["42.00 (100.00)", "50.00 (0.00)"]);
    }, 60_000);

    it("5.00 typed after the cut stays", async () => {
      const s = await start(true);
      await each(s, [price(1.1), (w) => w.save(0, { discount: 5 }), price(11)]);
      expect(await s.bills()).toEqual(["115.00 (5.00)", "0.00 (50.00)"]);
    }, 60_000);

    it("on its own page: the save says so, and a discount typed there stays as typed", async () => {
      const s = await start(true);
      await own({ unitPrice: 1.1 })(s);
      const saved: any = await own({ unitPrice: 11 })(s);
      expect(saved.notice).toBe(
        "This invoice now has a discount of $100.00, and $50.00 came off the order's other invoices.",
      );
      expect([await s.revisions(0), await s.revisions(1)]).toEqual([
        ["invoice-edit 100 to 21", "invoice-edit 21 to 100"],
        ["invoice-edit 0 to 50", "invoice-edit 50 to 0"],
      ]);
      await own({ unitPrice: 1.1 })(s);
      const typed: any = await own({ unitPrice: 11 }, { discount: 30 })(s);
      expect(typed.notice).toBeUndefined();
      expect(await s.bills()).toEqual(["90.00 (30.00)", "0.00 (50.00)"]);
    }, 60_000);

    it.each(["SENT", "PAID"])(
      "the other invoice %s in between keeps what it took",
      async (status) => {
        const s = await start(true);
        await each(s, [price(1.1), (w) => w.stored(1, { discount: 50, status })]);
        await own({ unitPrice: 11 })(s);
        expect(await s.bills()).toEqual(["70.00 (50.00)", "0.00 (50.00)"]);
      },
      60_000,
    );

    it.each([false, true])(
      "the other invoice voided and restored in between: the money is on one invoice (goods back first: %s)",
      async (first) => {
        const s = await start(true);
        const up = own({ unitPrice: 11 });
        await each(s, [price(1.1), (w) => w.void(1)]);
        await each(s, first ? [up, (w) => w.unvoid(1)] : [(w) => w.unvoid(1), up]);
        expect(await s.bills()).toEqual(["20.00 (100.00)", "50.00 (0.00)"]);
        await each(s, [price(1.1), price(11)]);
        expect(await s.bills()).toEqual(["20.00 (100.00)", "50.00 (0.00)"]);
      },
      60_000,
    );

    it("5.00 typed on the one that was cut: the other's void and un-void move nothing", async () => {
      const s = await start(true);
      await each(s, [price(1.1), (w) => w.save(0, { discount: 5 }), (w) => w.void(1)]);
      await s.unvoid(1);
      expect(await s.bills()).toEqual(["16.00 (5.00)", "0.00 (50.00)"]);
    }, 60_000);

    it("the invoice that was cut voided and restored: its discount still comes back", async () => {
      const s = await start(true);
      await each(s, [open, cut, (w) => w.void(0), (w) => w.unvoid(0), back]);
      expect(await s.bills()).toEqual(["20.00 (100.00)", "50.00 (0.00)"]);
    }, 60_000);

    it("beside a credit memo and a payment the total goes up, never down", async () => {
      const s = await start(true);
      await each(s, [open, cut, (w) => w.memo(1, 5), back]);
      expect(await s.bills()).toEqual(["20.00 (100.00)", "50.00 (0.00)"]);
      const t = await start(false, 100, { led: true });
      await each(t, [(w) => w.sent(0), (w) => w.pay(0, 20), price(5), price(11)]);
      expect(await t.bills()).toEqual(["20.00 (100.00)"]);
    }, 60_000);

    it("two saves at once give it back once", async () => {
      const s = await start(true);
      await each(s, [open, cut]);
      await Promise.allSettled([
        back(s),
        own({ unitPrice: 11 })(s),
        back(s),
        s.save(1, { notes: "n" }),
      ]);
      await back(s);
      expect(await s.bills()).toEqual(["20.00 (100.00)", "50.00 (0.00)"]);
    }, 60_000);

    it.each([false, true])(
      "with goods not billed yet, only the prices follow (two invoices: %s)",
      async (two) => {
        const lines: [number, number][] = [
          [10, 11],
          [2, 5],
          [5, 10],
          [1, 7],
        ];
        const s = await world({ exempt: true, delivered: true, disc: 0, lines });
        await s.part(A, [1, 2]);
        if (two) await s.part([2, 5]);
        await s.save(0, { discount: 100 });
        const bills = await s.bills();
        await price(1.1)(s);
        expect(await s.bills()).toEqual(["0.00 (21.00)", ...(two ? ["0.00 (50.00)"] : [])]);
        await price(11)(s);
        expect(await s.bills()).toEqual(bills);
      },
      60_000,
    );

    it("goods sold by the box", async () => {
      const s = await start(true);
      const { productId } = await h.prisma.orderItem.findUnique({ where: { id: s.ids[0] } });
      const box = { unitsPerBox: 5, boxes: 2, pieces: 0, unitPrice: 55 };
      const pack = { unitsPerBox: 5, pricePerUnit: 55 };
      await h.prisma.product.update({ where: { id: productId }, data: pack });
      await h.prisma.orderItem.update({ where: { id: s.ids[0] }, data: box });
      await h.prisma.invoiceItem.updateMany({ where: { orderItemId: s.ids[0] }, data: box });
      await each(s, [open, (w) => w.edit({ id: w.ids[0], qty: 1, boxes: 0, pieces: 1 })]);
      expect(await s.sum("discount")).toBeLessThan(100);
      await s.edit({ id: s.ids[0], qty: 10, boxes: 2, pieces: 0 });
      expect(await s.sum("discount")).toBe(100);
      expect((await s.bills())[1]).toBe("50.00 (0.00)");
    }, 60_000);
  });

  describe.each([true, false])(
    "W-2900: goods a visit left behind stay on the order (invoice-first: %s)",
    (led) => {
      type World = Awaited<ReturnType<typeof world>>;
      const CHARGE = { description: "Acme Charge", qty: 1, unitPrice: 15, taxRate: 0 };
      const SHORT = [6, 5, 2];
      const NONE = [0, 0, 0];
      const out = async (s: World) => {
        const { bills, order, stock } = await s.money();
        return [bills.map((b) => b.split(" ")[1]).join(" + "), order, stock];
      };
      /** 76.00 on the order; `came` is what the visit delivered of A, B and C. */
      const visited = async (came: number[], more: Opt = {}, before?: (s: World) => unknown) => {
        const s = await world({ exempt: true, disc: 0, led, ...more });
        await before?.(s);
        await s.rest();
        await s.book();
        await s.deliver(...came);
        return s;
      };
      it.each<[string, number[], (s: World) => Promise<unknown>, string, number]>([
        ["1: short, A at 4.00", SHORT, (s) => s.typeA({ unitPrice: 4 }), "50.00", 66],
        ["2: short, shipping 7.00", SHORT, (s) => s.save(0, { shippingFee: 7 }), "63.00", 83],
        ["3: short, a charge", SHORT, (s) => s.typeA({}, CHARGE), "71.00", 76],
        ["4: refused, a charge", NONE, (s) => s.typeA({}, CHARGE), "15.00", 76],
        ["5: refused, shipping 7.00", NONE, (s) => s.save(0, { shippingFee: 7 }), "7.00", 83],
        [
          "7: short, A at 4.00, then A to 8",
          SHORT,
          async (s) => {
            await s.typeA({ unitPrice: 4 });
            await s.typeA({ qty: 8 });
          },
          "58.00",
          66,
        ],
        ["6b: refused, a note", NONE, (s) => s.note("call first"), "0.00", 76],
        [
          "6b: refused, A to 5 on the order",
          NONE,
          (s) => s.edit({ id: s.ids[0], qty: 5 }),
          "0.00",
          51,
        ],
      ])(
        "%s",
        async (name, came, edit, bill, order) => {
          const s = await visited(came);
          await edit(s);
          const right = [bill, order, name.endsWith("on the order") ? -12 : -17];
          expect(await out(s)).toEqual(right);
          await s.typeA({});
          await s.note("call first");
          expect(await out(s)).toEqual(right);
        },
        60_000,
      );

      // W-2938: the un-void has the other draft give its goods back; switch off it is refused, as before
      const gives = [
        ["A", false],
        ["A, already on the other draft by an old note", true],
        ["B, regulated", false],
      ] as const;
      if (led)
        it.each(gives)(
          "refused, un-void of the invoice of %s: billed on it alone",
          async (name, old) => {
            const cat = name === "B, regulated";
            const s = await world({ exempt: true, disc: 0, led, cat });
            await s.part(cat ? A : B, C);
            await s.rest();
            await s.book();
            await s.sent(1);
            await s.deliver(...NONE);
            await s.void(1);
            const { id } = await s.order();
            const goods = cat ? 20 : 50;
            if (old) {
              // a note of before W-2900 billed the goods of a refused order
              const status = (to: string) =>
                h.prisma.order.update({ where: { id }, data: { status: to } });
              await status("CONFIRMED");
              await s.note("old");
              await status("REFUSED");
            } else {
              const li = await h.prisma.orderItem.findUnique({ where: { id: s.ids[cat ? 1 : 0] } });
              const [qty, unitPrice] = [Number(li.qty), Number(li.unitPrice)];
              const row = { productId: li.productId, description: "goods", qty, unitPrice };
              await s.save(0, { items: [{ ...row, taxRate: 0 }] });
            }
            expect(await s.sum()).toBe(goods);
            await s.unvoid(1);
            const right = ["0.00 (0.00)", `${goods}.00 (0.00)`];
            expect(await s.bills()).toEqual(right);
            for (const text of ["one", "two"]) {
              await s.note(text);
              expect(await s.bills()).toEqual(right);
            }
            const sold = { where: { orderId: id }, _sum: { qty: true } };
            const { _sum } = await h.prisma.regulatedSalesLedger.aggregate(sold);
            expect(Number(_sum.qty ?? 0)).toBe(cat ? 5 : 0);
          },
          90_000,
        );

      /** A is two boxes of 12 at 60.00. */
      const boxes = (w: World) =>
        h.prisma.orderItem.update({
          where: { id: w.ids[0] },
          data: { boxes: 2, pieces: 0, unitsPerBox: 12, unitPrice: 60 },
        });
      it("9: two boxes of 12 with tax and a category tax: the box left behind keeps the invoice's price", async () => {
        const s = await visited(
          [12, 5],
          {
            exempt: false,
            levy: "piece",
            lines: [
              [24, 5],
              [5, 4],
            ],
          },
          boxes,
        );
        const [bill, order] = await out(s);
        await s.typeA({ unitPrice: 48 });
        // one box of the two is billed: 12.00 less on the bill, 24.00 on the order, and 8.25 % of each
        const less = (was: unknown, by: number) => roundMoney(Number(was) - by * 1.0825);
        expect(await out(s)).toEqual([less(bill, 12).toFixed(2), less(order, 24), -29]);
      }, 60_000);

      it("9: two invoices on the order: neither bills the other's goods", async () => {
        const s = await world({ exempt: true, disc: 0, led });
        await s.part([1, 5]);
        await s.rest();
        await s.book();
        await s.deliver(...SHORT);
        const was = await s.bills();
        await s.save(0, { shippingFee: 7 });
        const now = await s.bills();
        expect(now.slice(1)).toEqual(was.slice(1));
        expect((await out(s)).slice(1)).toEqual([83, -17]);
        await s.note("call first");
        expect(await s.bills()).toEqual(now);
      }, 60_000);

      it.each<[string, Qty[]]>([
        ["6 of A", [[0, 6]]],
        ["2 of that product", [[3, 2]]],
        [
          "1 of that product, 6 of A",
          [
            [3, 1],
            [0, 6],
          ],
        ],
        [
          "both lines of that product",
          [
            [3, 2],
            [4, 2],
          ],
        ],
      ])(
        "refused, a product on two lines of the order, %s typed on the draft: a note saves, the next visit bills all of it once",
        async (_n, typed) => {
          const s = await visited(NONE);
          await s.add(9.99, 2);
          const orderId = (await s.order()).id;
          const last = () =>
            h.prisma.orderItem.findFirst({ where: { orderId, id: { notIn: s.ids } } });
          const first = await last();
          s.ids.push(first.id);
          await s.edit({ productId: first.productId, qty: 2, unitPrice: 9.99 });
          s.ids.push((await last()).id);
          const items: any[] = [];
          for (const [i, qty] of typed) {
            const li = await h.prisma.orderItem.findUnique({ where: { id: s.ids[i] } });
            const row = { productId: li.productId, description: "goods", qty, taxRate: 0 };
            items.push({ ...row, unitPrice: Number(li.unitPrice) });
          }
          await s.save(0, { items });
          const bill = items.reduce((t, it) => t + it.qty * it.unitPrice, 0).toFixed(2);
          expect((await out(s)).slice(0, 2)).toEqual([bill, 115.96]);
          await s.note("call first");
          expect((await out(s)).slice(0, 2)).toEqual([bill, 115.96]);
          await s.deliver(10, 5, 2, 2, 2);
          expect((await out(s)).slice(0, 2)).toEqual(["115.96", 115.96]);
        },
        90_000,
      );

      const at4 = (s: World) => s.typeA({ unitPrice: 4 });
      it.each<[string, number[], ((s: World) => Promise<unknown>)[], string, number]>([
        ["draft saved at 4.00, then 7.00", SHORT, [at4, (s) => s.ship(7)], "57.00", 73],
        [
          "then 3.00 on the draft",
          SHORT,
          [at4, (s) => s.ship(7), (s) => s.typeA({ unitPrice: 3 })],
          "51.00",
          63,
        ],
        [
          "then the other 4 come",
          SHORT,
          [at4, (s) => s.ship(7), (s) => s.deliver(10, 5, 2)],
          "73.00",
          73,
        ],
        ["draft never saved", SHORT, [(s) => s.ship(7)], "63.00", 83],
        ["shipping first, then 4.00", SHORT, [(s) => s.ship(7), at4], "57.00", 73],
        [
          "A refused, draft saved once, 9.00",
          [0, 5, 2],
          [(s) => s.save(0, { discount: 0 }), (s) => s.ship(9)],
          "35.00",
          85,
        ],
        [
          "all refused, 3 of A billed on the draft",
          NONE,
          [
            async (s) => {
              const li = await h.prisma.orderItem.findUnique({ where: { id: s.ids[0] } });
              const row = { productId: li.productId, description: "A", qty: 3, unitPrice: 5 };
              await s.save(0, { items: [{ ...row, taxRate: 0 }] });
            },
            (s) => s.ship(7),
          ],
          "22.00",
          83,
        ],
        ["to 9.00", SHORT, [at4, (s) => s.ship(7), (s) => s.ship(9)], "59.00", 75],
        ["to 9.00, then to 0", SHORT, [at4, (s) => s.ship(9), (s) => s.ship(0)], "50.00", 66],
      ])(
        "W-3591: shipping saved on the order, %s",
        async (_n, came, steps, bill, order) => {
          const s = await visited(came);
          for (const step of steps) await step(s);
          expect((await out(s)).slice(0, 2)).toEqual([bill, order]);
          const { shippingFee } = await s.order();
          for (const again of [
            () => s.ship(Number(shippingFee)),
            () => s.note("call first"),
            () => s.save(0, { discount: 0 }),
          ]) {
            await again();
            expect((await out(s)).slice(0, 2)).toEqual([bill, order]);
          }
        },
        90_000,
      );

      it.each([0, 50])(
        "W-3591: shipping saved on the order after the invoice was sent, %s paid: on it, and the person is told",
        async (paid) => {
          const s = await visited(SHORT);
          await at4(s);
          await s.sent(0);
          if (paid) await s.paidOn(0, paid);
          const { id } = await s.at(0);
          const said = await s.ship(7);
          expect(said.invoicesRestated).toMatchObject([{ invoiceId: id, totalAfter: 57 }]);
          const right = {
            bills: [`${paid ? "PARTIAL" : "SENT"} 57.00 paid ${paid}.00`],
            credit: 0,
          };
          expect(await s.money()).toMatchObject({ ...right, order: 73 });
          await s.ship(7);
          await s.note("call first");
          expect(await s.money()).toMatchObject({ ...right, order: 73 });
        },
        60_000,
      );

      it("W-3591: shipping taken to 0 with the invoice paid in full: never below what was paid without a word", async () => {
        const s = await visited(SHORT);
        await at4(s);
        await s.ship(7);
        await s.paidOn(0, 57);
        const { id } = await s.at(0);
        const was = await s.money();
        const said = await s.ship(0);
        const { bills, credit } = await s.money();
        if (led) {
          // that road restates the invoice in the save, as before: the 7.00 is the customer's credit
          expect([bills, credit]).toEqual([["DRAFT 50.00 paid 50.00"], 7]);
          expect(said.invoicesRestated).toMatchObject([{ invoiceId: id, totalAfter: 50 }]);
        } else {
          expect([bills, credit]).toEqual([was.bills, was.credit]);
          expect(said.invoiceOutOfStep).toMatchObject({ invoiceId: id });
        }
      }, 60_000);

      it("W-3591: shipping taken to 0 with 20.00 paid: it comes off the invoice", async () => {
        const s = await visited(SHORT);
        await at4(s);
        await s.sent(0);
        await s.ship(7);
        await s.paidOn(0, 20);
        await s.ship(0);
        const bills = ["PARTIAL 50.00 paid 20.00"];
        expect(await s.money()).toMatchObject({ bills, credit: 0, order: 66 });
      }, 60_000);

      it("W-3591: void, the rest billed with the shipping, un-void: 7.00 once", async () => {
        const s = await visited(SHORT);
        await s.ship(7);
        await s.void(0);
        await s.part([0, 4]);
        expect(await s.sum()).toBe(27);
        await s.unvoid(0);
        expect(await s.bills()).toEqual(["56.00 (0.00)", "27.00 (0.00)"]);
        expect((await out(s))[1]).toBe(83);
      }, 60_000);

      it.each(["draft", "sent invoice"])(
        "W-3591: a price and shipping in one save, %s: refused as before, or both on it (invoice-first)",
        async (at) => {
          const s = await visited(SHORT);
          if (at !== "draft") await s.sent(0);
          const price = { id: s.ids[0], unitPrice: 4, overrideReason: "deal" };
          const code = "LINE_ALREADY_DELIVERED";
          if (led) await s.ship(7, price);
          else await expect(s.ship(7, price)).rejects.toMatchObject({ response: { code } });
          expect((await out(s)).slice(0, 2)).toEqual(led ? ["57.00", 73] : ["56.00", 76]);
        },
        60_000,
      );

      it("W-3591: a new line and shipping in one save: only the shipping goes on the sent invoice", async () => {
        const s = await visited(SHORT);
        await s.sent(0);
        await s.ship(7, { name: "Acme Extra", qty: 1, unitPrice: 20 });
        // the invoice-first road bills the new line in the save, as before
        expect((await out(s)).slice(0, 2)).toEqual([led ? "83.00" : "63.00", 103]);
      }, 60_000);

      if (!led)
        it("W-3591: two invoices share a line: the save is refused, as before", async () => {
          const s = await world({ exempt: true, disc: 0, led });
          await s.part([0, 2]);
          await s.rest();
          await s.book();
          await s.deliver(...SHORT);
          const was = await s.bills();
          const code = "ORDER_INVOICES_NEED_REVIEW";
          await expect(s.ship(7)).rejects.toMatchObject({ response: { code } });
          expect(await s.bills()).toEqual(was);
          expect((await out(s))[1]).toBe(76);
        }, 60_000);

      const TWO: Opt["lines"] = [
        [24, 5],
        [5, 4],
      ];
      it.each<[string, Opt]>([
        ["tax", { exempt: false }],
        ["tax and an order discount", { exempt: false, disc: 15.2 }],
        ["tax, a category tax and an order discount", { exempt: false, disc: 15.2, levy: "piece" }],
        ["boxes and tax", { exempt: false, lines: TWO }],
      ])(
        "W-3591: with %s the shipping moves the bill by exactly 7.00",
        async (_n, more) => {
          const boxed = more.lines === TWO;
          const s = await visited(boxed ? [12, 5] : SHORT, more, boxed ? boxes : undefined);
          await s.typeA({ unitPrice: boxed ? 48 : 4 });
          const [bill, order] = await out(s);
          const right = [(Number(bill) + 7).toFixed(2), roundMoney(Number(order) + 7)];
          for (let i = 0; i < 2; i += 1) {
            await s.ship(7);
            expect((await out(s)).slice(0, 2)).toEqual(right);
          }
        },
        60_000,
      );

      it.each(["DELIVERED", "CONFIRMED", "CANCELLED"])(
        "10: %s with a short count: as before",
        async (status) => {
          const s = await visited(SHORT);
          await h.prisma.order.update({ where: { id: (await s.order()).id }, data: { status } });
          const was = (await out(s)).slice(0, 2);
          const typed = s.typeA({ unitPrice: 4 });
          if (status === "DELIVERED") await typed;
          else await expect(typed).rejects.toThrow("can't be sent or edited until the order is"); // as before
          expect((await out(s)).slice(0, 2)).toEqual(status === "DELIVERED" ? ["50.00", 50] : was);
        },
        60_000,
      );
    },
  );

  describe.each([true, false])(
    "W-2716: a delivered draft goes below what was paid on it (invoice-first: %s)",
    (led) => {
      type World = Awaited<ReturnType<typeof world>>;
      const BELOW = { response: { code: "INVOICE_TOTAL_BELOW_PAID" } };
      /** 76.00 on one draft, no tax and no discount. */
      const start = async (paid: number, more: Opt = {}) => {
        const s = await world({ exempt: true, delivered: true, disc: 0, led, ...more });
        await s.rest();
        await s.book();
        if (paid) await s.paidOn(0, paid);
        return s;
      };
      it.each<[string, object]>([
        ["A to 2", { qty: 2 }],
        ["A at 1.00", { unitPrice: 1 }],
      ])(
        "%s: 19.00 of the 55.00 becomes credit, once",
        async (_n, change) => {
          const free = await start(0);
          await free.typeA(change);
          const { stock } = await free.money();
          const s = await start(55);
          await s.typeA(change);
          const right = { bills: ["DRAFT 36.00 paid 36.00"], order: 36, credit: 19, stock };
          expect(await s.money()).toEqual(right);
          await s.typeA(change);
          await s.note("call first");
          expect(await s.money()).toEqual(right);
        },
        60_000,
      );

      it("goods sold by the box, saved as the invoice page sends them", async () => {
        const boxed = async (paid: number) => {
          const s = await start(paid);
          const { productId } = await h.prisma.orderItem.findUnique({ where: { id: s.ids[0] } });
          const box = { unitsPerBox: 5, boxes: 2, pieces: 0, unitPrice: 25 };
          const pack = { unitsPerBox: 5, pricePerUnit: 25 };
          await h.prisma.product.update({ where: { id: productId }, data: pack });
          await h.prisma.orderItem.update({ where: { id: s.ids[0] }, data: box });
          await h.prisma.invoiceItem.updateMany({ where: { orderItemId: s.ids[0] }, data: box });
          return s;
        };
        // edit-body.ts: pieces with their boxes and pieces, no order line id
        const page = async (s: World, a: number) => {
          const items = (await s.at(0)).items.map((it: any) => {
            const qty = it.unitsPerBox ? a : Number(it.qty);
            const split = it.unitsPerBox ? { boxes: Math.floor(qty / 5), pieces: qty % 5 } : {};
            const { id, productId, description } = it;
            const [unitPrice, taxRate] = [Number(it.unitPrice), Number(it.taxRate)];
            return { id, productId, description, qty, unitPrice, taxRate, ...split };
          });
          await s.save(0, { discount: 0, shippingFee: 0, items });
        };
        const s = await boxed(55);
        for (const [a, total, paid, credit] of [
          [5, 51, 51, 4],
          [7, 61, 51, 4],
          [6, 56, 51, 4],
          [3, 41, 41, 14],
          [2, 36, 36, 19],
        ]) {
          await page(s, a);
          const bills = [`DRAFT ${total}.00 paid ${paid}.00`];
          expect([a, await s.money()]).toMatchObject([a, { bills, order: total, credit }]);
        }
        const free = await boxed(0);
        await page(free, 2);
        expect((await s.money()).stock).toBe((await free.money()).stock);
      }, 60_000);

      it("only the discount, or only the shipping, changes", async () => {
        const s = await start(55);
        await s.save(0, { discount: 40 });
        const right = { bills: ["DRAFT 36.00 paid 36.00"], order: 36, credit: 19 };
        expect(await s.money()).toMatchObject(right);
        const fee = await start(90, { fee: 20 });
        await fee.save(0, { shippingFee: 0 });
        const less = { bills: ["DRAFT 76.00 paid 76.00"], order: 76, credit: 14 };
        expect(await fee.money()).toMatchObject(less);
      }, 60_000);

      it.each<[string, (s: World) => Promise<unknown>]>([
        ["a check not cleared", (s) => s.paidOn(0, 5, { method: "CHECK", status: "PENDING" })],
        ["credit already applied", (s) => s.paidOn(0, 5, { method: "ADVANCE" })],
        ["money on a driver's run", (s) => s.onRoute()],
        ["a credit memo on the invoice", (s) => s.memo(0, 5)],
        [
          "a walk-in",
          async (s) =>
            h.prisma.customer.update({
              where: { id: (await s.at(0)).customerId },
              data: { isWalkIn: true },
            }),
        ],
        [
          "invoices.correctIssued off",
          async (s) => {
            const { tenantId } = await s.at(0);
            const data = { tenantId, key: "invoices.correctIssued", value: "false" };
            await h.prisma.systemConfig.create({ data });
          },
        ],
      ])(
        "still refused: %s",
        async (_n, first) => {
          const s = await start(55);
          await first(s);
          const before = await s.money();
          await expect(s.typeA({ qty: 2 })).rejects.toMatchObject(BELOW);
          await expect(s.save(0, { discount: 40 })).rejects.toMatchObject(BELOW);
          expect(await s.money()).toEqual(before);
        },
        60_000,
      );

      it("not delivered yet, or gone out: not saved, as before", async () => {
        const open = await start(55, { delivered: false });
        await expect(open.typeA({ qty: 2 })).rejects.toMatchObject({
          response: { code: "INVOICE_SENDS_AFTER_DELIVERY" },
        });
        await expect(open.save(0, { discount: 40 })).rejects.toThrow();
        expect(await open.money()).toMatchObject({ bills: ["DRAFT 76.00 paid 55.00"], credit: 0 });
      }, 60_000);

      it("another draft's discount is not put on one that is paid", async () => {
        const s = await world({ exempt: true, delivered: true, disc: 40, led });
        await s.part(A);
        await s.rest();
        const [, second] = await s.bills();
        const total = Number((await s.at(1)).total);
        await s.paidOn(1, total);
        await s.typeA({ qty: 1 });
        expect((await s.bills())[1]).toBe(second);
        expect((await s.money()).credit).toBe(0);
      }, 60_000);
    },
  );
});
