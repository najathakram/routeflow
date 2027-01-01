/**
 * VU-4a / B1218 (lead ruling D3) — a DRAFT invoice PATCH accepts unit lines through the SAME two
 * calls create() uses (`resolveLineUnits` -> `buildInvoiceUnitLine`). A SENT invoice, or a draft
 * linked to an order (the back-sync would write the unit onto the order line), stays refused with
 * the unchanged 400. Dedicated file: invoices.service.spec.ts sits at its size-ratchet ceiling.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: class InvoicePdfService {} }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { operatorWithRights } from "../common/testing/operator-with-rights";
import { Test } from "@nestjs/testing";
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { computeLineSubtotal } from "@routeflow/pricing";
import { InvoicesService } from "./invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { storedInvoiceHeader } from "../testing/stored-invoice-header";

/** Any collaborator method resolves undefined; `then`/symbols stay undefined (a thenable mock hangs `await`). */
const autoMock = () =>
  new Proxy({} as Record<string | symbol, jest.Mock>, {
    get: (t, k) =>
      k === "then" || typeof k === "symbol"
        ? undefined
        : (t[k] ??= jest.fn().mockResolvedValue(undefined)),
  });

const REFUSAL = "Selling by a unit can't be set on an invoice edit yet.";

describe("InvoicesService.update — a DRAFT invoice edit sells a line by a unit (VU-4a, D3)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let hasFlag: jest.Mock;
  const scopedUnits = { findMany: jest.fn() };

  // A 24-piece box; a Case of 12 pieces at 24.00.
  const PRODUCT = {
    id: "p1",
    unit: "Box",
    unitsPerBox: 24,
    trackedCategoryId: null as string | null,
    trackedSubcategoryId: null as string | null,
  };
  const ladder = [
    {
      productId: "p1",
      label: "Case",
      factorToBase: 12,
      price: "24.00",
      priceTier2: null,
      priceTier3: null,
      priceTier4: null,
      priceTier5: null,
      sortOrder: 0,
    },
  ];
  const draft = (over: Record<string, unknown> = {}) => ({
    id: "inv-1",
    orderId: null,
    deliveryBatchId: null,
    customerId: "cust-1",
    invoiceNumber: "INV-2026-0099",
    status: InvoiceStatus.DRAFT,
    subtotal: 0,
    taxAmount: 0,
    discount: 0,
    shippingFee: 0,
    total: 0,
    notes: null,
    terms: null,
    dueDate: null,
    issueDate: new Date(),
    items: [],
    ...over,
  });
  const caseLine = (over: Record<string, unknown> = {}) => ({
    description: "Widget",
    productId: "p1",
    qty: 3,
    unitPrice: 24,
    unitLabel: "Case",
    ...over,
  });
  /** A stored Case row: 3 Cases x 12 pcs @ 24.00. */
  const storedCase = (over: Record<string, unknown> = {}) => ({
    id: "row-1",
    invoiceId: "inv-1",
    productId: "p1",
    description: "Widget",
    qty: 36,
    boxes: 3,
    pieces: 0,
    unitsPerBox: 12,
    unitLabel: "Case",
    unitPrice: 24,
    discount: 0,
    taxRate: 0,
    subtotal: 72,
    categoryTaxAmount: 0,
    promoFreeUnits: null,
    orderItemId: null,
    notes: null,
    ...over,
  });
  const OPERATOR = { sub: "user-1", role: "OPERATOR" };
  const update = (items: unknown[], dto: Record<string, unknown> = {}) =>
    service.update("inv-1", { items, ...dto } as never);
  const written = () => prisma.invoice.update.mock.calls[0][0].data.items.create as any[];

  beforeEach(async () => {
    prisma = createMockPrisma();
    operatorWithRights(prisma, OPERATOR);
    hasFlag = jest.fn(async (_t: string, flag: string) => flag === "flag.units_v1");
    const module = await Test.createTestingModule({ providers: [InvoicesService] })
      .useMocker((token) => {
        if (token === PrismaService) return prisma;
        if (token === EntitlementsService) return { hasFlag };
        if (token === EntitlementAuthority) return { can: hasFlag };
        return autoMock();
      })
      .compile();
    service = module.get(InvoicesService);
    prisma.invoice.findUnique.mockResolvedValue(draft());
    prisma.invoice.findFirst.mockResolvedValue({ items: [] }); // the units guard reads the parent
    prisma.invoice.update.mockResolvedValue(draft());
    prisma.invoice.create.mockResolvedValue({ id: "inv-1", items: [], customer: {}, payments: [] });
    prisma.invoiceItem.findMany.mockResolvedValue([]);
    prisma.customer.findUnique.mockResolvedValue({
      id: "cust-1",
      isTaxExempt: false,
      deletedAt: null,
    });
    prisma.customer.findFirst.mockResolvedValue({ isTaxExempt: false });
    prisma.product.findMany.mockResolvedValue([PRODUCT]);
    scopedUnits.findMany.mockReset().mockResolvedValue(ladder);
    // The in-lock restriction re-check reads the ladder through the TX (M1): the same tenant ladder.
    (prisma.productUnit.findMany as jest.Mock).mockImplementation((args: unknown) =>
      scopedUnits.findMany(args),
    );
    (prisma.forTenant as jest.Mock).mockReturnValue({
      ...(prisma.forTenant as jest.Mock)(),
      productUnit: scopedUnits,
    });
  });

  it("A1: a DRAFT (no order) PATCH adds Case x3 @24.00 and stores EXACTLY what create() stores for the same payload", async () => {
    await update([caseLine()]);
    const [row] = written();
    expect(row).toMatchObject({
      unitLabel: "Case",
      boxes: 3,
      pieces: 0,
      qty: 36,
      unitsPerBox: 12,
      unitPrice: 24,
      subtotal: 72,
    });
    // same fake DB, same payload through create(): field for field
    await service.create({ customerId: "cust-1", items: [caseLine()] } as never);
    const created = prisma.invoice.create.mock.calls[0][0].data.items.create[0];
    expect(row).toEqual({ ...created, lineDiscount: null }); // W-3647: no order line; a new row is null too
    expect(prisma.invoice.update.mock.calls[0][0].data.subtotal).toBe(72);
  });

  it("A2: an unknown unit is the same 400 UNIT_NOT_OFFERED create() throws", async () => {
    const bad = caseLine({ unitLabel: "Bogus" });
    const fromCreate = await service
      .create({ customerId: "cust-1", items: [bad] } as never)
      .catch((e) => e);
    const fromUpdate = await update([bad]).catch((e) => e);
    expect(fromCreate).toBeInstanceOf(BadRequestException);
    expect(fromUpdate).toBeInstanceOf(BadRequestException);
    expect(fromUpdate.getResponse()).toEqual(fromCreate.getResponse());
    expect(fromUpdate.getResponse().code).toBe("UNIT_NOT_OFFERED");
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it("A3: a SENT invoice + a unit line keeps the exact unchanged 400; SENT without a unit is refused NOT_ADMIN for a non-admin", async () => {
    prisma.invoice.findUnique.mockResolvedValue(draft({ status: InvoiceStatus.SENT }));
    await expect(update([caseLine()])).rejects.toThrow(REFUSAL);
    // SA-1508: a sent invoice is no longer "Only DRAFT"; a caller who is not an admin of the tenant is NOT_ADMIN (409)
    await expect(update([{ ...caseLine(), unitLabel: undefined, qty: 1 }])).rejects.toMatchObject({
      response: { code: "INVOICE_EDIT_REFUSED", reason: "NOT_ADMIN" },
    });
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it("A4: an order-linked DRAFT + a unit line is the same 400 (the back-sync would write the unit onto the order)", async () => {
    prisma.invoice.findUnique.mockResolvedValue(draft({ orderId: "ord-1" }));
    await expect(update([caseLine()])).rejects.toThrow(REFUSAL);
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it("A4: an order-linked draft that already holds a unit row is still refused by the rewrite guard; an unreadable parent still fails closed", async () => {
    // deliveryBatchId set: the "mirrors an order" lock is not what this test is about
    prisma.invoice.findUnique.mockResolvedValue(
      draft({ orderId: "ord-1", deliveryBatchId: "b-1" }),
    );
    prisma.invoice.findFirst.mockResolvedValue({ items: [{ unitLabel: "Case" }] });
    prisma.order.findFirst.mockResolvedValue({ lineItems: [] });
    await expect(
      update([{ productId: "p1", description: "W", qty: 1, unitPrice: 5 }]),
    ).rejects.toBeInstanceOf(ConflictException);
    prisma.invoice.findFirst.mockResolvedValue(null);
    await expect(
      update([{ productId: "p1", description: "W", qty: 1, unitPrice: 5 }]),
    ).rejects.toMatchObject({ response: { code: "UNIT_AWARE_LINE_UNVERIFIABLE" } });
  });

  it("A4: an order-LESS draft that already holds a unit row may be edited (the stored Case row is kept verbatim)", async () => {
    prisma.invoice.findFirst.mockResolvedValue({ items: [{ unitLabel: "Case" }] });
    prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
    await update([caseLine({ id: "row-1" })], { notes: "n" });
    expect(prisma.invoice.update).toHaveBeenCalled();
    expect(written()).toEqual([]); // no create: the row stays in place
  });

  it("A5: a stored Case row re-sent as Box (2 boxes + 3 pcs) becomes a PACK line at the LIVE pack, prorated; the Case label is cleared", async () => {
    prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
    await update([
      {
        id: "row-1",
        productId: "p1",
        description: "Widget",
        unitLabel: null,
        qty: 51,
        boxes: 2,
        pieces: 3,
        unitPrice: 48,
      },
    ]);
    const patch = prisma.invoiceItem.update.mock.calls[0][0];
    expect(patch.where).toEqual({ id: "row-1" });
    expect(patch.data).toMatchObject({
      unitLabel: null,
      unitsPerBox: 24,
      boxes: 2,
      pieces: 3,
      qty: 51,
      subtotal: computeLineSubtotal({
        unitPrice: 48,
        qty: 51,
        boxes: 2,
        pieces: 3,
        unitsPerBox: 24,
      }),
    });
  });

  it("A5 (reverse): a stored pack row re-sent as Case x3 becomes a unit line in place", async () => {
    prisma.invoiceItem.findMany.mockResolvedValue([
      storedCase({
        unitLabel: null,
        unitsPerBox: 24,
        boxes: 2,
        pieces: 3,
        qty: 51,
        unitPrice: 48,
        subtotal: 98,
      }),
    ]);
    await update([caseLine({ id: "row-1" })]);
    const patch = prisma.invoiceItem.update.mock.calls[0][0];
    expect(patch.data).toMatchObject({
      unitLabel: "Case",
      boxes: 3,
      pieces: 0,
      qty: 36,
      unitsPerBox: 12,
      unitPrice: 24,
      subtotal: 72,
    });
  });

  it("A6: a unit row re-sent verbatim is untouched: no row write, totals unchanged", async () => {
    prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
    await update([caseLine({ id: "row-1" })]);
    expect(prisma.invoiceItem.update).not.toHaveBeenCalled();
    expect(prisma.invoiceItem.deleteMany.mock.calls[0][0].where.id).toEqual({ notIn: ["row-1"] });
    expect(prisma.invoice.update.mock.calls[0][0].data.subtotal).toBe(72);
  });

  it("A6 (factor 1, row 457): a factor-1 unit row re-sent verbatim is untouched, never a churned re-write", async () => {
    // a factor-1 level ("Each" = 1 piece): create() stores it with boxes NULL, the count in qty
    const each = { ...ladder[0], label: "Each", factorToBase: 1, price: "2.00" };
    scopedUnits.findMany.mockResolvedValue([...ladder, each]);
    const eachLine = (over: Record<string, unknown> = {}) =>
      caseLine({ unitLabel: "Each", qty: 5, unitPrice: 2, ...over });
    await service.create({ customerId: "cust-1", items: [eachLine()] } as never);
    const stored = { ...prisma.invoice.create.mock.calls[0][0].data.items.create[0], id: "row-e" };
    expect(stored.boxes ?? null).toBeNull();
    prisma.invoiceItem.findMany.mockResolvedValue([stored]);
    await update([eachLine({ id: "row-e" })]);
    expect(prisma.invoiceItem.update).not.toHaveBeenCalled();
    expect(prisma.invoiceItem.deleteMany.mock.calls[0][0].where.id).toEqual({ notIn: ["row-e"] });
  });

  it("A6 (id-less): the cached-client fallback matches a stored Case row on its unit too, never a pack row", async () => {
    prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
    await update([caseLine()]);
    expect(prisma.invoiceItem.update).not.toHaveBeenCalled();
    expect(written()).toEqual([]);
  });

  it("A7: unit line + line discount + taxable + invoice discount == create() of the same payload; an over-discount is still refused", async () => {
    const item = caseLine({ discount: 5, taxRate: 0.1 });
    await update([item], { discount: 2 });
    const u = prisma.invoice.update.mock.calls[0][0].data;
    await service.create({ customerId: "cust-1", items: [item], discount: 2 } as never);
    const c = prisma.invoice.create.mock.calls[0][0].data;
    expect(u.items.create[0]).toEqual({ ...c.items.create[0], lineDiscount: null });
    expect({ s: u.subtotal, t: u.taxAmount, total: u.total }).toEqual({
      s: c.subtotal,
      t: c.taxAmount,
      total: c.total,
    });
    expect(u.subtotal).toBe(67);
    prisma.invoice.update.mockClear();
    await expect(update([caseLine({ discount: 500 })])).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it("A8: flag off is refused like create() (403), nothing written", async () => {
    hasFlag.mockResolvedValue(false);
    await expect(update([caseLine()])).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it("A8: a product with no ladder row for the label is UNIT_NOT_OFFERED like create()", async () => {
    scopedUnits.findMany.mockResolvedValue([]);
    await expect(update([caseLine()])).rejects.toMatchObject({
      response: { code: "UNIT_NOT_OFFERED" },
    });
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it("A9: a regulated per-unit levy on a unit line uses the BASE piece count (qty), same as create()", async () => {
    prisma.product.findMany.mockResolvedValue([{ ...PRODUCT, trackedCategoryId: "cat-1" }]);
    prisma.trackedCategory.findMany.mockResolvedValue([
      { id: "cat-1", taxType: "EXCISE_PER_UNIT", rate: 0.5, priceIncludesTax: false },
    ]);
    await update([caseLine()]);
    const [row] = written();
    expect(row.categoryTaxAmount).toBe(18); // 0.50 x 36 pieces, never x 3 Cases
    await service.create({ customerId: "cust-1", items: [caseLine()] } as never);
    const created = prisma.invoice.create.mock.calls[0][0].data.items.create[0];
    expect(row).toEqual({ ...created, lineDiscount: null });
  });

  describe("M2 (B297 PR3 R3): a CHANGED unit row keeps its own levy snapshot, like a pack row", () => {
    beforeEach(() => {
      prisma.product.findMany.mockResolvedValue([{ ...PRODUCT, trackedCategoryId: "cat-1" }]);
      // the category's rate was raised 0.50 -> 0.70 after the draft was saved
      prisma.trackedCategory.findMany.mockResolvedValue([
        { id: "cat-1", taxType: "EXCISE_PER_UNIT", rate: 0.7, priceIncludesTax: false },
      ]);
    });
    const patched = () => prisma.invoiceItem.update.mock.calls[0][0].data;

    it("3 -> 5 Cases on a row sold at 0.50 re-prices at ITS 0.50 (60 pcs = 30.00), never the live 0.70", async () => {
      const stored = storedCase({
        trackedCategoryId: "cat-1",
        categoryTaxType: "EXCISE_PER_UNIT",
        categoryTaxRate: 0.5,
        categoryPriceIncludesTax: false,
        categoryTaxAmount: 18,
      });
      prisma.invoiceItem.findMany.mockResolvedValue([stored]);
      prisma.invoice.findUnique.mockResolvedValue(draft(storedInvoiceHeader([stored])));
      await update([caseLine({ id: "row-1", qty: 5 })]);
      expect(patched()).toMatchObject({
        qty: 60,
        categoryTaxAmount: 30,
        trackedCategoryId: "cat-1",
      });
      expect(Number(patched().categoryTaxRate)).toBe(0.5);
    });

    it("a kept unit row SOLD uncategorised stays category-less at its stored levy (row 338)", async () => {
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase({ trackedCategoryId: null })]);
      await update([caseLine({ id: "row-1", qty: 5 })]);
      expect(patched()).toMatchObject({ qty: 60, trackedCategoryId: null, categoryTaxAmount: 0 });
    });
  });

  describe("factor snapshot: the ladder Case factor changes 12 -> 10 after the draft was saved", () => {
    beforeEach(() => {
      scopedUnits.findMany.mockResolvedValue([{ ...ladder[0], factorToBase: 10 }]);
    });

    it("(a) an edited count on the existing Case row keeps ITS factor 12 (the order path's rule 2)", async () => {
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      await update([caseLine({ id: "row-1", qty: 5 })]);
      expect(prisma.invoiceItem.update.mock.calls[0][0].data).toMatchObject({
        unitLabel: "Case",
        unitsPerBox: 12,
        boxes: 5,
        qty: 60,
        subtotal: 120,
      });
    });

    it("(b) a newly added Case line uses the live ladder factor 10", async () => {
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      await update([caseLine({ id: "row-1" }), caseLine({ qty: 2 })]);
      expect(prisma.invoiceItem.update).not.toHaveBeenCalled(); // row-1 untouched
      expect(written()[0]).toMatchObject({ unitsPerBox: 10, boxes: 2, qty: 20, subtotal: 48 });
    });

    it("(c) a pack row re-sent as Case uses the live factor 10", async () => {
      prisma.invoiceItem.findMany.mockResolvedValue([
        storedCase({ unitLabel: null, unitsPerBox: 24, boxes: 2, pieces: 3, qty: 51 }),
      ]);
      await update([caseLine({ id: "row-1" })]);
      expect(prisma.invoiceItem.update.mock.calls[0][0].data).toMatchObject({
        unitLabel: "Case",
        unitsPerBox: 10,
        boxes: 3,
        qty: 30,
      });
    });

    it("(d) a changed price on the held Case row is judged against the row's own price, factor 12 kept", async () => {
      scopedUnits.findMany.mockResolvedValue([{ ...ladder[0], factorToBase: 10, price: "30.00" }]);
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      await service.update(
        "inv-1",
        {
          items: [
            caseLine({ id: "row-1", unitPrice: 22, overrideReason: "damaged outer cartons" }),
          ],
        } as never,
        OPERATOR as never,
      );
      expect(prisma.invoiceItem.update.mock.calls[0][0].data).toMatchObject({
        unitsPerBox: 12,
        unitPrice: 22,
        priceType: "DISCOUNTED",
        originalPrice: 24,
      });
    });

    it("(d-) the same held-Case price change by an actor with no role is PRICE_EDIT_NOT_PERMITTED, nothing written", async () => {
      scopedUnits.findMany.mockResolvedValue([{ ...ladder[0], factorToBase: 10, price: "30.00" }]);
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      const call = service.update(
        "inv-1",
        {
          items: [
            caseLine({ id: "row-1", unitPrice: 22, overrideReason: "damaged outer cartons" }),
          ],
        } as never,
        { sub: "user-1" } as never,
      );
      await expect(call).rejects.toBeInstanceOf(ForbiddenException);
      await expect(call).rejects.toMatchObject({
        response: { code: "PRICE_EDIT_NOT_PERMITTED" },
      });
      expect(prisma.invoiceItem.update).not.toHaveBeenCalled();
    });
  });

  describe("held level gone: the Case level was removed after the draft was saved (R-1)", () => {
    beforeEach(() => {
      scopedUnits.findMany.mockResolvedValue([]);
    });

    it("a changed price on the held Case row is judged on the row's own snapshot, not refused", async () => {
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      await service.update(
        "inv-1",
        {
          items: [
            caseLine({ id: "row-1", unitPrice: 22, overrideReason: "damaged outer cartons" }),
          ],
        } as never,
        OPERATOR as never,
      );
      expect(prisma.invoiceItem.update.mock.calls[0][0].data).toMatchObject({
        unitLabel: "Case",
        unitsPerBox: 12,
        unitPrice: 22,
        priceType: "DISCOUNTED",
        originalPrice: 24,
      });
    });
  });

  describe("leaving a unit is judged on the RESOLVED unit, and an absent label keeps it (SA-070)", () => {
    const resent = (over: Record<string, unknown>) => ({
      id: "row-1",
      productId: "p1",
      description: "Widget",
      qty: 1,
      unitPrice: 48,
      ...over,
    });
    const patched = () => prisma.invoiceItem.update.mock.calls[0][0].data;

    it("an explicit pack label ('Box') on a Case row is a PACK line at the LIVE 24-pack: 48.00, no unitLabel, never the old factor 12", async () => {
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      await update([resent({ unitLabel: "Box" })]);
      expect(patched()).toMatchObject({ unitLabel: null, unitsPerBox: 24, boxes: 1, subtotal: 48 });
    });

    it("'Piece' on a product with no pack (upb <= 1) leaves the Case: a plain loose line", async () => {
      prisma.product.findMany.mockResolvedValue([{ ...PRODUCT, unitsPerBox: 1 }]);
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      await update([resent({ unitLabel: "Piece", qty: 3, unitPrice: 5 })]);
      expect(patched()).toMatchObject({ unitLabel: null, qty: 3, subtotal: 15 });
      expect(patched().unitsPerBox ?? null).toBeNull();
    });

    it("an ABSENT unitLabel on an id-matched Case row keeps the unit (the count is a count of Cases, the stored factor 12)", async () => {
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      await update([resent({ qty: 5, unitPrice: 24 })]);
      expect(patched()).toMatchObject({
        unitLabel: "Case",
        unitsPerBox: 12,
        boxes: 5,
        qty: 60,
        subtotal: 120,
      });
    });

    it.each([[null], [""]])(
      "an explicit %p unitLabel leaves the unit for the pack (live 24-pack)",
      async (label) => {
        prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
        await update([resent({ unitLabel: label })]);
        expect(patched()).toMatchObject({
          unitLabel: null,
          unitsPerBox: 24,
          boxes: 1,
          subtotal: 48,
        });
      },
    );
  });

  it("a factor-1 Piece row left for the pack with a bare count is PIECES (30 pcs = 1 Box + 6), never 30 Boxes", async () => {
    prisma.invoiceItem.findMany.mockResolvedValue([
      storedCase({
        qty: 5,
        boxes: 5,
        unitsPerBox: 1,
        unitLabel: "Piece",
        unitPrice: 2,
        subtotal: 10,
      }),
    ]);
    await update([
      {
        id: "row-1",
        productId: "p1",
        description: "Widget",
        qty: 30,
        unitPrice: 48,
        unitLabel: null,
      },
    ]);
    expect(prisma.invoiceItem.update.mock.calls[0][0].data).toMatchObject({
      unitLabel: null,
      unitsPerBox: 24,
      qty: 30,
      boxes: 1,
      pieces: 6,
      subtotal: 60, // 48 + 6 x 2.00, never 30 x 48
    });
  });

  it("a Piece row left for the pack with fewer pieces than a box (5) is 0 Box + 5 pcs, not refused", async () => {
    prisma.invoiceItem.findMany.mockResolvedValue([
      storedCase({
        qty: 5,
        boxes: 5,
        unitsPerBox: 1,
        unitLabel: "Piece",
        unitPrice: 2,
        subtotal: 10,
      }),
    ]);
    await update([
      { id: "row-1", productId: "p1", description: "Widget", qty: 5, unitPrice: 48, unitLabel: "" },
    ]);
    expect(prisma.invoiceItem.update.mock.calls[0][0].data).toMatchObject({
      unitLabel: null,
      unitsPerBox: 24,
      qty: 5,
      boxes: 0,
      pieces: 5,
      subtotal: 10,
    });
  });

  describe("inheritHeldUnit both ways (SA-070): the flag gates a NEW unit, never a held one", () => {
    beforeEach(() => hasFlag.mockImplementation(async () => false)); // flag.units_v1 OFF

    it("flag off: an existing Case row stays editable with its label ABSENT (count of Cases, stored factor 12)", async () => {
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      await update([
        { id: "row-1", productId: "p1", description: "Widget", qty: 5, unitPrice: 24 },
      ]);
      expect(prisma.invoiceItem.update.mock.calls[0][0].data).toMatchObject({
        unitLabel: "Case",
        unitsPerBox: 12,
        boxes: 5,
        qty: 60,
        subtotal: 120,
      });
    });

    it("flag off: naming a unit label (a NEW unit line) is refused 403, nothing written", async () => {
      prisma.invoiceItem.findMany.mockResolvedValue([storedCase()]);
      await expect(update([caseLine()])).rejects.toMatchObject({ status: 403 });
      expect(prisma.invoice.update).not.toHaveBeenCalled();
    });
  });

  it("a pack-only PATCH reads no ladder and never asks for flag.units_v1", async () => {
    await update([{ productId: "p1", description: "W", qty: 2, unitPrice: 5 }]);
    expect(scopedUnits.findMany).not.toHaveBeenCalled();
    expect(hasFlag).not.toHaveBeenCalledWith(expect.anything(), "flag.units_v1");
  });
});
