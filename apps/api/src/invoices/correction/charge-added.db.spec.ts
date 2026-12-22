/**
 * W-2653, real Postgres: a charge (a line with no product) ADDED to an invoice already issued. One delivered sale of
 * 2 x a $10 stock-tracked product at 8% (subtotal 20.00, total 21.60), made by the real `createSale`, then edited as the
 * invoice page sends it.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2653-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { describeDb } from "../../common/testing/db-spec";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;
const CHARGE = { description: "Delivery", qty: 1, unitPrice: 10 };

describeDb("W-2653: a charge added to an issued invoice, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const p: any = h.prisma;
    for (const model of [
      "regulatedSalesLedger",
      "auditLog",
      "creditNoteItem",
      "creditNote",
      "systemConfig",
      "stockMovement",
      "deliveryMutation",
      "invoicePayment",
      "invoiceItem",
      "invoice",
      "orderRevision",
      "orderItem",
      "order",
      "routeRunStop",
      "routeRun",
      "routeStop",
      "route",
      "customer",
      "product",
      "trackedCategory",
      "policyValue",
      "user",
    ])
      // eslint-disable-next-line no-await-in-loop
      await p[model].deleteMany({ where: { tenantId } });
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    h.orders.systemConfig = {
      get: async (key: string) => (key === "settings.taxRate" ? "8" : null),
      getAll: async () => ({}),
    };
  }, 120_000);
  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined); // never masks a test's own result
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** `split`: a second product of a separate-invoice category, so the sale is billed on two invoices. */
  async function sell({ split = false } = {}) {
    const prisma: any = h.prisma;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w2653-${RUN}-${tenantSeq}`, "charge-added.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2653 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    h.switchOn.add(tenantId);
    const user = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role,
            tenantId,
          },
        })
      ).id;
    const buyer = await user("c", "CUSTOMER");
    const admin = await user("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const product = (name: string, more = {}) =>
      prisma.product.create({
        data: { name, unit: "ea", pricePerUnit: 10, currentStock: 100, tenantId, ...more },
      });
    const items = [{ productId: (await product(`A ${slug}`)).id, qty: 2 }];
    if (split) {
      const category = await prisma.trackedCategory.create({
        data: { tenantId, name: `cat-${slug}`, invoiceTreatment: "SEPARATE_INVOICE" },
      });
      items.push({
        productId: (await product(`B ${slug}`, { trackedCategoryId: category.id })).id,
        qty: 1,
      });
    }
    const principal = {
      sub: admin,
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const inTenant = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    await inTenant(() =>
      h.orders.createSale({ customerId: customer.id, items, deliveredNow: true }, principal),
    );

    const invoices = () =>
      prisma.invoice.findMany({
        where: { tenantId },
        include: { items: true },
        orderBy: { invoiceNumber: "asc" },
      });
    const [first, second] = await invoices();
    const byId = async (id: string) => (await invoices()).find((i: any) => i.id === id);
    const order = () =>
      prisma.order.findFirstOrThrow({ where: { tenantId }, include: { lineItems: true } });
    const chargeLines = async () =>
      (await order()).lineItems
        .filter((l: any) => l.productId === null)
        .map((l: any) => ({
          status: l.status,
          qty: Number(l.qty),
          delivered: Number(l.deliveredQty),
        }));
    const stockRows = () => prisma.stockMovement.count({ where: { tenantId } });
    /** The invoice as the edit page sends it: every stored line (changed or left out), then the added ones. */
    const bodyOf = async (
      added: object[],
      invoiceId = first.id,
      keep: (row: any) => boolean = () => true,
    ) => {
      const stored = await byId(invoiceId);
      return {
        items: [
          ...stored.items.filter(keep).map((r: any) => ({
            id: r.id,
            ...(r.productId ? { productId: r.productId } : {}),
            description: r.description,
            qty: Number(r.qty),
            unitPrice: Number(r.unitPrice),
          })),
          ...added,
        ],
        expectedUpdatedAt: stored.updatedAt.toISOString(),
      } as never;
    };
    const save = (dto: never, id = first.id) =>
      inTenant(() => h.invoicesService.update(id, dto, principal));
    const preview = (dto: never, id = first.id) =>
      inTenant(() => h.invoicesService.previewEdit(id, dto, principal));
    const money = async (id = first.id) => {
      const i = await byId(id);
      return { total: Number(i.total), tax: Number(i.taxAmount), status: i.status };
    };
    return {
      tenantId,
      customerId: customer.id,
      first,
      second,
      principal,
      inTenant,
      order,
      chargeLines,
      stockRows,
      bodyOf,
      save,
      preview,
      money,
      byId,
    };
  }

  it("delivered sale: +10.00 plus tax, counted as delivered, no stock row; taken off again, gone", async () => {
    const s = await sell();
    expect(await s.money()).toEqual({ total: 21.6, tax: 1.6, status: "SENT" });
    const stock = await s.stockRows();
    // the order's revision moves with the added charge, so an editor holding the earlier one goes stale
    const revisions = async () =>
      (h.prisma as any).orderRevision.count({ where: { orderId: (await s.order()).id } });
    const before = await revisions();
    const dto = await s.bodyOf([CHARGE]);
    const p: any = await s.preview(dto);
    expect(p.saleEdit.byAnswer.KEPT.totalAfter).toBe(32.4);
    expect(p.saleEdit.shippedCuts).toEqual([]);
    await s.save(dto);
    expect(await revisions()).toBe(before + 1);
    expect(await s.money()).toEqual({ total: 32.4, tax: 2.4, status: "SENT" });
    expect(Number((await s.order()).total)).toBe(32.4);
    expect(await s.chargeLines()).toEqual([{ status: expect.any(String), qty: 1, delivered: 1 }]);
    expect(await s.stockRows()).toBe(stock);
    // the same body sent again: stale, one charge only
    await expect(s.save(dto)).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
    expect(await s.chargeLines()).toHaveLength(1);

    await s.save(await s.bodyOf([], s.first.id, (r) => !!r.productId));
    expect(await s.money()).toEqual({ total: 21.6, tax: 1.6, status: "SENT" });
    expect(await s.chargeLines()).toEqual([expect.objectContaining({ qty: 0, delivered: 0 })]);
    expect(await s.stockRows()).toBe(stock);
  }, 120_000);

  it("a route-delivered sale: the added charge counts as delivered", async () => {
    const s = await sell();
    const prisma: any = h.prisma;
    const { tenantId } = s;
    const route = await prisma.route.create({ data: { tenantId, name: "R" } });
    const stop = await prisma.routeStop.create({
      data: { tenantId, routeId: route.id, customerId: s.customerId, stopNumber: 1 },
    });
    const run = await prisma.routeRun.create({
      data: { tenantId, routeId: route.id, status: "COMPLETED", scheduledDate: new Date() },
    });
    const runStop = await prisma.routeRunStop.create({
      data: { tenantId, routeRunId: run.id, routeStopId: stop.id, stopNumber: 1 },
    });
    await prisma.order.update({
      where: { id: (await s.order()).id },
      data: { routeRunStopId: runStop.id },
    });
    await s.save(await s.bodyOf([{ ...CHARGE, qty: 2 }]));
    expect(await s.chargeLines()).toEqual([expect.objectContaining({ qty: 2, delivered: 2 })]);
  }, 120_000);

  it("a paid invoice: the charge is owed, the invoice reads partial", async () => {
    const s = await sell();
    await (h.prisma as any).invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.first.id,
        amount: "21.60",
        method: "CASH",
        status: "PAID",
      },
    });
    await (h.prisma as any).invoice.update({
      where: { id: s.first.id },
      data: { status: "PAID" },
    });
    await s.save(await s.bodyOf([CHARGE]));
    expect(await s.money()).toEqual({ total: 32.4, tax: 2.4, status: "PARTIAL" });
  }, 120_000);

  it("a credit memo that names no line: the charge is still added", async () => {
    const s = await sell();
    await (h.prisma as any).creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceId: s.first.id,
        creditNoteNumber: `CN-W2653-${RUN}`,
        amount: 5,
        status: "ISSUED",
      },
    });
    await s.save(await s.bodyOf([CHARGE]));
    expect(await s.money()).toMatchObject({ total: 32.4 });
  }, 120_000);

  it("a part-paid invoice: the charge raises what is owed", async () => {
    const s = await sell();
    await (h.prisma as any).invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.first.id,
        amount: "10.00",
        method: "CASH",
        status: "PAID",
      },
    });
    await (h.prisma as any).invoice.update({
      where: { id: s.first.id },
      data: { status: "PARTIAL" },
    });
    await s.save(await s.bodyOf([CHARGE]));
    expect(await s.money()).toEqual({ total: 32.4, tax: 2.4, status: "PARTIAL" });
  }, 120_000);

  it("a products credit memo with no invoice id on it: the charge is still added", async () => {
    const s = await sell();
    const prisma: any = h.prisma;
    const [row] = (await s.byId(s.first.id)).items;
    await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        creditNoteNumber: `CN-W2653P-${RUN}`,
        amount: 10.8,
        status: "ISSUED",
        items: { create: [{ tenantId: s.tenantId, invoiceItemId: row.id, amount: 10, qty: 1 }] },
      },
    });
    await s.save(await s.bodyOf([CHARGE]));
    expect(await s.money()).toMatchObject({ total: 32.4 });
  }, 120_000);

  it("an operator allowed to edit issued invoices, without the price right: refused, nothing written", async () => {
    const s = await sell();
    const prisma: any = h.prisma;
    await prisma.policyValue.create({
      data: {
        tenantId: s.tenantId,
        key: "invoicing.issuedEditBy",
        scopeType: "TENANT",
        value: "admins-and-finance",
        reason: "W-2653 spec",
      },
    });
    const clerk = await prisma.user.create({
      data: {
        email: `o-${s.tenantId}@example.invalid`,
        username: `o-${s.tenantId}`,
        role: "OPERATOR",
        tenantId: s.tenantId,
        deniedPermissionGroups: ["PRICING"],
      },
    });
    const operator = { ...s.principal, sub: clerk.id, role: "OPERATOR" } as JwtPayload;
    const save = async () => {
      const dto = await s.bodyOf([CHARGE]);
      return s.inTenant(() => h.invoicesService.update(s.first.id, dto, operator));
    };
    await expect(save()).rejects.toMatchObject({ status: 403 });
    expect(await s.chargeLines()).toEqual([]);
    expect(await s.money()).toMatchObject({ total: 21.6 });
    // the same person with the price right: saved, so the refusal above was the price right's
    await prisma.user.update({ where: { id: clerk.id }, data: { deniedPermissionGroups: [] } });
    await save();
    expect(await s.money()).toMatchObject({ total: 32.4 });
  }, 120_000);

  it.each<[string, object]>([
    ["a blank name", { description: " " }],
    ["a price of 0", { unitPrice: 0 }],
    ["a quantity of 1.5", { qty: 1.5 }],
  ])(
    "%s: refused by the save and the preview, nothing written",
    async (_n, bad) => {
      const s = await sell();
      const before = await s.byId(s.first.id);
      const dto = await s.bodyOf([{ ...CHARGE, ...bad }]);
      const refused = { response: { code: "INVOICE_SALE_LINE_REFUSED" } };
      await expect(s.preview(dto)).rejects.toMatchObject(refused);
      await expect(s.save(dto)).rejects.toMatchObject(refused);
      expect(await s.byId(s.first.id)).toEqual(before);
      expect(await s.chargeLines()).toEqual([]);
    },
    120_000,
  );

  it("a split sale: the standard invoice takes the charge, the category one says where to add it", async () => {
    const s = await sell({ split: true });
    const onB = (i: any) => i.items.some((r: any) => r.trackedCategoryId);
    const [standard, category] = onB(s.first) ? [s.second, s.first] : [s.first, s.second];
    const before = [await s.money(standard.id), await s.money(category.id)];
    const wrong = await s.bodyOf([CHARGE], category.id);
    const refused = {
      response: {
        code: "INVOICE_SALE_LINE_REFUSED",
        message: `Add this charge on invoice ${standard.invoiceNumber}.`,
      },
    };
    await expect(s.preview(wrong, category.id)).rejects.toMatchObject(refused);
    await expect(s.save(wrong, category.id)).rejects.toMatchObject(refused);
    expect([await s.money(standard.id), await s.money(category.id)]).toEqual(before);

    await s.save(await s.bodyOf([CHARGE], standard.id), standard.id);
    expect((await s.money(standard.id)).total).toBeCloseTo(before[0].total + 10.8, 2);
    expect((await s.money(category.id)).total).toBe(before[1].total);
    expect(await s.chargeLines()).toHaveLength(1);
  }, 120_000);

  it("a sale whose only product has a category takes the charge on its one invoice", async () => {
    const s = await sell({ split: true });
    const prisma: any = h.prisma;
    const onB = (i: any) => i.items.some((r: any) => r.trackedCategoryId);
    const [standard, category] = onB(s.first) ? [s.second, s.first] : [s.first, s.second];
    // the standard half taken away: one live invoice, every product on it in a category
    await prisma.orderItem.updateMany({
      where: { id: { in: standard.items.map((r: any) => r.orderItemId) } },
      data: { status: "CANCELLED", invoicedQty: 0, qty: 0, deliveredQty: 0 },
    });
    await prisma.invoice.update({ where: { id: standard.id }, data: { status: "VOID" } });
    await s.save(await s.bodyOf([CHARGE], category.id), category.id);
    expect((await s.byId(category.id)).items.map((r: any) => r.description)).toContain("Delivery");
  }, 120_000);
});
