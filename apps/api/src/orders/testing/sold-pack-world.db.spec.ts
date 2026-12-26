/** A `.db.spec.ts` on purpose: the writer censuses scan production files only, and this one only seeds throwaway tenants. */
jest.mock("../../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({ NotificationsService: jest.fn() }));

import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AuditService } from "../../audit/audit.service";
import { EntitlementsService } from "../../billing/entitlements.service";
import { EncryptionService } from "../../common/encryption.service";
import { IdempotencyService } from "../../common/idempotency.service";
import { describeDb } from "../../common/testing/db-spec";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { NumberingService } from "../../import/numbering.service";
import { buildInvoiceLedHarness } from "../../invoices/correction/testing/invoice-led-db-harness";
import { UpdateFromOrderService } from "../../invoices/update-from-order";
import { OrderTemplatesService } from "../../order-templates/order-templates.service";
import { PrismaService } from "../../prisma/prisma.service";
import { ProductsService } from "../../products/products.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../../returns/inline-returns.service";
import { ReturnUndoService } from "../../returns/return-undo";
import { ReturnsService } from "../../returns/returns.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { SystemConfigService } from "../../system-config/system-config.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

/** One product, one customer: what the product was sold in (`from`), what its pack becomes (`to`). */
export interface Sold {
  from: number | null;
  to: number | null;
  reading?: "piece" | "box";
  price: number;
  tax?: Record<string, unknown>;
}
/** A: a single at 5.00, then a pack of 24. B: a pack of 24 at 36.00, then a single. Tax 0.10 a piece. */
export const A: Sold = { from: null, to: 24, reading: "piece", price: 5 };
export const A_BOXES: Sold = { ...A, reading: "box" };
export const B: Sold = { from: 24, to: null, price: 36 };

/**
 * W-3068: real InvoicesService, OrdersService, OrderTemplatesService and ProductsService over one throwaway `qa-w3068-*`
 * tenant per world. The caller jest.mock()s the three ESM-only chains, as `buildInvoiceLedHarness` asks.
 */
export async function buildSoldPackWorlds(specFile: string) {
  const h = await buildInvoiceLedHarness();
  const p = h.prisma;
  const quiet: any = new Proxy(
    {},
    { get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : async () => undefined) },
  );
  const products: any = Object.assign(new (ProductsService as any)(...Array(20).fill(quiet)), {
    prisma: p,
    featureConfig: { getEffectiveMode: async () => "off" },
    entitlements: { hasFlag: async () => false },
    logger: new Logger("w3068"),
    storage: { presignedUrls: async () => [] },
  });
  const templates: any = new (OrderTemplatesService as any)(
    p,
    h.tenantCtx,
    h.orders,
    { checkAuthorized: async () => ({ blocked: [] }) },
    quiet,
    { get: async () => "0" },
    {
      assertLinesSellable: async () => undefined,
      checkLinesSellable: async () => ({ outcome: "ALLOW", reasons: [] }),
    },
    { read: async () => "off" },
    quiet,
  );
  const uid = () => randomUUID().slice(0, 8);
  const updates = new UpdateFromOrderService(p, h.invoicesService);
  const returnsModule = await Test.createTestingModule({
    providers: [
      CreditNotesService,
      ReturnsService,
      ReturnUndoService,
      RegulatedLedgerService,
      CommissionEngineService,
      AuditService,
      { provide: PrismaService, useValue: p },
      { provide: EntitlementsService, useValue: { hasFlag: async () => false } },
      { provide: RouteFlowGateway, useValue: quiet },
      { provide: NumberingService, useValue: { reserveNext: async () => `CM-${uid()}` } },
    ],
  }).compile();
  const returns = returnsModule.get(ReturnsService);
  const encryption = new EncryptionService({ get: () => undefined } as any);
  const inlineReturns: any = Object.assign(Object.create(InlineReturnsService.prototype), {
    prisma: p,
    gateway: quiet,
    ledger: returnsModule.get(RegulatedLedgerService),
    creditNotes: returnsModule.get(CreditNotesService),
    numbering: returnsModule.get(NumberingService),
    addonService: { hasAddon: async () => true },
    quoteService: new InlineReturnsQuoteService(p, new SystemConfigService(p, encryption)),
    idempotency: new IdempotencyService(),
  });
  const tenants: string[] = [];

  async function world(sold: Sold, invoiceLed = false) {
    const slug = assertTestTenant(`qa-w3068-${uid()}`, specFile);
    const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    if (invoiceLed) h.switchOn.add(tenantId);
    const user = (role: string) => {
      const username = `u-${uid()}`;
      const data = { email: `${username}@example.invalid`, username, role: role as any, tenantId };
      return p.user.create({ data });
    };
    const jwt = (u: { id: string; username: string }, role: string): any => ({
      sub: u.id,
      username: u.username,
      role,
      status: "ACTIVE",
      tenantId,
      tenantSlug: slug,
    });
    const buyerUser = await user("CUSTOMER");
    const admin = jwt(await user("TENANT_ADMIN"), "TENANT_ADMIN");
    const buyer = jwt(buyerUser, "CUSTOMER");
    const customer = await p.customer.create({
      data: { userId: buyerUser.id, businessName: "Acme Corner", contactName: "Tester", tenantId },
    });
    const category = await p.trackedCategory.create({
      data: {
        name: "Deposit",
        taxType: "EXCISE_PER_UNIT",
        rate: 0.1,
        ...sold.tax,
        tenantId,
      } as any,
    });
    const limit = (creditLimit: number) =>
      p.customer.update({ where: { id: customer.id }, data: { creditLimit } });
    const newProduct = (pack: number | null, price: number, trackedCategoryId?: string) =>
      p.product.create({
        data: {
          name: `Acme ${uid()}`,
          unit: "ea",
          pricePerUnit: price,
          currentStock: 1000,
          unitsPerBox: pack,
          trackedCategoryId,
          tenantId,
        },
      });
    const product = await newProduct(sold.from, sold.price, category.id);
    const run = <R>(fn: () => Promise<R>) => h.tenantCtx.run(tenantId, fn);

    const orders = () =>
      p.order.findMany({
        where: { customerId: customer.id, status: { not: "CANCELLED" } },
        include: {
          lineItems: { where: { status: { not: "CANCELLED" } }, orderBy: { createdAt: "asc" } },
        },
        orderBy: { createdAt: "asc" },
      });
    const order = async () => (await orders())[0];
    const line = async () => (await order()).lineItems[0];
    const invoices = () =>
      p.invoice.findMany({
        where: { customerId: customer.id },
        include: { items: { orderBy: { createdAt: "asc" } } },
        orderBy: { createdAt: "asc" },
      });
    const invoice = async () => (await invoices()).find((i) => i.status !== "VOID")!;
    const sum = (rows: any[], f: string) =>
      Math.round(rows.reduce((s, r) => s + Number(r[f] ?? 0), 0) * 100) / 100 + 0; // no -0

    /** Order tax and total, then the live invoice's tax, total and state, then the state report's pieces and tax. */
    async function figures() {
      const o = await order();
      const i = await invoice();
      const ledger = await p.regulatedSalesLedger.findMany({ where: { tenantId } });
      return {
        ...(o && { tax: sum(o.lineItems, "categoryTaxAmount"), total: Number(o.total) }),
        ...(i && {
          invTax: sum(i.items, "categoryTaxAmount"),
          invTotal: Number(i.total),
          state: String(i.status),
        }),
        ...(ledger.length > 0 && {
          pieces: sum(ledger, "unitBasisQty"),
          reported: sum(ledger, "categoryTax"),
        }),
      };
    }
    const ledgerRows = () => p.regulatedSalesLedger.count({ where: { tenantId } });

    const update = async (dto: any, who: any = admin, opts?: any) => {
      const { id } = await order();
      const ack = who === admin && { ackSentRevert: true };
      return run(() => h.orders.updateOrderItems(id, { ...ack, ...dto }, who, opts));
    };
    const edit = async (entry: any) => update({ items: [{ id: (await line()).id, ...entry }] });
    /** The order saved with nothing changed. */
    const plainSave = () => edit({ notes: "x" });

    const createSale = (qty = 1) =>
      run(() =>
        h.orders.createSale(
          { customerId: customer.id, items: [{ productId: product.id, qty }], deliveredNow: false },
          admin,
        ),
      );
    /** A standing order's generated order: the line is a bare quantity. */
    async function generate(qty = 1) {
      const t = await p.orderTemplate.create({
        data: {
          tenantId,
          customerId: customer.id,
          name: `T ${uid()}`,
          daysOfWeek: [1],
          createdByRole: "OPERATOR",
          itemsEditedByRole: "OPERATOR",
          items: { create: [{ tenantId, productId: product.id, qty }] },
        } as any,
      });
      return run(() => templates.generateOrderForUser(t.id, { ...admin, role: "OPERATOR" }));
    }
    const setPack = (to: number | null, packReading?: string, id = product.id) =>
      run(() =>
        products.update(
          id,
          { unitsPerBox: to, ...(packReading && { packReading }) },
          { packPrecondition: "internal", actorId: admin.sub },
        ),
      );
    const repack = () => setPack(sold.to, sold.reading);
    async function deliver() {
      const seq = ["PENDING", "CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED"];
      const { id } = await order();
      for (const status of seq) {
        const now = (await p.order.findUniqueOrThrow({ where: { id } })).status;
        if (seq.indexOf(now) < seq.indexOf(status))
          await run(() => h.orders.changeStatus(id, { status }, admin));
      }
      if (!(await invoice())) await bill();
    }
    const bill = async () => {
      const { id } = await order();
      return run(() => h.invoicesService.createInvoiceFromOrder(id));
    };
    const send = async () => {
      const { id } = await invoice();
      await run(() => h.invoicesService.send(id, { principal: admin } as any));
    };
    async function pay(amount?: number, status = "PAID") {
      const i = await invoice();
      const all = amount == null;
      await p.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: i.id,
          amount: amount ?? i.total,
          method: "CHECK",
          status,
        } as any,
      });
      if (status === "PAID")
        await p.invoice.update({ where: { id: i.id }, data: { status: all ? "PAID" : "PARTIAL" } });
    }
    /** Sold (B by a standing order, A at the counter), delivered and sent. */
    async function sent(qty = 1) {
      await (sold.from ? generate(qty) : createSale(qty));
      await deliver();
      await send();
    }
    async function memo(amount: number, qty = 1) {
      const i = await invoice();
      const cn = await p.creditNote.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceId: i.id,
          creditNoteNumber: `CM-${uid()}`,
          amount,
          status: "ISSUED",
        } as any,
      });
      await p.creditNoteItem.create({
        data: { tenantId, creditNoteId: cn.id, invoiceItemId: i.items[0].id, amount, qty } as any,
      });
    }
    /** One came back, through the Returns page's own steps: a memo of its price and tax. */
    async function goodsBack(role = "TENANT_ADMIN") {
      const items = [{ productId: product.id, qty: 1 }];
      const dto: any = { orderId: (await order()).id, reason: "EXCESS_ORDER", items };
      const r: any = await run(() => returns.create(dto, admin.sub, role as any));
      await run(() => returns.approve(r.id));
      await run(() => returns.receive(r.id, admin.sub, { restock: true } as any));
      await run(() => returns.processRefund(r.id));
    }
    /** What each return credited, the oldest first. */
    async function refunds() {
      const back = await p.return.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } });
      return back.map((r) => Number(r.refundAmount));
    }
    /** What the credit memo form says is left on each invoice line the count comes off, in pieces. */
    async function leftToCredit(pieces: number) {
      const items = [{ productId: product.id, qty: pieces, boxes: 0, pieces }];
      const dto: any = { customerId: customer.id, orderId: (await order()).id, items };
      const { chunks } = await run<any>(() =>
        inlineReturns.quoteService.quote(dto, admin, { memoFields: true }),
      );
      return chunks.map((c: any) => c.leftToCredit).sort((x: number, y: number) => y - x);
    }
    /** Record return (the office, or a driver at the stop), or a credit memo with goods: what it credits, tax included, and what the shelf gets. */
    async function takeBack(
      count: { boxes: number; pieces: number },
      door?: "credit-memo" | "driver",
    ) {
      const shelf = async () =>
        Number((await p.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock);
      const before = await shelf();
      const items = [{ productId: product.id, qty: 1, ...count, restock: true }];
      const stop = door === "driver" ? await atStop() : null;
      const dto: any = {
        customerId: customer.id,
        items,
        returnKey: `rk-${uid()}`,
        orderId: (await order()).id,
        ...(door === "credit-memo" && { resolution: "STORE_CREDIT" }),
        ...(stop && { routeRunStopId: stop.runStop.id }),
      };
      const made: any = await run(() =>
        stop
          ? inlineReturns.capture(dto, stop.driver)
          : inlineReturns.capture(dto, admin, door as "credit-memo" | undefined),
      );
      const { refundAmount } = await p.return.findUniqueOrThrow({ where: { id: made.id } });
      return { credit: Number(refundAmount), shelf: (await shelf()) - before };
    }
    async function voidAndBillAgain() {
      const { id } = await invoice();
      await run(() => h.invoicesService.voidInvoice(id, admin, { reason: "w3068" } as any));
      await bill();
      await send();
    }
    async function bulkPrice(newUnitPrice: number) {
      const i = await invoice();
      const items = i.items.map((it) => ({ itemId: it.id, newUnitPrice }));
      await run(() =>
        h.invoicesService.applyPriceAdjustment(i.id, {
          items,
          scope: "ALL_CUSTOMER_SINCE",
          sinceDate: "2020-01-01",
        } as any),
      );
    }
    /** The invoice's edit page (its lines by id), or the new-invoice form saved again (no ids). */
    async function editInvoice(change: any, withIds = true) {
      const i = await invoice();
      const items = i.items.map((it: any) => ({
        ...(withIds && { id: it.id }),
        productId: it.productId,
        description: it.description,
        qty: Number(it.qty),
        unitPrice: Number(it.unitPrice),
        taxRate: 0,
        discount: 0,
        ...(it.boxes != null && { boxes: it.boxes, pieces: it.pieces }),
        ...change,
      }));
      const expectedUpdatedAt = i.updatedAt.toISOString();
      await run(() =>
        h.invoicesService.update(i.id, { expectedUpdatedAt, reason: "w3068", items } as any, admin),
      );
    }
    /** `qty` of the order's line on an invoice of its own. */
    const billPart = async (qty: number) => {
      const items = [{ orderItemId: (await line()).id, qty }];
      const { id } = await order();
      return run(() => h.invoicesService.createPartialFromOrder(id, { items } as any));
    };
    /** An invoice with no order behind it. */
    const invoiceAlone = (qty = 1) =>
      run(() =>
        h.invoicesService.create({
          customerId: customer.id,
          items: [
            { productId: product.id, description: "Acme", qty, unitPrice: sold.price, taxRate: 0 },
          ],
        } as any),
      );
    /** A stored PENDING order with one plain line, as an earlier sale left it. */
    async function pending(tax: number, qty = 1, line: any = {}) {
      const subtotal = sold.price * qty;
      const o = await p.order.create({
        data: {
          customerId: customer.id,
          status: "PENDING",
          subtotal,
          total: subtotal + tax,
          tenantId,
        },
      });
      await p.orderItem.create({
        data: {
          tenantId,
          orderId: o.id,
          productId: product.id,
          status: "PENDING",
          qty,
          unitPrice: sold.price,
          subtotal,
          trackedCategoryId: category.id,
          categoryTaxType: category.taxType,
          categoryTaxRate: category.rate,
          categoryPriceIncludesTax: false,
          categoryTaxAmount: tax,
          ...line,
        } as any,
      });
      await new Promise((r) => setTimeout(r, 20));
      return o;
    }
    const merge = () => run(() => h.orders.mergeAllPendingForCustomer(customer.id, admin));
    /** A driver on a run, at this customer's stop, with the order. */
    async function atStop() {
      const u = await user("DRIVER");
      const t = { tenantId };
      const driver = await p.driver.create({ data: { userId: u.id, ...t } });
      const route = await p.route.create({ data: { name: uid(), ...t } });
      const stop = await p.routeStop.create({
        data: { ...t, routeId: route.id, stopNumber: 1, customerId: customer.id },
      });
      const routeRun = await p.routeRun.create({
        data: {
          ...t,
          routeId: route.id,
          scheduledDate: new Date(),
          status: "IN_PROGRESS",
          driverId: driver.id,
        },
      });
      const runStop = await p.routeRunStop.create({
        data: {
          ...t,
          routeRunId: routeRun.id,
          routeStopId: stop.id,
          stopNumber: 1,
          customerId: customer.id,
          status: "PENDING",
        },
      });
      const { id } = await order();
      const data = { routeRunId: routeRun.id, routeRunStopId: runStop.id };
      await p.order.update({ where: { id }, data });
      return { driver: jwt(u, "DRIVER"), runStop };
    }
    /** A change approved at the door. */
    async function atDoor(type: "ADD_ITEM" | "CHANGE_QTY", qty: number) {
      const { driver, runStop } = await atStop();
      const t = { tenantId };
      const o = await order();
      await p.order.update({
        where: { id: o.id },
        data: { status: "OUT_FOR_DELIVERY" },
      });
      const adds = type === "ADD_ITEM";
      const orderItemId = o.lineItems[0].id;
      const change = await p.changeRequest.create({
        data: {
          ...t,
          orderId: o.id,
          productId: product.id,
          orderItemId: adds ? null : orderItemId,
          routeRunStopId: runStop.id,
          type,
          requestedByRole: "DRIVER",
          payload: adds ? { productId: product.id, qty } : { orderItemId, newQty: qty, qty },
        } as any,
      });
      return run(() => h.orders.approveChangeRequestAtStop(change.id, driver));
    }
    /** Update from order, previewed and applied. */
    async function updateFromOrder() {
      const i = await invoice();
      const view = await run(() => updates.preview(i.id));
      const choices = Object.fromEntries(view.rows.map((r: any) => [r.key, "USE_ORDER" as const]));
      const pre = await run(() => updates.preview(i.id, choices));
      await run(() =>
        updates.apply(
          i.id,
          {
            choices,
            expectedUpdatedAt: pre.updatedAt,
            expectedNewTotal: pre.newInvoiceTotal!,
            expectedOrderTotal: pre.orderTotalAfter!,
          },
          admin.sub,
        ),
      );
    }
    /** The stored tax of the sale set by hand: a line an earlier version left wrong. */
    async function storeTax(tax: number) {
      const o = await order();
      const total = Number(o.subtotal) + tax;
      const set = { categoryTaxAmount: tax };
      await p.orderItem.updateMany({ where: { orderId: o.id }, data: set });
      await p.order.update({ where: { id: o.id }, data: { total } });
      for (const i of await invoices()) {
        await p.invoiceItem.updateMany({ where: { invoiceId: i.id }, data: set });
        await p.invoice.update({ where: { id: i.id }, data: { total, taxAmount: tax } });
      }
    }
    return {
      p,
      h,
      tenantId,
      sold,
      admin,
      buyer,
      customer,
      product,
      category,
      newProduct,
      run,
      orders,
      order,
      line,
      invoices,
      invoice,
      figures,
      ledgerRows,
      update,
      edit,
      plainSave,
      createSale,
      generate,
      setPack,
      repack,
      deliver,
      bill,
      send,
      pay,
      sent,
      memo,
      goodsBack,
      refunds,
      takeBack,
      leftToCredit,
      limit,
      voidAndBillAgain,
      bulkPrice,
      editInvoice,
      invoiceAlone,
      billPart,
      pending,
      merge,
      atStop,
      atDoor,
      updateFromOrder,
      storeTax,
    };
  }

  async function cleanup() {
    for (const tenantId of tenants) {
      const w = { where: { tenantId } };
      for (const m of [
        "regulatedLedgerParkedReversal",
        "regulatedSalesLedger",
        "auditLog",
        "orderCreditNote",
        "creditNoteItem",
        "creditNote",
        "returnItem",
        "return",
        "systemConfig",
        "stockMovement",
        "deliveryMutation",
        "changeRequest",
        "invoicePayment",
        "advancePayment",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "orderTemplateItem",
        "orderTemplate",
        "routeRunStop",
        "routeRun",
        "routeStop",
        "route",
        "driver",
        "trackedCategory",
        "customer",
        "product",
        "user",
      ])
        await (p as any)[m].deleteMany(w).catch(() => undefined);
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await p.$disconnect();
  }
  return { world, cleanup };
}
export type SoldPackWorld = Awaited<
  ReturnType<Awaited<ReturnType<typeof buildSoldPackWorlds>>["world"]>
>;

// The DB lane collects this file, so it carries one test: the harness is exported, and two specs import it.
describeDb("W-3068 sold-pack harness", () => {
  it("is exported for the sold size tax specs", () => {
    expect(typeof buildSoldPackWorlds).toBe("function");
  });
});
