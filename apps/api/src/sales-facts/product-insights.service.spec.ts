import { Test } from "@nestjs/testing";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { EXCLUDE_OPENING_INVOICES } from "../common/invoiced-sales";
import { InsightWindowError } from "../analytics/demand-range";
import { ProductInsightsService } from "./product-insights.service";
import { SalesFactsService } from "./sales-facts.service";
import { InvalidLineCursorError, decodeLineCursor } from "./sales-facts.rules";

/**
 * #2118 — ProductInsightsService against a mocked Prisma: the READ SHAPES (accrual predicate,
 * explicit tenant, through-Invoice, tenant-local instant windows), paging by line, and the
 * per-line netting badges. The money aggregation itself is pinned in
 * `product-insights.aggregate.spec.ts`; real-Postgres behavior in `sales-facts.db.spec.ts`.
 */
const D = (n: number | string) => new Prisma.Decimal(n);
const NY = "America/New_York";

const PRODUCT_ROW = {
  id: "p1",
  name: "Sparkling Water 12pk",
  sku: "SW-12",
  unitSku: null,
  barcode: null,
  unitsPerBox: 12,
  unit: "case",
  isActive: true,
};

/** An invoice as the line read returns it: two lines of p1 unless overridden. */
function inv(n: number, over: Record<string, any> = {}) {
  const issueDate = new Date(`2026-07-${String(20 - n).padStart(2, "0")}T00:00:00.000Z`);
  return {
    id: `inv-${n}`,
    invoiceNumber: `INV-${n}`,
    status: "SENT",
    issueDate,
    createdAt: new Date(issueDate.getTime() + 15 * 3_600_000),
    orderId: `ord-${n}`,
    order: { orderNumber: `ORD-${n}` },
    customerId: "c1",
    customer: { id: "c1", businessName: "Acme Grocers" },
    items: [1, 2].map((k) => ({
      id: `inv-${n}-line-${k}`,
      createdAt: new Date(issueDate.getTime() + 15 * 3_600_000 + k * 1_000),
      qty: D(12),
      subtotal: D(30),
      unitPrice: D(30),
      originalPrice: null,
      priceType: "STANDARD",
      boxes: 1,
      pieces: 0,
      unitsPerBox: 12,
      unitLabel: null,
    })),
    ...over,
  };
}

describe("ProductInsightsService (#2118)", () => {
  let service: ProductInsightsService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    prisma.product.findFirst.mockResolvedValue(PRODUCT_ROW);
    prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: NY });
    const module = await Test.createTestingModule({
      providers: [
        ProductInsightsService,
        SalesFactsService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    service = module.get(ProductInsightsService);
  });

  describe("fail-closed context", () => {
    it("refuses a tenant-less (SUPER_ADMIN) context before reading anything", async () => {
      prisma.getTenantId.mockReturnValue(null);
      await expect(
        service.getProductInsights("p1", {}, { costVisible: false }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.getProductSalesPage("p1", {}, { costVisible: false }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.invoice.findMany).not.toHaveBeenCalled();
    });

    it("404s an unknown product (a deactivated one is still found by id)", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      await expect(
        service.getProductInsights("nope", {}, { costVisible: false }),
      ).rejects.toBeInstanceOf(NotFoundException);
      const where = prisma.product.findFirst.mock.calls[0][0].where;
      expect(where).toEqual({ id: "nope", tenantId: "test-tenant" }); // no isActive filter
    });

    it("refuses an over-long window before any line read (the controller answers 400)", async () => {
      await expect(
        service.getProductInsights(
          "p1",
          { from: "2023-01-01", to: "2026-09-25" },
          { costVisible: false },
        ),
      ).rejects.toBeInstanceOf(InsightWindowError);
      expect(prisma.invoice.findMany).not.toHaveBeenCalled();
    });
  });

  describe("GET insights — read shapes", () => {
    it("reads lines THROUGH Invoice, accrual basis, explicit tenant, exact issue-day window", async () => {
      await service.getProductInsights(
        "p1",
        { from: "2026-06-01", to: "2026-08-31" },
        { costVisible: false },
      );

      expect(prisma.invoiceItem.findMany).not.toHaveBeenCalled();
      const args = prisma.invoice.findMany.mock.calls[0][0];
      expect(args.where).toEqual({
        tenantId: "test-tenant",
        // A2: WRITTEN_OFF is a sale; only DRAFT/VOID are out.
        status: { notIn: ["DRAFT", "VOID"] },
        ...EXCLUDE_OPENING_INVOICES, // IF-3c, W-3415: an opening balance and a paid-back charge are not sales
        items: { some: { productId: "p1" } },
        issueDate: {
          gte: new Date("2026-06-01T00:00:00.000Z"),
          lt: new Date("2026-09-01T00:00:00.000Z"),
        },
      });
      expect(args.select.items.where).toEqual({ productId: "p1" });
      expect(args.take).toBeUndefined();
    });

    it("windows credit notes on the REAL instants of the tenant's local days (A5)", async () => {
      await service.getProductInsights(
        "p1",
        { from: "2026-06-01", to: "2026-08-31" },
        { costVisible: false },
      );

      const cn = prisma.creditNote.findMany.mock.calls[0][0].where;
      expect(cn).toEqual({
        tenantId: "test-tenant",
        status: { not: "VOID" },
        // Midnight New York (EDT) on Jun 1 .. midnight on Sep 1, half-open.
        createdAt: {
          gte: new Date("2026-06-01T04:00:00.000Z"),
          lt: new Date("2026-09-01T04:00:00.000Z"),
        },
        invoice: { is: { items: { some: { productId: "p1" } } } },
      });
    });

    it("SA-401a: the credit-note read stays amount-only per item — { invoiceItemId, amount }, nothing that could drive a proration", async () => {
      await service.getProductInsights(
        "p1",
        { from: "2026-06-01", to: "2026-08-31" },
        { costVisible: false },
      );
      const select = prisma.creditNote.findMany.mock.calls[0][0].select;
      expect(select.items).toEqual({ select: { invoiceItemId: true, amount: true } });
    });

    it("N1: the return-linked note read applies the SAME non-VOID predicate — a VOID note is never read, so no code path restates the status rule", async () => {
      prisma.return.findMany.mockResolvedValueOnce([
        {
          id: "r1",
          kind: "STANDARD",
          orderId: "o1",
          refundMethod: "CREDIT_NOTE",
          refundAmount: D(5),
          refundedAt: null,
          creditNoteId: "cn-elsewhere",
          customerId: "c1",
          customer: { businessName: "Acme Grocers" },
          items: [],
        },
      ]);
      await service.getProductInsights(
        "p1",
        { from: "2026-06-01", to: "2026-08-31" },
        { costVisible: false },
      );
      const second = prisma.creditNote.findMany.mock.calls[1][0];
      expect(second.where).toEqual({
        tenantId: "test-tenant",
        status: { not: "VOID" },
        id: { in: ["cn-elsewhere"] },
      });
      expect(second.select.items).toEqual({ select: { invoiceItemId: true, amount: true } });
    });

    it("reads returns of the product ONLY through window-bounded terms: an external refund in the window, or a credit note created in it — never all-time", async () => {
      // The credit-note term's ids come from a join bounded on the note's createdAt.
      prisma.$queryRaw.mockResolvedValueOnce([{ id: "r-cn" }]);
      await service.getProductInsights(
        "p1",
        { from: "2026-06-01", to: "2026-08-31" },
        { costVisible: false },
      );

      const window = {
        gte: new Date("2026-06-01T04:00:00.000Z"),
        lt: new Date("2026-09-01T04:00:00.000Z"),
      };
      const raw = prisma.$queryRaw.mock.calls[0];
      expect(raw.slice(1)).toEqual(["test-tenant", "test-tenant", window.gte, window.lt, "p1"]);
      expect((raw[0] as unknown as string[]).join("?")).toMatch(
        /"createdAt" >= \?\s+AND cn\."createdAt" < \?/,
      );

      const where = prisma.return.findMany.mock.calls[0][0].where;
      expect(where.tenantId).toBe("test-tenant");
      expect(where.items).toEqual({ some: { productId: "p1" } });
      expect(where.OR).toEqual([
        { refundMethod: "EXTERNAL_REFUND", refundedAt: window },
        { id: { in: ["r-cn"] } },
      ]);
      // No unbounded branch (the old `refundedAt: null` one re-read every return ever made).
      expect(JSON.stringify(where)).not.toContain('"refundedAt":null');
    });

    it("an unconfigured tenant (no TenantConfig) uses UTC day bounds, never a guessed zone", async () => {
      prisma.tenantConfig.findUnique.mockResolvedValue(null);
      const res = await service.getProductInsights(
        "p1",
        { from: "2026-06-01", to: "2026-06-30" },
        { costVisible: false },
      );
      expect(res.window.timezone).toBe("UTC");
      expect(prisma.creditNote.findMany.mock.calls[0][0].where.createdAt).toEqual({
        gte: new Date("2026-06-01T00:00:00.000Z"),
        lt: new Date("2026-07-01T00:00:00.000Z"),
      });
    });

    it("attributes a credit-note line item to this product and leaves the rest unattributed", async () => {
      prisma.invoice.findMany.mockImplementation(async (args: any) =>
        // The line → product map is read THROUGH Invoice for just the itemized line ids.
        args.where.items?.some?.id
          ? [{ items: [{ id: "inv-1-line-1", productId: "p1" }] }]
          : [inv(1)],
      );
      prisma.creditNote.findMany.mockResolvedValue([
        {
          id: "cn-1",
          amount: D(20),
          status: "ISSUED",
          createdAt: new Date("2026-07-15T16:00:00.000Z"),
          customerId: "c1",
          customer: { businessName: "Acme Grocers" },
          items: [{ invoiceItemId: "inv-1-line-1", amount: D(12.5) }],
        },
      ]);

      const res = await service.getProductInsights(
        "p1",
        { from: "2026-07-01", to: "2026-07-31" },
        { costVisible: false },
      );

      expect(res.totals).toMatchObject({
        lineGross: 60,
        attributedCredits: 12.5,
        lineNet: 47.5,
        unattributedCredits: 7.5,
      });
      const lineMapRead = prisma.invoice.findMany.mock.calls.find(
        (c: any[]) => c[0].where.items?.some?.id,
      );
      expect(lineMapRead?.[0].where).toEqual({
        tenantId: "test-tenant",
        items: { some: { id: { in: ["inv-1-line-1"] } } },
      });
    });
  });

  describe("GET sales — paged by LINE, never by invoice", () => {
    it("plan §E pin: 3 invoices × 2 lines, limit 4 → 4 lines + cursor; the next page → 2 lines, no cursor", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([inv(1), inv(2), inv(3)]);

      const page1 = await service.getProductSalesPage("p1", { limit: 4 }, { costVisible: false });

      expect(page1.lines.map((l) => l.lineId)).toEqual([
        "inv-1-line-2",
        "inv-1-line-1",
        "inv-2-line-2",
        "inv-2-line-1",
      ]);
      expect(page1.nextCursor).not.toBeNull();
      // Invoices are fetched limit + 2 at a time — every invoice has ≥ 1 line of the product.
      expect(prisma.invoice.findMany.mock.calls[0][0].take).toBe(6);

      // The DB answers the inclusive keyset "at or after inv-2": inv-2 is re-read, and both of
      // its lines were already served, so only inv-3's come back.
      prisma.invoice.findMany.mockResolvedValueOnce([inv(2), inv(3)]);
      const page2 = await service.getProductSalesPage(
        "p1",
        {
          limit: 4,
          cursor: page1.nextCursor as string,
        },
        { costVisible: false },
      );
      expect(page2.lines.map((l) => l.lineId)).toEqual(["inv-3-line-2", "inv-3-line-1"]);
      expect(page2.nextCursor).toBeNull();

      const cursor = decodeLineCursor(page1.nextCursor as string);
      expect(prisma.invoice.findMany.mock.calls[1][0].where.OR).toEqual([
        { issueDate: { lt: cursor.issueDate } },
        { issueDate: cursor.issueDate, createdAt: { lt: cursor.invoiceCreatedAt } },
        { issueDate: cursor.issueDate, createdAt: cursor.invoiceCreatedAt, id: { lte: "inv-2" } },
      ]);
      // The same key, restated as an index bound so a deep page starts at the cursor.
      expect(prisma.invoice.findMany.mock.calls[1][0].where.AND).toEqual([
        { issueDate: { lte: cursor.issueDate } },
      ]);
      // Every page orders by the identical key (SA-289).
      expect(prisma.invoice.findMany.mock.calls[1][0].orderBy).toEqual(
        prisma.invoice.findMany.mock.calls[0][0].orderBy,
      );
    });

    it("a page can end mid-invoice and the next one resumes after the served line", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([inv(1), inv(2), inv(3)]);
      const page1 = await service.getProductSalesPage("p1", { limit: 3 }, { costVisible: false });
      expect(page1.lines.map((l) => l.lineId)).toEqual([
        "inv-1-line-2",
        "inv-1-line-1",
        "inv-2-line-2",
      ]);

      prisma.invoice.findMany.mockResolvedValueOnce([inv(2), inv(3)]);
      const page2 = await service.getProductSalesPage(
        "p1",
        {
          limit: 3,
          cursor: page1.nextCursor as string,
        },
        { costVisible: false },
      );
      expect(page2.lines.map((l) => l.lineId)).toEqual([
        "inv-2-line-1",
        "inv-3-line-2",
        "inv-3-line-1",
      ]);
      expect(page2.nextCursor).toBeNull();
    });

    it("filters to one buyer and keeps the accrual predicate", async () => {
      await service.getProductSalesPage(
        "p1",
        {
          customerId: "c9",
          from: "2026-01-01",
          to: "2026-01-31",
        },
        { costVisible: false },
      );
      const where = prisma.invoice.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        tenantId: "test-tenant",
        customerId: "c9",
        status: { notIn: ["DRAFT", "VOID"] },
        issueDate: {
          gte: new Date("2026-01-01T00:00:00.000Z"),
          lt: new Date("2026-02-01T00:00:00.000Z"),
        },
      });
    });

    it("refuses a forged cursor (the controller answers 400)", async () => {
      await expect(
        service.getProductSalesPage("p1", { cursor: "e30" }, { costVisible: false }),
      ).rejects.toBeInstanceOf(InvalidLineCursorError);
    });

    it("W-1498: carries each line's discount from its stored discount and list price", async () => {
      const base: any = inv(1);
      base.items[0] = {
        ...base.items[0],
        discount: D(2),
        subtotal: D(28),
        originalPrice: D(36),
        priceType: "PROMO",
      };
      prisma.invoice.findMany.mockResolvedValueOnce([base]);

      const page = await service.getProductSalesPage("p1", {}, { costVisible: false });

      const byId = Object.fromEntries(page.lines.map((l) => [l.lineId, l]));
      // 1 box at 30 vs list 36 → 6 saving, plus the stored 2 off.
      expect(byId["inv-1-line-1"].discount).toBe(8);
      // Legacy row with no discount column read: sold at list.
      expect(byId["inv-1-line-2"].discount).toBe(0);
    });

    it("badges written-off lines and carries each line's credited amount and returned pieces", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([inv(1, { status: "WRITTEN_OFF" })]);
      prisma.creditNote.findMany.mockImplementation(async (args: any) => {
        if (args.where.items) {
          return [{ items: [{ invoiceItemId: "inv-1-line-1", amount: D(4.5) }] }];
        }
        if (args.where.id) {
          return [{ id: "cn-r", status: "ISSUED", createdAt: new Date("2026-07-20T12:00:00Z") }];
        }
        return [];
      });
      prisma.return.findMany.mockResolvedValue([
        {
          refundMethod: "CREDIT_NOTE",
          refundedAt: new Date("2026-07-20T12:00:00Z"),
          creditNoteId: "cn-r",
          items: [{ sourceInvoiceItemId: "inv-1-line-2", qty: D(3) }],
        },
      ]);

      const page = await service.getProductSalesPage("p1", {}, { costVisible: false });

      expect(page.lines).toHaveLength(2);
      expect(page.lines.every((l) => l.writtenOff)).toBe(true);
      const byId = Object.fromEntries(page.lines.map((l) => [l.lineId, l]));
      expect(byId["inv-1-line-1"]).toMatchObject({ creditedAmount: 4.5, returnedQty: 0 });
      expect(byId["inv-1-line-2"]).toMatchObject({ creditedAmount: 0, returnedQty: 3 });
      // Boxed line: $30 box of 12 → 2.50 per piece, never the box price.
      expect(byId["inv-1-line-1"]).toMatchObject({ unitPrice: 30, lineTotal: 30, perPiece: 2.5 });
    });

    it("pack-snapshot rule: a boxed line stored without a split has NO per-piece price (its qty may count boxes)", async () => {
      const b644: any = inv(1);
      // qty 3, snapshot 12, no split: 3 boxes or 3 pieces? The stored line cannot say.
      b644.items = [
        {
          ...b644.items[0],
          qty: D(3),
          subtotal: D(90),
          unitPrice: D(30),
          boxes: null,
          pieces: null,
        },
      ];
      prisma.invoice.findMany.mockResolvedValueOnce([b644]);
      // Even a product that is NOT boxed today never reinterprets the stored snapshot.
      prisma.product.findFirst.mockResolvedValue({ ...PRODUCT_ROW, unitsPerBox: null });

      const page = await service.getProductSalesPage("p1", {}, { costVisible: false });

      expect(page.lines).toHaveLength(1);
      expect(page.lines[0]).toMatchObject({ qty: 3, lineTotal: 90, perPiece: null }); // never 30
    });
  });

  describe("CSV export", () => {
    async function collect(iter: AsyncIterable<string>): Promise<string> {
      let out = "";
      for await (const chunk of iter) out += chunk;
      return out;
    }

    it("streams a header, one row per line (formula-safe), the row sums and the window totals", async () => {
      prisma.invoice.findMany.mockResolvedValue([
        inv(1, { customer: { id: "c1", businessName: "=HYPERLINK(1)" } }),
      ]);
      const { csv, filename } = await service.prepareCsvExport("p1", {
        from: "2026-07-01",
        to: "2026-07-31",
      });
      const text = await collect(csv);
      const rows = text.split("\r\n");

      expect(filename).toBe("product-sales-SW-12-2026-07-01-to-2026-07-31.csv");
      expect(text.startsWith("\uFEFF")).toBe(true); // UTF-8 BOM on the first chunk
      expect(rows[0]).toMatch(/^\uFEFFDate,Invoice,Written off,Order,Customer,Qty \(pieces\)/);
      expect(rows[1]).toContain("'=HYPERLINK(1)");
      expect(rows.filter((r) => r.startsWith("2026-07-19,INV-1"))).toHaveLength(2);
      expect(rows[0]).toMatch(/,Qty \(pieces\),Qty as stored,Boxes,/);
      expect(text).toContain("Rows total,,,,,24,,,,,,,60,,,,0,0,0");
      expect(text).toContain("Line gross,60");
      expect(text).toContain("Line net,60");
      // SA-289: the unattributed total sits beside the product net, never subtracted.
      expect(text).toContain("Unattributed credits (not subtracted),0");
      // SA-289: the export never claims the invoice's printed line order.
      expect(text).toContain("Not the invoice's printed line order.");
    });

    it("CSV header ends with Discount and no earlier column moved", async () => {
      prisma.invoice.findMany.mockResolvedValue([inv(1)]);
      const { csv } = await service.prepareCsvExport("p1", {
        from: "2026-07-01",
        to: "2026-07-31",
      });
      const header = (await collect(csv)).replace("\uFEFF", "").split("\r\n")[0].split(",");
      expect(header[header.length - 1]).toBe("Discount");
      expect(header.slice(-3, -1)).toEqual(["Credited", "Returned (pieces)"]);
      expect(header.slice(0, 6)).toEqual([
        "Date",
        "Invoice",
        "Written off",
        "Order",
        "Customer",
        "Qty (pieces)",
      ]);
    });

    it("discountGiven equals the CSV Discount footer and the sum of line discounts across two line pages (capped BOGO partial included)", async () => {
      const bogo = {
        id: "capped",
        createdAt: new Date("2026-07-18T15:00:00Z"),
        qty: D(8),
        subtotal: D(15), // 2 boxes of 4 at 10, paid-basis capped: formula says 20
        unitPrice: D(10),
        originalPrice: null,
        priceType: "STANDARD",
        boxes: 2,
        pieces: 0,
        unitsPerBox: 4,
        unitLabel: null,
        discount: D(0),
        promoFreeUnits: 0,
      };
      const promo = {
        ...bogo,
        id: "promo",
        qty: D(12),
        subtotal: D(30),
        unitPrice: D(30),
        originalPrice: D(36),
        priceType: "PROMO",
        boxes: 1,
        pieces: 0,
        unitsPerBox: 12,
        promoFreeUnits: null,
      };
      const invA = inv(1, { items: [promo] });
      const invB = inv(2, { items: [bogo] });
      const range = { from: "2026-07-01", to: "2026-07-31" };

      prisma.invoice.findMany.mockResolvedValueOnce([invA, invB]);
      const first = await service.getProductSalesPage(
        "p1",
        { ...range, limit: 1 },
        {
          costVisible: false,
        },
      );
      prisma.invoice.findMany.mockResolvedValueOnce([invB]);
      const second = await service.getProductSalesPage(
        "p1",
        { ...range, limit: 1, cursor: first.nextCursor as string },
        { costVisible: false },
      );
      prisma.invoice.findMany.mockResolvedValue([invA, invB]);
      const sumRows = [...first.lines, ...second.lines].reduce((a, l) => a + l.discount, 0);
      const summary = await service.getProductInsights("p1", range, { costVisible: false });
      const { csv } = await service.prepareCsvExport("p1", range);
      const text = await collect(csv);
      const footer = text
        .split("\r\n")
        .find((r) => r.startsWith("Rows total"))!
        .split(",");

      expect(sumRows).toBe(11); // 5 (capped BOGO partial) + 6 (promotion)
      expect(summary.totals.discountGiven).toBe(11);
      expect(Number(footer[footer.length - 1])).toBe(11);
    });

    it("a line whose pieces are unknown: blank pieces and per-piece cells, stored qty and revenue kept, counted in the footer", async () => {
      const b644: any = inv(1);
      b644.items = [
        {
          ...b644.items[0],
          qty: D(3),
          subtotal: D(90),
          unitPrice: D(30),
          boxes: null,
          pieces: null,
        },
        b644.items[1], // 1 box of 12, split: 12 pieces
      ];
      prisma.invoice.findMany.mockResolvedValue([b644]);
      const { csv } = await service.prepareCsvExport("p1", {
        from: "2026-07-01",
        to: "2026-07-31",
      });
      const text = await collect(csv);
      const rows = text.split("\r\n");

      // Date,Invoice,Written off,Order,Customer,Qty (pieces),Qty as stored,Boxes,Loose pieces,
      // Pack at sale,Unit,Unit price,Line total,Per piece,…
      expect(rows).toContain("2026-07-19,INV-1,,ORD-1,Acme Grocers,,3,,,12,,30,90,,,,0,0,0");
      expect(rows).toContain(
        "2026-07-19,INV-1,,ORD-1,Acme Grocers,12,12,1,0,12,,30,30,2.5,,,0,0,0",
      );
      expect(text).toContain("Rows total,,,,,12,,,,,,,120,,,,0,0,0"); // pieces 12, revenue 120
      expect(text).toContain("Invoiced pieces,12");
      expect(text).toContain("Sale lines with unknown pieces (revenue only),1");
      expect(text).toContain("Line gross,120");
    });

    it("a buyer-filtered export omits the window totals (they would not reconcile with the rows)", async () => {
      prisma.invoice.findMany.mockResolvedValue([inv(1)]);
      const { csv } = await service.prepareCsvExport("p1", { customerId: "c1" });
      const text = await collect(csv);
      expect(text).toContain("Rows total");
      expect(text).not.toContain("Window totals");
    });

    it("validation and the 404 happen before streaming (a refused request is never a partial file)", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      await expect(service.prepareCsvExport("p1", {})).rejects.toBeInstanceOf(NotFoundException);
      prisma.product.findFirst.mockResolvedValue(PRODUCT_ROW);
      await expect(
        service.prepareCsvExport("p1", { from: "2026-09-01", to: "2026-08-01" }),
      ).rejects.toBeInstanceOf(InsightWindowError);
    });
  });

  describe("W-1498 margin (T4, T5)", () => {
    const tenPieces = (id: string, subtotal: number, over: Record<string, unknown> = {}) => ({
      id,
      createdAt: new Date("2026-07-18T15:00:00Z"),
      qty: D(10),
      subtotal: D(subtotal),
      unitPrice: D(2.5),
      originalPrice: null,
      priceType: "STANDARD",
      boxes: 0,
      pieces: 10,
      unitsPerBox: 12,
      unitLabel: null,
      ...over,
    });
    const SNAPSHOT = [
      { productId: "p1", effectiveAt: new Date("2026-07-01T00:00:00Z"), avgCostAfter: D(1.2) },
    ];

    it("T4: a cost viewer gets costOfSale / margin / marginFraction per line", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([inv(2, { items: [tenPieces("l1", 25)] })]);
      prisma.stockMovement.findMany.mockResolvedValue(SNAPSHOT);
      prisma.product.findMany.mockResolvedValue([]);

      const page = await service.getProductSalesPage("p1", {}, { costVisible: true });

      expect(page.lines[0]).toMatchObject({ costOfSale: 12, margin: 13, marginFraction: 0.52 });
      const read = prisma.stockMovement.findMany.mock.calls[0][0];
      expect(read.where.productId).toBe("p1");
      // Bounded to the page: from its oldest sale day to a day past its newest (inv(2) is 2026-07-18).
      expect(read.where.effectiveAt).toEqual({
        gte: new Date("2026-07-18T00:00:00.000Z"),
        lte: new Date("2026-07-19T00:00:00.000Z"),
      });
      // Plus one opening snapshot strictly before the page.
      const opening = prisma.stockMovement.findFirst.mock.calls[0][0];
      expect(opening.where.effectiveAt).toEqual({ lt: new Date("2026-07-18T00:00:00.000Z") });
    });

    it("T4: a snapshot dated after the sale day never costs that sale", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([inv(2, { items: [tenPieces("l1", 25)] })]);
      prisma.stockMovement.findMany.mockResolvedValue([
        ...SNAPSHOT,
        { productId: "p1", effectiveAt: new Date("2026-07-18T09:00:00Z"), avgCostAfter: D(2) },
      ]);
      prisma.product.findMany.mockResolvedValue([]);

      const page = await service.getProductSalesPage("p1", {}, { costVisible: true });

      // The 09:00 receipt on the sale day is after the sale's midnight stamp: cost stays 1.20.
      expect(page.lines[0]).toMatchObject({ costOfSale: 12, margin: 13 });
    });

    /** An in-memory StockMovement history that honours the bounds the service asks for. */
    function movementHistory(rows: { effectiveAt: string; cost: number }[]) {
      const all = rows.map((r, i) => ({
        id: `m${i}`,
        productId: "p1",
        effectiveAt: new Date(r.effectiveAt),
        createdAt: new Date(r.effectiveAt),
        avgCostAfter: D(r.cost),
      }));
      const inBounds = (where: any) =>
        all.filter((m) => {
          const e = where?.effectiveAt ?? {};
          const t = m.effectiveAt.getTime();
          if (e.gte && t < e.gte.getTime()) return false;
          if (e.gt && t <= e.gt.getTime()) return false;
          if (e.lte && t > e.lte.getTime()) return false;
          if (e.lt && t >= e.lt.getTime()) return false;
          return true;
        });
      const sortBy = (rows: typeof all, orderBy: any) => {
        const desc = JSON.stringify(orderBy ?? []).includes('"desc"');
        return [...rows].sort((a, b) =>
          desc
            ? b.effectiveAt.getTime() - a.effectiveAt.getTime()
            : a.effectiveAt.getTime() - b.effectiveAt.getTime(),
        );
      };
      prisma.stockMovement.findMany.mockImplementation(async (args: any) =>
        sortBy(inBounds(args?.where), args?.orderBy),
      );
      prisma.stockMovement.findFirst.mockImplementation(
        async (args: any) => sortBy(inBounds(args?.where), args?.orderBy)[0] ?? null,
      );
    }

    it("bounded cost read: the oldest sale on the page takes the last snapshot BEFORE the page, not an older one", async () => {
      // inv(12) = 2026-07-08 and inv(2) = 2026-07-18. History: 06-01 at 0.50, 07-01 at 1.20 (the one in
      // force on 07-08), 07-10 at 2.00 (in force on 07-18), 08-01 at 9.00 (after the page).
      prisma.invoice.findMany.mockResolvedValueOnce([
        inv(2, { items: [tenPieces("l1", 25)] }),
        inv(12, { items: [tenPieces("l2", 25)] }),
      ]);
      movementHistory([
        { effectiveAt: "2026-06-01T00:00:00Z", cost: 0.5 },
        { effectiveAt: "2026-07-01T00:00:00Z", cost: 1.2 },
        { effectiveAt: "2026-07-10T00:00:00Z", cost: 2 },
        { effectiveAt: "2026-08-01T00:00:00Z", cost: 9 },
      ]);
      prisma.product.findMany.mockResolvedValue([]);

      const page = await service.getProductSalesPage("p1", {}, { costVisible: true });

      const byId = Object.fromEntries(page.lines.map((l) => [l.lineId, l]));
      expect(byId.l2).toMatchObject({ costOfSale: 12, margin: 13 }); // 10 × 1.20, never 0.50 or 2.00
      expect(byId.l1).toMatchObject({ costOfSale: 20, margin: 5 }); // 10 × 2.00, never 9.00
      // The span read never reaches back before the page's oldest sale day: no whole-history scan.
      for (const [args] of prisma.stockMovement.findMany.mock.calls) {
        expect(args.where.effectiveAt.gte).toEqual(new Date("2026-07-08T00:00:00.000Z"));
      }
    });

    it("bounded cost read (insights): a line on the window's first day takes the snapshot before the window", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([
        inv(2, { items: [tenPieces("l1", 25)] }), // 07-18
      ]);
      movementHistory([
        { effectiveAt: "2026-05-01T00:00:00Z", cost: 0.5 },
        { effectiveAt: "2026-06-20T00:00:00Z", cost: 1.2 },
      ]);
      prisma.product.findMany.mockResolvedValue([]);

      const res = await service.getProductInsights(
        "p1",
        { from: "2026-07-01", to: "2026-07-31" },
        { costVisible: true },
      );

      expect(res.totals.margin).toMatchObject({ costOfSale: 12, margin: 13, uncostedLines: 0 });
      for (const [args] of prisma.stockMovement.findMany.mock.calls) {
        expect(args.where.effectiveAt.gte).toBeDefined();
      }
    });

    it("T4: a viewer without cost gets NO cost keys and no cost read is made", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([inv(2, { items: [tenPieces("l1", 25)] })]);

      const page = await service.getProductSalesPage("p1", {}, { costVisible: false });

      const keys = Object.keys(page.lines[0]);
      expect(keys).not.toContain("costOfSale");
      expect(keys).not.toContain("margin");
      expect(keys).not.toContain("marginFraction");
      expect(prisma.stockMovement.findMany).not.toHaveBeenCalled();
    });

    it("T4: an unknown cost is present-but-null on the line", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([inv(2, { items: [tenPieces("l1", 25)] })]);
      prisma.stockMovement.findMany.mockResolvedValue([]);
      prisma.product.findMany.mockResolvedValue([]);

      const page = await service.getProductSalesPage("p1", {}, { costVisible: true });

      expect(page.lines[0]).toMatchObject({ costOfSale: null, margin: null, marginFraction: null });
    });

    it("T5: totals.margin sums the costed lines and counts the uncosted one", async () => {
      // inv(2) = 2026-07-18 (costed: snapshot 07-01); inv(18) = 2026-07-02 (also costed) would
      // not show uncosted, so cost only lines dated on/after 07-10 by dating the snapshot there.
      prisma.invoice.findMany.mockResolvedValueOnce([
        inv(2, { items: [tenPieces("l1", 25)] }), // 07-18
        inv(12, { items: [tenPieces("l2", 10)] }), // 07-08, before the snapshot
      ]);
      prisma.stockMovement.findMany.mockResolvedValue([
        { productId: "p1", effectiveAt: new Date("2026-07-10T00:00:00Z"), avgCostAfter: D(1.2) },
      ]);
      prisma.product.findMany.mockResolvedValue([]);

      const res = await service.getProductInsights(
        "p1",
        { from: "2026-07-01", to: "2026-07-31" },
        { costVisible: true },
      );

      expect(res.totals.margin).toEqual({
        costedGross: 25,
        costOfSale: 12,
        margin: 13,
        marginFraction: 0.52,
        uncostedLines: 1,
        landedCostTrueUp: 0,
      });
    });

    it("W-2036 T21: 6 invoiced at 50 and 72.00 posted to COGS: costOfSale 372.00, landedCostTrueUp 72.00, read for THIS product on the issueDate window (wrong: 300.00)", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([
        inv(2, { items: [tenPieces("l1", 600, { qty: D(6), pieces: 6 })] }),
      ]);
      prisma.stockMovement.findMany.mockResolvedValue([
        { productId: "p1", effectiveAt: new Date("2026-07-01T00:00:00Z"), avgCostAfter: D(50) },
      ]);
      prisma.product.findMany.mockResolvedValue([]);
      prisma.purchaseOrderChargePosting.findMany.mockResolvedValue([{ toCogs: D("72.00") }]);

      const res = await service.getProductInsights(
        "p1",
        { from: "2026-07-01", to: "2026-07-31" },
        { costVisible: true },
      );

      expect(res.totals.margin).toMatchObject({
        costOfSale: 372,
        landedCostTrueUp: 72,
        margin: 228,
      });
      expect(prisma.purchaseOrderChargePosting.findMany).toHaveBeenCalledTimes(1);
      const where = prisma.purchaseOrderChargePosting.findMany.mock.calls[0][0].where;
      expect(where.productId).toBe("p1"); // never another product's rows
      expect(where.effectiveAt).toEqual({
        gte: new Date("2026-07-01T00:00:00Z"),
        lte: new Date("2026-07-31T23:59:59.999Z"),
      });
    });

    it("W-2036: a viewer without cost makes no true-up read", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([inv(2, { items: [tenPieces("l1", 25)] })]);
      await service.getProductInsights(
        "p1",
        { from: "2026-07-01", to: "2026-07-31" },
        { costVisible: false },
      );
      expect(prisma.purchaseOrderChargePosting.findMany).not.toHaveBeenCalled();
    });

    it("T5: without cost there is no margin key on totals and no cost read", async () => {
      prisma.invoice.findMany.mockResolvedValueOnce([inv(2, { items: [tenPieces("l1", 25)] })]);

      const res = await service.getProductInsights(
        "p1",
        { from: "2026-07-01", to: "2026-07-31" },
        { costVisible: false },
      );

      expect("margin" in res.totals).toBe(false);
      expect(prisma.stockMovement.findMany).not.toHaveBeenCalled();
    });
  });
});
