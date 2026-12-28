/**
 * W-3149, real Postgres: a product ADDED to a sent sale by a named unit (a Case of 12 at 24.00, 2.00 a piece). One
 * delivered sale of 10 x a $10 product made by the real `createSale`, then edited as the invoice page sends it.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3149-<run>-<n>` tenants approved by `assertTestTenant`;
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
import { ReturnsService } from "../../returns/returns.service";
import { recorderOf } from "../payment-row-writer";
import { IdempotencyService } from "../../common/idempotency.service";
import { describeDb } from "../../common/testing/db-spec";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";
import { InvoiceSaleVoider } from "./void-sale";
import { putBackLines } from "../../orders/put-back";

const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;
let taxRate: string | null = null;

describeDb("W-3149: a unit line added to a sent sale, real Postgres", () => {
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
      "advancePayment",
      "invoiceItem",
      "invoice",
      "orderRevision",
      "orderItem",
      "order",
      "customer",
      "productUnit",
      "product",
      "user",
    ])
      await p[model].deleteMany({ where: { tenantId } });
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    h.orders.systemConfig = {
      get: async (key: string) => (key === "settings.taxRate" ? taxRate : null),
      getAll: async () => ({}),
    };
  }, 120_000);
  beforeEach(() => {
    taxRate = null;
  });
  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  async function sell({ tier = 1 } = {}) {
    const prisma: any = h.prisma;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w3149-${RUN}-${tenantSeq}`, "unit-added.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w3149 ${slug}` } })).id;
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
      data: {
        userId: buyer,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
        pricingTier: tier,
      },
    });
    const plain = await prisma.product.create({
      data: { name: `A ${slug}`, unit: "ea", pricePerUnit: 10, currentStock: 100, tenantId },
    });
    const cased = await prisma.product.create({
      data: {
        name: `C ${slug}`,
        unit: "ea",
        pricePerUnit: 2,
        priceTier2: 1.5,
        currentStock: 100,
        tenantId,
      },
    });
    await prisma.productUnit.create({
      data: {
        tenantId,
        productId: cased.id,
        label: "Case",
        factorToBase: 12,
        price: 24,
        priceTier2: 18,
      },
    });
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
    const newSale = (items: object[]) =>
      inTenant(() =>
        h.orders.createSale(
          { customerId: customer.id, items, deliveredNow: true } as never,
          principal,
        ),
      );
    await newSale([{ productId: plain.id, qty: 10 }]);

    const invoices = () =>
      prisma.invoice.findMany({
        where: { tenantId },
        include: { items: true },
        orderBy: { invoiceNumber: "asc" },
      });
    const [first] = await invoices();
    const invoice = async (id = first.id) => (await invoices()).find((i: any) => i.id === id);
    const order = () =>
      prisma.order.findFirstOrThrow({
        where: { tenantId, invoices: { some: { id: first.id } } },
        include: { lineItems: true },
      });
    const stock = async () =>
      Number((await prisma.product.findUnique({ where: { id: cased.id } })).currentStock);
    /** The invoice as the edit page sends it: every stored line (a unit line by its count), then the added ones. */
    const bodyOf = async (
      added: object[] = [],
      { change = (r: any) => r, keep = (_r: any): boolean => true, header = {} } = {},
    ) => {
      const stored = await invoice();
      return {
        items: [
          ...stored.items.filter(keep).map((r: any) =>
            change({
              id: r.id,
              productId: r.productId,
              description: r.description,
              qty: r.unitLabel ? Number(r.boxes) : Number(r.qty),
              ...(r.unitLabel ? { unitLabel: r.unitLabel } : {}),
              unitPrice: Number(r.unitPrice),
            }),
          ),
          ...added,
        ],
        expectedUpdatedAt: stored.updatedAt.toISOString(),
        ...header,
      } as never;
    };
    const save = (dto: any) => inTenant(() => h.invoicesService.update(first.id, dto, principal));
    const preview = (dto: any) =>
      inTenant(() => h.invoicesService.previewEdit(first.id, dto, principal));
    const money = async () => {
      const i = await invoice();
      return { total: Number(i.total), tax: Number(i.taxAmount), status: i.status };
    };
    const casedRows = async () =>
      (await invoice()).items
        .filter((r: any) => r.productId === cased.id)
        .map((r: any) => ({
          qty: Number(r.qty),
          boxes: r.boxes,
          pieces: r.pieces,
          unitLabel: r.unitLabel,
          unitsPerBox: r.unitsPerBox,
          unitPrice: Number(r.unitPrice),
          subtotal: Number(r.subtotal),
          priceType: r.priceType,
        }));
    const CASES = (qty = 2, more = {}) => ({
      productId: cased.id,
      description: cased.name,
      qty,
      unitLabel: "Case",
      unitPrice: 24,
      ...more,
    });
    return {
      tenantId,
      first,
      cased,
      principal,
      inTenant,
      newSale,
      invoices,
      invoice,
      order,
      stock,
      bodyOf,
      save,
      preview,
      money,
      casedRows,
      CASES,
    };
  }
  type Sale = Awaited<ReturnType<typeof sell>>;

  const pay = (s: Sale, amount: number) =>
    s.inTenant(() =>
      h.invoicesService.recordPayment(s.first.id, { amount, method: "CASH" } as never, {
        by: recorderOf(s.principal, "STAFF"),
      }),
    );

  it("2 Cases: 48.00 on, 24 pieces leave once, invoice and order show 2 Cases; sent twice is stale", async () => {
    const s = await sell();
    const dto = await s.bodyOf([s.CASES()]);
    const p: any = await s.preview(dto);
    expect(p.saleEdit.byAnswer.KEPT).toMatchObject({ wouldRefuse: null, totalAfter: 148 });
    expect(p.stockEffect).toEqual(
      expect.arrayContaining([expect.objectContaining({ productId: s.cased.id, qtyAfter: 24 })]),
    );
    expect(await s.stock()).toBe(100);
    await s.save(dto);
    expect(await s.money()).toEqual({ total: 148, tax: 0, status: "SENT" });
    expect(await s.stock()).toBe(76);
    expect(await s.casedRows()).toEqual([
      expect.objectContaining({
        qty: 24,
        boxes: 2,
        unitLabel: "Case",
        unitsPerBox: 12,
        unitPrice: 24,
        subtotal: 48,
      }),
    ]);
    const order = await s.order();
    expect(Number(order.total)).toBe(148);
    const line = order.lineItems.find((l: any) => l.productId === s.cased.id);
    expect({ qty: Number(line.qty), delivered: Number(line.deliveredQty) }).toEqual({
      qty: 24,
      delivered: 24,
    });
    await expect(s.save(dto)).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
    expect(await s.stock()).toBe(76);
  }, 120_000);

  it.each([
    ["1 Case with 10% tax", "10", 1, 1, {}, { total: 136.4, tax: 12.4 }],
    ["a typed price of 20.00", null, 1, 1, { unitPrice: 20 }, { total: 120, tax: 0 }],
    ["a tier 2 customer", null, 2, 2, { unitPrice: 18 }, { total: 136, tax: 0 }],
  ] as const)(
    "%s: the row New sale stores for the same line",
    async (_n, tax, tier, qty, more, want) => {
      taxRate = tax;
      const s = await sell({ tier });
      await s.save(await s.bodyOf([s.CASES(qty, more)]));
      expect(await s.money()).toMatchObject(want);
      const [added] = await s.casedRows();
      await s.newSale([{ productId: s.cased.id, qty, unitLabel: "Case", ...more }]);
      const other = (
        await (h.prisma as any).invoiceItem.findMany({
          where: { tenantId: s.tenantId, productId: s.cased.id, NOT: { invoiceId: s.first.id } },
        })
      )[0];
      expect(added).toEqual({
        qty: Number(other.qty),
        boxes: other.boxes,
        pieces: other.pieces,
        unitLabel: other.unitLabel,
        unitsPerBox: other.unitsPerBox,
        unitPrice: Number(other.unitPrice),
        subtotal: Number(other.subtotal),
        priceType: other.priceType,
      });
    },
    120_000,
  );

  it("a typed 0.00 is stored and billed as 0.00, and reads back as 0.00", async () => {
    const s = await sell();
    await s.save(await s.bodyOf([s.CASES(1, { unitPrice: 0 })]));
    const stored = {
      qty: 12,
      boxes: 1,
      unitLabel: "Case",
      unitPrice: 0,
      subtotal: 0,
      priceType: "DISCOUNTED",
    };
    expect(await s.casedRows()).toEqual([expect.objectContaining(stored)]);
    expect(await s.money()).toMatchObject({ total: 100 });
    expect(await s.stock()).toBe(88);
    const line = (await s.order()).lineItems.find((l: any) => l.productId === s.cased.id);
    expect(Number(line?.unitPrice)).toBe(0);
    const read: any = await s.inTenant(() => h.invoicesService.findOne(s.first.id, s.principal));
    const row = read.items.find((r: any) => r.productId === s.cased.id);
    expect([Number(row.unitPrice), Number(row.subtotal), Number(row.boxes)]).toEqual([0, 0, 1]);
    // a second plain save of what was read back changes nothing
    await s.save(await s.bodyOf());
    expect(await s.casedRows()).toEqual([expect.objectContaining(stored)]);
    expect(await s.money()).toMatchObject({ total: 100 });
    expect(await s.stock()).toBe(88);
  }, 120_000);

  it("5 pieces (no unit name): 10.00 on, 5 pieces leave", async () => {
    const s = await sell();
    await s.save(
      await s.bodyOf([{ productId: s.cased.id, description: s.cased.name, qty: 5, unitPrice: 2 }]),
    );
    expect(await s.money()).toMatchObject({ total: 110 });
    expect(await s.stock()).toBe(95);
  }, 120_000);

  it("a Case added and another line cut in one save: one question, for the cut line only", async () => {
    const s = await sell();
    const dto: any = await s.bodyOf([s.CASES()], { change: (r: any) => ({ ...r, qty: 8 }) });
    const p: any = await s.preview(dto);
    expect(p.saleEdit.shippedCuts).toHaveLength(1);
    await s.save({
      ...dto,
      shippedLines: [{ orderItemId: p.saleEdit.shippedCuts[0].orderItemId, answer: "KEPT" }],
    } as never);
    expect(await s.money()).toMatchObject({ total: 128 });
    expect(await s.stock()).toBe(76);
  }, 120_000);

  it.each<[string, object]>([
    ["1.5 Cases", { qty: 1.5 }],
    ["0 Cases", { qty: 0 }],
    ["loose pieces beside the count", { pieces: 3 }],
    ["a unit the product no longer has", { unitLabel: "Pallet" }],
  ])(
    "%s: refused by the save and the preview, nothing written",
    async (_n, bad) => {
      const s = await sell();
      const before = await s.invoice();
      const dto = await s.bodyOf([s.CASES(2, bad)]);
      const p: any = await s.preview(dto).catch((e) => e);
      expect(p.saleEdit?.byAnswer.KEPT.wouldRefuse ?? p.status).toBeTruthy();
      await expect(s.save(dto)).rejects.toMatchObject({ status: 400 });
      expect(await s.invoice()).toEqual(before);
      expect(await s.stock()).toBe(100);
    },
    120_000,
  );

  /** Voids the first invoice's sale; every delivered line came back. */
  const voidAll = async (s: Sale) => {
    const voider = new InvoiceSaleVoider(
      h.prisma,
      h.invoicesService,
      h.orders,
      (h.orders as any).featureConfig,
      { emitOrderStatusChanged: jest.fn() } as any,
      new IdempotencyService(),
    );
    const cuts = (await s.order()).lineItems
      .filter((l: any) => Number(l.deliveredQty) > 0)
      .map((l: any) => ({ orderItemId: l.id, answer: "CAME_BACK" }));
    const current = await s.invoice();
    await s.inTenant(() =>
      voider.voidSale(
        s.first.id,
        {
          shippedLines: cuts,
          takeBack: true,
          expectedUpdatedAt: current.updatedAt.toISOString(),
        } as never,
        s.principal,
      ),
    );
  };

  it("then a second plain save, a payment, a removal that came back, and a void all go through", async () => {
    const s = await sell();
    await pay(s, 30);
    await s.save(await s.bodyOf([s.CASES()]));
    expect(await s.money()).toMatchObject({ total: 148, status: "PARTIAL" });
    await s.save(await s.bodyOf([], { header: { notes: "back door" } }));
    await s.save(
      await s.bodyOf([], {
        change: (r: any) => ({ ...r, unitPrice: r.unitLabel ? 23 : r.unitPrice }),
      }),
    );
    expect(await s.money()).toMatchObject({ total: 146 });
    expect(await s.stock()).toBe(76);
    await pay(s, 116);
    expect(await s.money()).toMatchObject({ status: "PAID" });

    const dto: any = await s.bodyOf([], { keep: (r: any) => r.productId !== s.cased.id });
    const p: any = await s.preview(dto);
    expect(p.saleEdit.byAnswer.CAME_BACK.wouldRefuse).toBeNull();
    await s.save({
      ...dto,
      shippedLines: [{ orderItemId: p.saleEdit.shippedCuts[0].orderItemId, answer: "CAME_BACK" }],
    } as never);
    expect(await s.stock()).toBe(100);
    expect(await s.money()).toMatchObject({ total: 100 });
    // added again: its own line, the pieces leave once more
    await s.save(await s.bodyOf([s.CASES(1)]));
    expect(await s.stock()).toBe(88);

    await voidAll(s);
    expect((await s.money()).status).toBe("VOID");
    expect(await s.stock()).toBe(100);
  }, 180_000);

  // W-3151: what a stored line of a sent sale is sold by. Case 12 @ 24.00, Box 6 @ 13.00, piece 2.00; 100.00 of other goods.
  /** A sale whose second line was delivered as 1 Case: 124.00, 88 on the shelf. */
  async function caseSale({ boxed = false, tax = null as string | null } = {}) {
    taxRate = tax;
    const s = await sell();
    const prisma: any = h.prisma;
    await prisma.productUnit.create({
      data: {
        tenantId: s.tenantId,
        productId: s.cased.id,
        label: "Box",
        factorToBase: 6,
        price: 13,
      },
    });
    if (boxed)
      await prisma.product.update({
        where: { id: s.cased.id },
        data: { unitsPerBox: 12, pricePerUnit: 24, unit: "pack" },
      });
    await s.save(await s.bodyOf([s.CASES(1)]));
    return s;
  }
  /** The stored Case (or plain) line of the product, sent as `unit` x `qty`. */
  const sold = (s: Sale, unit: string, qty: number, unitPrice: number, more = {}) =>
    s.bodyOf([], {
      change: (r: any) =>
        r.productId === s.cased.id
          ? { ...r, unitLabel: unit, qty, unitPrice, boxes: undefined, pieces: undefined, ...more }
          : r,
    });
  const answered = async (s: Sale, dto: any, answer: "KEPT" | "CAME_BACK") => {
    const p: any = await s.preview(dto);
    return {
      ...dto,
      shippedLines: p.saleEdit.shippedCuts.map((c: any) => ({
        orderItemId: c.orderItemId,
        answer,
      })),
    } as never;
  };
  const shelfRows = (s: Sale) =>
    (h.prisma as any).stockMovement.count({
      where: { tenantId: s.tenantId, productId: s.cased.id },
    });
  /** Save as previewed, then a second plain save: nothing moves. */
  async function saves(
    s: Sale,
    dto: any,
    want: { total: number; stock: number; line: object },
    answer: "KEPT" | "CAME_BACK" = "KEPT",
  ) {
    const p: any = await s.preview(dto);
    expect(p.saleEdit.byAnswer[answer]).toMatchObject({
      wouldRefuse: null,
      totalAfter: want.total,
    });
    await s.save(dto);
    const read = async () => ({
      total: (await s.money()).total,
      stock: await s.stock(),
      lines: await s.casedRows(),
      order: Number((await s.order()).total),
    });
    const after = await read();
    expect(after).toMatchObject({ total: want.total, stock: want.stock, order: want.total });
    expect(after.lines).toEqual([expect.objectContaining(want.line)]);
    await s.save(await s.bodyOf([], { header: { notes: "back door" } }));
    expect(await read()).toEqual(after);
  }

  it.each<[string, string, number, number, number, object]>([
    ["12 pieces", "", 12, 2, 124, { qty: 12, unitLabel: null }],
    ["2 Boxes", "Box", 2, 13, 126, { qty: 12, boxes: 2, unitLabel: "Box", unitsPerBox: 6 }],
  ])(
    "1 Case to %s: the bill only, no question",
    async (_n, unit, qty, price, total, line) => {
      const s = await caseSale();
      const dto = await sold(s, unit, qty, price);
      expect(((await s.preview(dto)) as any).saleEdit.shippedCuts).toEqual([]);
      const rows = await shelfRows(s);
      await saves(s, dto, { total, stock: 88, line });
      expect(await shelfRows(s)).toBe(rows);
    },
    120_000,
  );

  it.each(["unit", "product"] as const)(
    "W-3286: a sent line changes its %s on the invoice page: the other line keeps its wording",
    async (what) => {
      const s = await caseSale();
      const prisma: any = h.prisma;
      // as if both products were renamed after the send: the stored text is no longer the product's name
      for (const r of (await s.invoice()).items)
        await prisma.invoiceItem.update({
          where: { id: r.id },
          data: { description: r.productId === s.cased.id ? "Cased as sent" : "Plain as sent" },
        });
      const other = await prisma.product.create({
        data: {
          name: "Acme Other",
          unit: "ea",
          pricePerUnit: 10,
          currentStock: 50,
          tenantId: s.tenantId,
        },
      });
      const dto =
        what === "unit"
          ? await sold(s, "Box", 2, 13)
          : await s.bodyOf([], {
              change: (r: any) =>
                r.productId === s.cased.id
                  ? r
                  : { ...r, productId: other.id, description: undefined },
            });
      await s.save(await answered(s, dto, "CAME_BACK"));
      const lines = (await s.invoice()).items.map((r: any) => [r.description, r.unitLabel]).sort();
      expect(lines).toEqual(
        what === "unit"
          ? [
              ["Cased as sent", "Box"],
              ["Plain as sent", null],
            ]
          : [
              ["Acme Other", null],
              ["Cased as sent", "Case"],
            ],
      );
    },
    120_000,
  );

  it("1 Case to 3 Boxes: 39.00, 6 more pieces leave; back to 1 Case; the first save again is stale", async () => {
    const s = await caseSale();
    const dto = await sold(s, "Box", 3, 13);
    await saves(s, dto, {
      total: 139,
      stock: 82,
      line: { qty: 18, boxes: 3, unitLabel: "Box", subtotal: 39 },
    });
    await expect(s.save(dto)).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
    await saves(
      s,
      await answered(s, await sold(s, "Case", 1, 24), "CAME_BACK"),
      { total: 124, stock: 88, line: { qty: 12, unitLabel: "Case", subtotal: 24 } },
      "CAME_BACK",
    );
  }, 120_000);

  it.each<["CAME_BACK" | "KEPT", number]>([
    ["CAME_BACK", 94],
    ["KEPT", 88],
  ])(
    "1 Case to 1 Box, %s: asked, 13.00, shelf %i",
    async (answer, stock) => {
      const s = await caseSale();
      const dto = await sold(s, "Box", 1, 13);
      const before = await s.invoice();
      expect(((await s.preview(dto)) as any).saleEdit.shippedCuts).toEqual([
        expect.objectContaining({ qtyBefore: 12, qtyAfter: 6 }),
      ]);
      await expect(s.save(dto)).rejects.toMatchObject({ status: 409 });
      expect(await s.invoice()).toEqual(before);
      expect(await s.stock()).toBe(88);
      await saves(
        s,
        await answered(s, dto, answer),
        { total: 113, stock, line: { qty: 6, boxes: 1, unitLabel: "Box", subtotal: 13 } },
        answer,
      );
    },
    120_000,
  );

  it("a delivered Case to 6 pieces: came back returns 6; kept is refused and nothing leaves twice", async () => {
    const s = await caseSale();
    const dto = await sold(s, "", 6, 2);
    const before = await s.invoice();
    await expect(s.save(dto)).rejects.toMatchObject({ status: 409 });
    await expect(s.save(await answered(s, dto, "KEPT"))).rejects.toMatchObject({
      response: { code: "UNIT_AWARE_LINE", reason: "UNIT_TO_PIECES", delivered: 12, billed: 6 },
    });
    expect(((await s.preview(dto)) as any).saleEdit.byAnswer.KEPT).toMatchObject({
      wouldRefuse: "UNIT_AWARE_LINE",
      reason: "UNIT_TO_PIECES",
      delivered: 12,
      billed: 6,
    });
    expect(await s.invoice()).toEqual(before);
    expect(await s.stock()).toBe(88);
    await saves(
      s,
      await answered(s, dto, "CAME_BACK"),
      { total: 112, stock: 94, line: { qty: 6, unitLabel: null } },
      "CAME_BACK",
    );
  }, 120_000);

  it("pieces the customer kept: a later unit change never takes them off the shelf again", async () => {
    const s = await caseSale();
    const save = async (unit: string, n: number, price: number, answer: "KEPT" | "CAME_BACK") =>
      s.save(await answered(s, await sold(s, unit, n, price), answer));
    await save("Case", 3, 24, "KEPT");
    await save("Case", 2, 24, "KEPT");
    expect(await s.stock()).toBe(64);
    // 24 pieces billed, 36 held: asked for, with no shelf choice named.
    await expect(save("", 24, 2, "KEPT")).rejects.toMatchObject({
      response: { reason: "UNIT_TO_PIECES", delivered: 36, billed: 24, lineId: undefined },
    });
    for (const [unit, n, price] of [
      ["Box", 5, 13],
      ["Box", 3, 13],
      ["Case", 2, 24],
      ["Box", 3, 13], // Undo
    ] as const) {
      await save(unit, n, price, "KEPT");
      expect([unit, n, await s.stock()]).toEqual([unit, n, 64]);
    }
    await save("Box", 1, 13, "CAME_BACK");
    expect(await s.stock()).toBe(76);
  }, 120_000);

  it("a plain box of 12 to 1 Case and back: no stock row, the shelf stays", async () => {
    const s = await caseSale({ boxed: true });
    await saves(s, await sold(s, "", 12, 24, { boxes: 1, pieces: 0 }), {
      total: 124,
      stock: 88,
      line: { qty: 12, boxes: 1, unitLabel: null },
    });
    const rows = await shelfRows(s);
    await saves(s, await sold(s, "Case", 1, 24), {
      total: 124,
      stock: 88,
      line: { qty: 12, boxes: 1, unitLabel: "Case", unitsPerBox: 12 },
    });
    expect(await shelfRows(s)).toBe(rows);
  }, 120_000);

  it.each<[string, number, string, number, number, object]>([
    ["paid in full", 124, "Box", 1, 13, { total: 113, status: "PAID" }],
    ["part paid", 110, "Box", 2, 13, { total: 126, status: "PARTIAL" }],
  ])(
    "%s, then another unit: the money follows",
    async (_n, paid, unit, qty, price, money) => {
      const s = await caseSale();
      await pay(s, paid);
      const dto: any = await sold(s, unit, qty, price);
      await s.save(await answered(s, dto, "CAME_BACK"));
      expect(await s.money()).toMatchObject(money);
      // the 11.00 paid over is the customer's credit
      const held = await (h.prisma as any).advancePayment.findMany({
        where: { tenantId: s.tenantId },
      });
      expect(held.map((c: any) => Number(c.amount))).toEqual(paid === 124 ? [11] : []);
    },
    120_000,
  );

  it("10% tax: 2 Boxes is 26.00 + 2.60", async () => {
    const s = await caseSale({ tax: "10" });
    await s.save(await sold(s, "Box", 2, 13));
    expect(await s.money()).toMatchObject({ total: 138.6, tax: 12.6 });
    expect(await s.stock()).toBe(88);
  }, 120_000);

  it("the product's Case is 10 now: the sold line still counts 12", async () => {
    const s = await caseSale();
    await (h.prisma as any).productUnit.updateMany({
      where: { tenantId: s.tenantId, label: "Case" },
      data: { factorToBase: 10 },
    });
    await saves(s, await sold(s, "Box", 2, 13), {
      total: 126,
      stock: 88,
      line: { qty: 12, boxes: 2, unitLabel: "Box" },
    });
  }, 120_000);

  it("the order page still refuses a unit change on a delivered line", async () => {
    const s = await caseSale();
    const order = await s.order();
    const line = order.lineItems.find((l: any) => l.productId === s.cased.id)!;
    await expect(
      s.inTenant(() =>
        h.orders.updateOrderItems(
          order.id,
          { items: [{ id: line.id, qty: 2, unitLabel: "Box", correctDelivered: true }] } as never,
          s.principal,
        ),
      ),
    ).rejects.toMatchObject({ response: { code: "LINE_ALREADY_DELIVERED" } });
    expect(await s.stock()).toBe(88);
  }, 120_000);

  it("what the refusal offers saves with the goods kept: another count, another price", async () => {
    const s = await caseSale();
    await s.save(await sold(s, "Case", 2, 24));
    expect(await s.stock()).toBe(76);
    await saves(s, await answered(s, await sold(s, "Case", 1, 24), "KEPT"), {
      total: 124,
      stock: 76,
      line: { qty: 12, boxes: 1, unitLabel: "Case" },
    });
    await saves(s, await sold(s, "Case", 1, 6), {
      total: 106,
      stock: 76,
      line: { qty: 12, unitPrice: 6, unitLabel: "Case" },
    });
  }, 120_000);

  it.each<["CAME_BACK" | "KEPT", number]>([
    ["CAME_BACK", 100],
    ["KEPT", 88],
  ])(
    "another product AND another unit, %s: its own Tray of 4, old shelf %i",
    async (answer, stock) => {
      const s = await caseSale();
      const prisma: any = h.prisma;
      const other = await prisma.product.create({
        data: {
          name: `D ${s.tenantId}`,
          unit: "ea",
          pricePerUnit: 8,
          currentStock: 100,
          tenantId: s.tenantId,
        },
      });
      await prisma.productUnit.create({
        data: {
          tenantId: s.tenantId,
          productId: other.id,
          label: "Tray",
          factorToBase: 4,
          price: 30,
        },
      });
      const dto = await sold(s, "Tray", 1, 30, { productId: other.id });
      await s.save(await answered(s, dto, answer));
      expect((await s.money()).total).toBe(130);
      expect(await s.stock()).toBe(stock);
      expect(
        Number((await prisma.product.findUnique({ where: { id: other.id } })).currentStock),
      ).toBe(96);
      const row = (await s.invoice()).items.find((r: any) => r.productId === other.id);
      expect([Number(row.qty), row.boxes, row.unitLabel, row.unitsPerBox]).toEqual([
        4,
        1,
        "Tray",
        4,
      ]);
    },
    120_000,
  );

  it("6 of the Case already returned: 2 Boxes keeps the pieces; 1 Box is judged like a count cut", async () => {
    const s = await caseSale();
    const returns = h.module.get(ReturnsService);
    const order = await s.order();
    await s.inTenant(async () => {
      const r: any = await returns.create(
        {
          orderId: order.id,
          reason: "EXCESS_ORDER",
          items: [{ productId: s.cased.id, qty: 6 }],
        } as any,
        s.principal.sub,
        "TENANT_ADMIN",
      );
      await returns.approve(r.id);
      await returns.receive(r.id, s.principal.sub, { restock: true });
    });
    expect(await s.stock()).toBe(94);
    // W-3138: beside a flavor of its family the detail names the returned line, also after a save
    const { id: family } = await (h.prisma as any).product.create({
      data: { name: "Cola", unit: "ea", pricePerUnit: 1, tenantId: s.tenantId },
    });
    await (h.prisma as any).product.updateMany({
      where: { tenantId: s.tenantId, NOT: { id: family } },
      data: { parentProductId: family },
    });
    const named = async () => {
      const read: any = await s.inTenant(() => h.invoicesService.findOne(s.first.id, s.principal));
      return read.items
        .filter((l: any) => read.creditedLineIds.includes(l.id))
        .map((l: any) => l.productId);
    };
    expect(await named()).toEqual([s.cased.id]);
    const early: any = await s.preview(await sold(s, "Box", 1, 13));
    console.log("EARLY", JSON.stringify(early.saleEdit.byAnswer.CAME_BACK.wouldRefuse));
    await saves(s, await sold(s, "Box", 2, 13), {
      total: 126,
      stock: 94,
      line: { qty: 12, boxes: 2, unitLabel: "Box" },
    });
    expect(await named()).toEqual([s.cased.id]);
    const before = await s.invoice();
    await expect(s.save(await sold(s, "Box", 1, 13))).rejects.toMatchObject({ status: 409 });
    expect(await s.invoice()).toEqual(before);
    expect(await s.stock()).toBe(94);
  }, 120_000);

  /** The product becomes regulated before its Case goes on the sale. */
  async function regulatedCaseSale() {
    const s = await sell();
    const prisma: any = h.prisma;
    await prisma.productUnit.create({
      data: {
        tenantId: s.tenantId,
        productId: s.cased.id,
        label: "Box",
        factorToBase: 6,
        price: 13,
      },
    });
    const category = await prisma.trackedCategory.create({
      data: {
        tenantId: s.tenantId,
        name: `Excise ${s.tenantId}`,
        taxType: "EXCISE_PER_UNIT",
        rate: 0,
        priceIncludesTax: false,
      },
    });
    await prisma.product.update({
      where: { id: s.cased.id },
      data: { trackedCategoryId: category.id },
    });
    await s.save(await s.bodyOf([s.CASES(1)]));
    return { s, category };
  }
  const ledger = async (s: Sale) =>
    (
      await (h.prisma as any).regulatedSalesLedger.findMany({ where: { tenantId: s.tenantId } })
    ).reduce((n: number, r: any) => n + Number(r.qty), 0);

  it("regulated, 2 Boxes for 1 Case: the ledger's pieces do not move; a filed month refuses", async () => {
    const { s, category } = await regulatedCaseSale();
    const before = await ledger(s);
    const open = await sold(s, "Box", 2, 13);
    await s.save(open);
    expect(await ledger(s)).toBe(before);
    expect(await s.stock()).toBe(88);
    const now = new Date();
    await (h.prisma as any).regulatedFiling.create({
      data: {
        tenantId: s.tenantId,
        trackedCategoryId: category.id,
        reportTemplate: "GENERIC",
        periodKey: now.toISOString().slice(0, 7),
        periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
        periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
        status: "LOCKED",
        lockedAt: now,
        rows: [],
      },
    });
    const filed = await s.invoice();
    await expect(s.save(await sold(s, "Case", 1, 24))).rejects.toMatchObject({
      response: { code: "FILED_PERIOD_LOCKED" },
    });
    expect(await s.invoice()).toEqual(filed);
    expect(await ledger(s)).toBe(before);
  }, 120_000);

  it("a sale on two invoices: another unit is refused, nothing written", async () => {
    const s = await caseSale();
    const first = await s.invoice();
    await (h.prisma as any).invoice.create({
      data: {
        tenantId: s.tenantId,
        invoiceNumber: `${first.invoiceNumber}-2`,
        customerId: first.customerId,
        orderId: first.orderId,
        status: "SENT",
        subtotal: 0,
        total: 0,
        dueDate: first.dueDate,
      },
    });
    const before = await s.invoice();
    await expect(s.save(await sold(s, "Box", 2, 13))).rejects.toMatchObject({
      response: { code: "INVOICE_SALE_HAS_SIBLINGS" },
    });
    expect(await s.invoice()).toEqual(before);
    expect(await s.stock()).toBe(88);
  }, 120_000);

  it("a person who is not an admin: refused, nothing written", async () => {
    const s = await caseSale();
    const prisma: any = h.prisma;
    const u = await prisma.user.create({
      data: {
        email: `op-${s.tenantId}@example.invalid`,
        username: `op-${s.tenantId}`,
        role: "OPERATOR",
        tenantId: s.tenantId,
      },
    });
    const operator = { ...s.principal, sub: u.id, username: u.username, role: "OPERATOR" } as never;
    const asOperator = (dto: any) =>
      s.inTenant(() => h.invoicesService.update(s.first.id, dto, operator));
    const before = await s.invoice();
    // W-3151 adds no door: a sent invoice stays admin-only, the unit's own price or a typed one.
    for (const price of [13, 9])
      await expect(asOperator(await sold(s, "Box", 2, price))).rejects.toMatchObject({
        response: { code: "INVOICE_EDIT_REFUSED", reason: "NOT_ADMIN" },
      });
    expect(await s.invoice()).toEqual(before);
    expect(await s.stock()).toBe(88);
  }, 120_000);

  it("switch off: refused as it always was, nothing written", async () => {
    const s = await caseSale();
    h.switchOn.delete(s.tenantId);
    const before = await s.invoice();
    await expect(s.save(await sold(s, "Box", 2, 13))).rejects.toMatchObject({ status: 400 });
    expect(await s.invoice()).toEqual(before);
    expect(await s.stock()).toBe(88);
  }, 120_000);

  // R-4757 1: a typed price is the new unit's price even when it equals the old unit's.
  it.each<[string, number]>([
    ["the old unit's price", 20],
    ["the new unit's list price", 13],
    ["0.00", 0],
    ["the family parent's price", 15],
  ])(
    "1 Case agreed at 20.00 to 1 Box at %s",
    async (_n, price) => {
      const s = await caseSale();
      const prisma: any = h.prisma;
      const parent = await prisma.product.create({
        data: { name: `F ${s.tenantId}`, unit: "ea", pricePerUnit: 15, tenantId: s.tenantId },
      });
      await prisma.product.update({
        where: { id: s.cased.id },
        data: { parentProductId: parent.id },
      });
      await s.save(await sold(s, "Case", 1, 20));
      const dto = await answered(s, await sold(s, "Box", 1, price), "CAME_BACK");
      const line = { unitLabel: "Box", unitPrice: price, subtotal: price };
      await saves(s, dto, { total: 100 + price, stock: 94, line }, "CAME_BACK");
    },
    120_000,
  );

  it("a pack at 19.20 to 5 Cases at 19.20 bills 96.00", async () => {
    const s = await caseSale({ boxed: true });
    await s.save(await sold(s, "", 12, 19.2, { boxes: 1, pieces: 0 }));
    const line = { unitLabel: "Case", boxes: 5, unitPrice: 19.2, subtotal: 96 };
    await saves(s, await sold(s, "Case", 5, 19.2), { total: 196, stock: 40, line });
  }, 120_000);

  // W-3365: the products whose change the return forms name, after a save that moves goods between lines or units.
  const putBack = (s: Sale) =>
    s.inTenant(async () =>
      putBackLines((h.prisma as any).forTenant(), [(await s.order()).id], s.principal),
    );
  const wentBack = async (s: Sale) => (await putBack(s)).map((l) => l.productId);
  /** The Case line as one the sale itself booked: caseSale adds it by an edit. */
  const booked = (s: Sale) =>
    (h.prisma as any).stockMovement.updateMany({
      where: { tenantId: s.tenantId, productId: s.cased.id, quantity: { lt: 0 } },
      data: { notes: "CREATE" },
    });

  it("W-3365: 10 split into 7 and 3 at another price in one save: nothing came back, nothing is said", async () => {
    const s = await sell();
    const plainId = (await s.invoice()).items[0].productId;
    const shelf = async () =>
      Number(
        (await (h.prisma as any).product.findUniqueOrThrow({ where: { id: plainId } }))
          .currentStock,
      );
    const dto = await s.bodyOf([{ productId: plainId, qty: 3, unitPrice: 8 }], {
      change: (r: any) => ({ ...r, qty: 7 }),
    });
    await s.save(await answered(s, dto, "CAME_BACK"));
    expect((await s.invoice()).items.map((r: any) => Number(r.qty)).sort()).toEqual([3, 7]);
    expect(await shelf()).toBe(90);
    expect(await wentBack(s)).toEqual([]); // wrong value: the product, though the shelf didn't move
  }, 120_000);

  it("W-3365: 2 Cases billed as 1: nothing while the customer kept the other, named when it came back; a line added later: nothing", async () => {
    for (const [answer, shelf, withTheSale, named] of [
      ["KEPT", 76, true, false],
      ["CAME_BACK", 88, true, true],
      ["CAME_BACK", 88, false, false], // the stock log can't tell it from 2 Cases typed for 1 and put right
    ] as const) {
      const s = await caseSale();
      await s.save(await sold(s, "Case", 2, 24));
      if (withTheSale) await booked(s);
      await s.save(await answered(s, await sold(s, "Case", 1, 24), answer));
      expect(await s.stock()).toBe(shelf);
      const lines = await putBack(s);
      expect(lines.map((l) => l.productId)).toEqual(named ? [s.cased.id] : []);
      const oneCase = { unitLabel: "Case", unitsPerBox: 12, boxes: 1, pieces: 0, qty: 12 };
      if (named) expect(lines[0].line).toEqual(oneCase);
    }
  }, 120_000);

  it("W-3365: an old line of 10 boxes without a unit becomes 9 Cases in one save: the change is named", async () => {
    const prisma: any = h.prisma;
    const s = await caseSale({ boxed: true });
    await prisma.product.update({ where: { id: s.cased.id }, data: { currentStock: 1088 } });
    await s.save(await sold(s, "Case", 10, 24));
    // as an old order stored it: the count of boxes, no split and no unit
    const old = { qty: 10, boxes: null, pieces: null, unitLabel: null, unitsPerBox: null };
    const where = { where: { tenantId: s.tenantId, productId: s.cased.id } };
    await prisma.orderItem.updateMany({ ...where, data: { ...old, deliveredQty: 10 } });
    await prisma.invoiceItem.updateMany({ ...where, data: old });
    expect(await s.stock()).toBe(980);
    await booked(s);
    await s.save(await answered(s, await sold(s, "Case", 9, 24), "CAME_BACK"));
    expect(await s.stock()).toBe(992);
    expect(await wentBack(s)).toEqual([s.cased.id]);
    // lowered again and raised by one: a Case went out again, so neither change is surely back; then 10 Cases, all out
    await s.save(await answered(s, await sold(s, "Case", 8, 24), "CAME_BACK"));
    await s.save(await sold(s, "Case", 9, 24));
    expect(await wentBack(s)).toEqual([]);
    await s.save(await sold(s, "Case", 10, 24));
    expect(await s.stock()).toBe(980);
    expect(await wentBack(s)).toEqual([]);
  }, 120_000);

  it("W-3365: a cut, the sale voided and its order reopened: the cut's own time, and once", async () => {
    const s = await sell();
    const dto = await s.bodyOf([], { change: (r: any) => ({ ...r, qty: 7 }) });
    await s.save(await answered(s, dto, "CAME_BACK"));
    const before = await putBack(s);
    expect(before).toHaveLength(1);
    await voidAll(s);
    await s.inTenant(async () => h.orders.reopenOrder((await s.order()).id, s.principal));
    expect(await putBack(s)).toEqual(before);
  }, 120_000);

  // R-4757 2: pieces the customer kept are never taken off the shelf again.
  const SIZE: Record<string, number> = { "": 1, Box: 6, Case: 12 };
  type Step = [string, number, ("KEPT" | "CAME_BACK")?];
  const STARTS: [string, Step[]][] = [
    ["2 Cases", []],
    ["1 Case, 1 Case kept", [["Case", 1, "KEPT"]]],
    ["1 Box, 3 Boxes' worth kept", [["Box", 1, "KEPT"]]],
    ["1 Case after came back", [["Case", 1, "CAME_BACK"]]],
    [
      "12 pieces, 12 kept",
      [
        ["", 24],
        ["", 12, "KEPT"],
      ],
    ],
    [
      "12 pieces after came back",
      [
        ["", 24],
        ["", 12, "CAME_BACK"],
      ],
    ],
  ];
  const TARGETS: Step[] = [
    ...[3, 6, 12, 18, 24, 30].map((n): Step => ["", n]),
    ...[1, 2, 4, 5].map((n): Step => ["Box", n]),
    ...[1, 2, 3].map((n): Step => ["Case", n]),
  ];
  it.each(STARTS)(
    "shelf after %s, every unit up and down",
    async (name, steps) => {
      const bad: string[] = [];
      const table: string[] = [];
      for (const [unit, n] of TARGETS)
        for (const answer of ["KEPT", "CAME_BACK"] as const) {
          const s = await caseSale();
          await s.save(await sold(s, "Case", 2, 24));
          let [billed, out] = [24, 24];
          let from = "Case";
          const move = (u: string, c: number, a?: string) => {
            const p = c * SIZE[u];
            out = p >= billed ? Math.max(out, p) : a === "CAME_BACK" ? out - (billed - p) : out;
            [billed, from] = [p, u];
          };
          const body = (u: string, c: number) =>
            sold(s, u, c, u === "Case" ? 24 : u === "Box" ? 13 : 2);
          for (const [u, c, a] of steps) {
            const dto: any = await body(u, c);
            await s.save(a ? await answered(s, dto, a) : dto);
            move(u, c, a);
          }
          const p = n * SIZE[unit];
          if (answer === "CAME_BACK" && p >= billed) continue; // no question to answer
          const id = `${name} -> ${n} ${unit || "pc"} ${answer}`;
          const before = 100 - (await s.stock());
          expect([id, before]).toEqual([id, out]);
          // back to pieces can't keep what it no longer bills: refused, nothing written
          const refused =
            unit === "" &&
            from !== "" &&
            p < out &&
            (out > billed || p > billed || (p < billed && answer === "KEPT"));
          const dto: any = await body(unit, n);
          const send = p < billed ? await answered(s, dto, answer) : dto;
          const code = await s.save(send).then(
            () => null,
            (e: any) => e?.response?.code ?? e.message,
          );
          if (!refused && !code) move(unit, n, answer);
          const after = 100 - (await s.stock());
          table.push(`${id}: ${before} ${after} ${out}${code ? ` ${code}` : ""}`);
          if (after !== out || !!code !== refused) bad.push(table[table.length - 1]);
          await s.save(await s.bodyOf([], { header: { notes: "again" } }));
          if (100 - (await s.stock()) !== after) bad.push(`${id}: second save moved`);
        }
      process.stdout.write(`${table.join("\n")}\n`);
      expect(bad).toEqual([]);
    },
    900_000,
  );
});
