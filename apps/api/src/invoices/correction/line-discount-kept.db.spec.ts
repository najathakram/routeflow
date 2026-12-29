/** W-3647: every save of a sale keeps each line's own discount, on the invoice and on its order. */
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
import { describeDb } from "../../common/testing/db-spec";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";

const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");
const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-3647: a line keeps its discount", () => {
  let h: any;
  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    h.orders.systemConfig = { get: async () => null, getAll: async () => ({}) };
  }, 120_000);
  afterAll(async () => {
    await h?.prisma.$disconnect();
  });

  /** A: 10 x 20.00. B: 5 x 10.00. The discounts are typed on the delivered DRAFT through the real save, then it is SENT. */
  async function world(
    status: "SENT" | "DRAFT" = "SENT",
    o: { only?: boolean; sale?: object } = {},
  ) {
    const p = h.prisma;
    const slug = assertTestTenant(`qa-w3647-${RUN}-${++seq}`, "line-discount-kept.db.spec.ts");
    const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
    h.switchOn.add(tenantId);
    const user = async (t: string, role: string) =>
      (
        await p.user.create({
          data: { email: `${t}-${slug}@example.invalid`, username: `${t}-${slug}`, role, tenantId },
        })
      ).id;
    const customer = await p.customer.create({
      data: {
        userId: await user("c", "CUSTOMER"),
        businessName: "Acme",
        contactName: "T",
        tenantId,
      },
    });
    const admin: any = {
      sub: await user("a", "TENANT_ADMIN"),
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    const prod = (name: string, pricePerUnit: number) =>
      p.product.create({ data: { name, unit: "ea", pricePerUnit, currentStock: 100, tenantId } });
    const a = await prod("A", 20);
    const b = await prod("B", 10);
    const run = (fn: () => Promise<any>) => h.tenantCtx.run(tenantId, fn);
    await run(() =>
      h.orders.createSale(
        {
          customerId: customer.id,
          deliveredNow: true,
          items: [{ productId: a.id, qty: 10 }, ...(o.only ? [] : [{ productId: b.id, qty: 5 }])],
          ...o.sale,
        },
        admin,
      ),
    );
    const inv = () =>
      p.invoice.findFirstOrThrow({
        where: { tenantId },
        include: { items: { orderBy: { unitPrice: "desc" } } },
      });
    const id = (await inv()).id;
    const body = async (change: (r: any, i: number) => object = () => ({}), header = {}) => {
      const s = await inv();
      return {
        expectedUpdatedAt: s.updatedAt.toISOString(),
        items: s.items.map((r: any) => ({
          id: r.id,
          productId: r.productId,
          description: r.description,
          qty: Number(r.qty),
          unitPrice: Number(r.unitPrice),
          discount: Number(r.discount),
          taxRate: Number(r.taxRate),
          notes: r.notes,
          ...change(r, r.productId === a.id ? 0 : 1),
        })),
        ...header,
      };
    };
    const save = async (c?: any, hd?: any) => {
      const dto = await body(c, hd);
      return run(() => h.invoicesService.update(id, dto, admin));
    };
    const preview = async (c?: any, hd?: any) => {
      const dto = await body(c, hd);
      const r: any = await run(() => h.invoicesService.previewEdit(id, dto, admin));
      return { before: r.totalBefore, after: r.totalAfter, refuse: r.wouldRefuse };
    };
    const show = async () => {
      const s = await inv();
      const o = await p.order.findFirstOrThrow({
        where: { tenantId },
        include: { lineItems: true },
      });
      const line = (r: any) =>
        `${r.productId === a.id ? "A" : "B"} ${Number(r.qty)}x${Number(r.unitPrice)}` +
        `${r.discount != null ? ` disc ${Number(r.discount)}` : ""} = ${Number(r.subtotal)}`;
      return {
        status: s.status,
        total: Number(s.total),
        invoice: s.items.map(line).sort(),
        order: o.lineItems.map(line).sort(),
        orderTotal: Number(o.total),
      };
    };
    await p.invoice.update({ where: { id }, data: { status: "DRAFT" } });
    await save((_r: any, i: number) => ({ discount: i ? 5 : 10 }));
    await p.invoice.update({ where: { id }, data: { status } });
    return { p, a, b, id, tenantId, admin, customer, save, preview, show, run };
  }

  const onA = (change: object) => (_r: any, i: number) => (i ? {} : change);
  const B = "B 5x10 disc 5 = 45";

  describe.each(["SENT", "DRAFT"] as const)("%s sale", (status) => {
    it.each([
      ["T1 price 18.00", { unitPrice: 18 }, "A 10x18 disc 10 = 170", 215],
      ["T3 9 of 10, one came back", { qty: 9 }, "A 9x20 disc 10 = 170", 215],
      ["T4 a note only", { notes: "hello" }, "A 10x20 disc 10 = 190", 235],
      ["T6 price 0.50", { unitPrice: 0.5 }, "A 10x0.5 disc 5 = 0", 45],
    ])(
      "%s",
      async (_name, change: any, line, total) => {
        const w = await world(status);
        let header = {};
        if (change.qty) {
          const li = await w.p.orderItem.findFirstOrThrow({ where: { productId: w.a.id } });
          header = { shippedLines: [{ orderItemId: li.id, answer: "CAME_BACK" }] };
        }
        const seen = await w.preview(onA(change), header);
        expect(seen).toMatchObject({ after: total, refuse: null });
        await w.save(onA(change), header);
        const after = await w.show();
        expect(after).toMatchObject({ total, invoice: [line, B], orderTotal: total });
        expect(after.order).toEqual([line, B].map((l) => l.replace(/ disc \d+/, "")));
      },
      120_000,
    );

    it("T2 price 18.00 and back to 20.00", async () => {
      const w = await world(status);
      await w.save(onA({ unitPrice: 18 }));
      await w.save(onA({ unitPrice: 20 }));
      expect(await w.show()).toMatchObject({
        total: 235,
        invoice: ["A 10x20 disc 10 = 190", B],
        orderTotal: 235,
      });
    }, 120_000);

    it.each([0, 10])(
      "T5 an old row recorded 0, the page sends %s",
      async (discount) => {
        const w = await world(status);
        await w.p.invoiceItem.updateMany({ where: { invoiceId: w.id }, data: { discount: 0 } });
        await w.save(onA({ unitPrice: 18, discount }));
        expect(await w.show()).toMatchObject({ total: 215, invoice: ["A 10x18 disc 10 = 170", B] });
      },
      120_000,
    );

    it("A15 15.00 of goods less 10.00, with 8.00 off the order", async () => {
      const w = await world(status, { only: true, sale: { discountAmount: 8 } });
      const before = await w.show();
      let out: any;
      try {
        await w.save(onA({ unitPrice: 1.5 }));
      } catch (e: any) {
        out = e.response ?? String(e);
      }
      console.log("A15", status, JSON.stringify({ before, out, after: await w.show() }));
    }, 120_000);
  });
});
