/**
 * F17 — import robustness regression pins.
 *
 * REG-B98  (T-B98):  bare `parseFloat` truncates comma-thousands money at the
 *   comma ("1,234.56" → 1) and returns NaN on a leading currency symbol
 *   ("$2,000" → NaN) across every importer that reads a money/rate column.
 *   Fixed by routing every money/qty read through `parseImportNumber` /
 *   `parseImportMoney` (apps/api/src/import/parse-import-number.ts).
 * REG-B99  (T-B99):  `importPayments` promises a dedupe fallback for rows
 *   without a `InvoicePayment ID` (comment at the top of the try block) but
 *   never implements it — a re-uploaded payments file doubles every payment.
 *   Fixed by a per-invoice snapshot (payments that existed BEFORE this run's
 *   inserts) so a re-upload dedupes against history while two identical
 *   legit rows inside ONE file still both import. Two further defects in the
 *   same blast radius, found by the F17 final pass:
 *     (a) the snapshot match was not COUNT-aware — it left the matched entry
 *         in place, so ONE history row absorbed MANY incoming rows and a real
 *         second payment was silently lost on the operator's documented
 *         re-upload recovery. Each snapshot entry now dedupes at most one row.
 *     (b) the post-import tenant-wide status recalc summed `status !== "VOID"`
 *         and flipped PAID at `total - 0.01`, so an unrelated payments upload
 *         could flip an invoice to PAID on the strength of an unconfirmed
 *         DRAFT payment. It now sums CONFIRMED rows only (`sumConfirmed`,
 *         ../invoices/payment-predicates.ts, campaign batch F03) at
 *         `total - 0.001`, matching InvoicesService.recomputeStatus.
 *   Three further properties of the same fix, each unpinned until the F17
 *   adversarial pass and each a money bug if it regresses:
 *     (c) the snapshot Map is keyed by invoice.id. Collapsing it to one shared
 *         key makes a single global snapshot decide every invoice's rows, so
 *         one invoice's history swallows (or lets through) another's payment.
 *     (d) the snapshot filter drops BOTH "zoho-import" placeholders AND VOID
 *         rows. A VOID row is money that was never collected — re-recording a
 *         bounced check must import, not dedupe against the voided row.
 *     (e) rows carrying an `InvoicePayment ID` take the reference branch and
 *         never the amount/date fallback: an already-seen id is `skipped`,
 *         and a NEW id imports even when amount/method/date collide.
 * REG-B112 (T-B112): `parseCsv` doesn't pass `bom: true` to csv-parse, so a
 *   UTF-8-BOM-prefixed file (a common Excel "CSV UTF-8" export) leaves the
 *   BOM glued to the first header key — every row's first column reads as
 *   undefined and gets silently skipped.
 *
 * These tests drive the real public `ImportService` methods with raw CSV
 * Buffers end to end and assert on the values written to a mocked
 * PrismaService — never on `parse-import-number.ts` directly (it doesn't
 * exist yet on this tree).
 *
 * B858/B859 harness note (bug-test-plan.md): `ProductsService`/`AuditService` providers are added
 * below so this module keeps compiling once FIX2 adds them to `ImportService`'s constructor. The
 * REG-B98 `importProducts` assertion is re-pointed from `prisma.product.create` onto
 * `productsService.create` because that write moves behind `ProductsService` (cause-ruling.md
 * §2.B) — this is expected to go red until FIX2 lands, same as the B858/B859 red set.
 * `importInventory`'s own `prisma.product.create` assertions are untouched: that importer is out
 * of scope for this fix.
 */
import { Test } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { ImportService } from "./import.service";
import { PrismaService } from "../prisma/prisma.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CustomersService } from "../customers/customers.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { ProductsService } from "../products/products.service";
import { AuditService } from "../audit/audit.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

let stock!: ReturnType<typeof wireStockHelper>;

/**
 * W-1573: a Prisma `status` filter applied the way Postgres would — absent (every row), an exact
 * value, `{ in }` or `{ not }`. A fake that ignores the filter would pass a reader that sends none.
 */
function statusMatches(filter: unknown, status: string): boolean {
  if (filter === undefined) return true;
  if (typeof filter === "string") return status === filter;
  const f = filter as { in?: string[]; not?: string };
  if (f.in) return f.in.includes(status);
  if (f.not !== undefined) return status !== f.not;
  throw new Error(`statusMatches: unsupported filter ${JSON.stringify(filter)}`);
}

describe("ImportService — import robustness (F17)", () => {
  let service: ImportService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let numbering: { reserveNext: jest.Mock };
  let externalRefs: { findLocalId: jest.Mock; record: jest.Mock };
  let productsService: { create: jest.Mock; update: jest.Mock };
  let vendorBills: { create: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();
    stock = wireStockHelper(prisma, { ample: true });
    numbering = { reserveNext: jest.fn().mockResolvedValue("INV-2026-0001") };
    externalRefs = {
      findLocalId: jest.fn().mockResolvedValue(null),
      record: jest.fn().mockResolvedValue(undefined),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ImportService,
        { provide: PrismaService, useValue: prisma },
        { provide: VendorBillsService, useValue: { create: jest.fn(), receive: jest.fn() } },
        {
          provide: CustomersService,
          useValue: {
            assertCustomerCapNotExceeded: jest.fn().mockResolvedValue(undefined),
            maybeStartCustomerGrace: jest.fn().mockResolvedValue(undefined),
          },
        },
        // Harness: ImportService injects NumberingService (B267/B269); most
        // suites here never exercise a mint, so the default mock just satisfies DI
        // — REG-B268-E below drives it into failure on purpose.
        { provide: NumberingService, useValue: numbering },
        // Harness: ImportService injects ExternalRefService (B268/D4 re-import
        // idempotency for source-numberless rows). `findLocalId` → null is
        // "never imported before", the state every suite here assumes.
        { provide: ExternalRefService, useValue: externalRefs },
        // B858/B859 harness note: not yet consumed by ImportService's constructor (RC1) — added
        // here so this module keeps compiling once FIX2 wires them in.
        {
          provide: ProductsService,
          useValue: {
            create: jest.fn().mockResolvedValue({ id: "prod-1" }),
            update: jest.fn().mockResolvedValue({ id: "prod-1" }),
            emitCatalogBulkChanged: jest.fn(),
            assertCanFlagTobacco: jest.fn().mockResolvedValue(undefined),
            assertMsrpAllowed: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
        {
          provide: SellingRestrictionsService,
          useValue: {
            judgeStaffWrite: jest.fn().mockResolvedValue({
              outcome: "ALLOW",
              reasons: [],
              breaches: [],
              basis: "CUSTOMER",
            }),
          },
        },
      ],
    }).compile();
    service = mod.get(ImportService);
    productsService = mod.get(ProductsService);
    vendorBills = mod.get(VendorBillsService);
  });

  describe("W-2988 — one unreadable cell skips only its own row", () => {
    beforeEach(() => {
      prisma.expenseCategory.create.mockResolvedValue({ id: "cat-1" });
      // Prisma refuses an Invalid Date in a filter or a write
      const refuseInvalid = async ({ where, data }: any) => {
        const date = where?.date?.gte ?? data?.date ?? data?.createdAt;
        if (date && Number.isNaN(date.getTime())) throw new Error("Invalid value for date");
        return where ? [] : { id: "row-1" };
      };
      prisma.expense.findMany.mockImplementation(refuseInvalid);
      prisma.expense.create.mockImplementation(refuseInvalid);
    });

    it("expenses: a bad date and a bad amount are named, the other rows import", async () => {
      const csv =
        "Expense Category,Expense Date,Total,Expense Amount\n" +
        'Fuel,2026-01-05,"$1,234.50",\n' +
        "Fuel,31/31/2026,20,\n" +
        "Fuel,,12abc,\n" +
        "Fuel,2026-01-07,,abc\n" +
        "Fuel,2026-01-08,0,\n" +
        "Fuel,2026-01-09,-5,\n" +
        "Fuel,2026-01-10,,\n";

      const result = await service.importExpenses(Buffer.from(csv), "user-1");

      expect(result.errors).toEqual([
        'Row 2: Expense Date "31/31/2026" is not a date',
        'Row 4: Expense Amount "abc" is not a number',
      ]);
      expect([result.imported, result.skipped]).toEqual([2, 5]);
      const written = prisma.expense.create.mock.calls.map((c: any) => c[0].data);
      expect(written.map((d: any) => d.amount)).toEqual([1234.5, 12]);
      expect(written[0].date).toEqual(new Date("2026-01-05"));
      expect(written[1].date).toEqual(new Date(new Date().toISOString().slice(0, 10))); // empty date cell: today, no zone = UTC day
    });

    it("payments: a bad date and a bad amount are named, the other rows import", async () => {
      prisma.invoice.findFirst.mockResolvedValue({ id: "inv-1", invoiceNumber: "INV-1" });
      prisma.invoice.findMany.mockResolvedValue([]);

      const csv =
        "Invoice Number,Amount Applied to Invoice,Amount,Mode,Date\n" +
        "INV-1,10,,Cash,31/31/2026\n" +
        "INV-1,,abc,Cash,2026-01-02\n" +
        "INV-1,20,,Cash,2026-01-03\n";

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.errors).toEqual([
        'Row 1 (payment for INV-1): Date "31/31/2026" is not a date',
        'Row 2 (payment for INV-1): Amount "abc" is not a number',
      ]);
      expect([result.imported, result.skipped]).toEqual([1, 2]);
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("REG-B98 — comma-thousands and currency-symbol money parsing", () => {
    it("REG-B98 (T-B98): importInvoices stores comma/currency money cent-exact across total/subtotal/discount/shipping/line unitPrice", async () => {
      prisma.customer.findMany.mockResolvedValue([{ id: "cust-1", businessName: "Acme Corp" }]);

      const csv =
        "Invoice Number,Customer Name,Invoice Date,Invoice Status,Total,SubTotal,Entity Discount Amount,Shipping Charge,Item Name,Quantity,Item Price,Item Total\n" +
        'INV-2001,Acme Corp,2026-09-15,Open,"1,980.44","$2,000.00","$34.56","$15.00",Widget,"1,200","$500.25","$1,000.50"\n' +
        'INV-2001,Acme Corp,2026-09-15,Open,"1,980.44","$2,000.00","$34.56","$15.00",Gadget,1,"$999.50","$999.50"\n';

      await service.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
      const data = (prisma.invoice.create.mock.calls[0][0] as any).data;
      expect(data.total).toBe(1980.44);
      expect(data.subtotal).toBe(2000);
      expect(data.discount).toBe(34.56);
      expect(data.shippingFee).toBe(15);
      const item = data.items.create[0];
      expect(item.unitPrice).toBe(500.25);
      expect(item.subtotal).toBe(1000.5);
      // import.service.ts:684 (line qty) is a parseImportNumber call site in R1 too —
      // it is a COUNT, not money, so it is parsed but never cent-rounded. Bare
      // parseFloat("1,200") is 1, so this is red today.
      expect(item.qty).toBe(1200);
    });

    it("REG-B98 (T-B98): a comma/currency Discount Amount is read cent-exact and applied once on the invoice, never on the line", async () => {
      prisma.customer.findMany.mockResolvedValue([{ id: "cust-1", businessName: "Acme Corp" }]);

      // No "Item Total" column, so the line subtotal must come from the
      // `qty * unitPrice - itemDiscount` fallback — the only path that reads
      // the line-level discount at all.
      const csv =
        "Invoice Number,Customer Name,Invoice Date,Invoice Status,Total,Item Name,Quantity,Item Price,Discount Amount\n" +
        'INV-6001,Acme Corp,2026-09-15,Open,"3,000.00",Widget,3,"$1,000.00","$1,250.75"\n';

      await service.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
      const data = (prisma.invoice.create.mock.calls[0][0] as any).data;
      const item = data.items.create[0];
      expect(item.unitPrice).toBe(1000);
      // round 7: Discount Amount is invoice-level, applied once on the invoice and never on a line
      expect(item.discount).toBe(0);
      expect(item.subtotal).toBe(3000); // 3 × 1000
      expect(data.discount).toBe(1250.75);
    });

    it("REG-B98 (T-B98): importPayments stores a comma-formatted payment amount cent-exact", async () => {
      prisma.invoice.findFirst.mockResolvedValue({ id: "inv-1", invoiceNumber: "INV-3001" });
      prisma.invoice.findMany.mockResolvedValue([]); // status recalc is not under test here

      const csv =
        "Invoice Number,Amount Applied to Invoice,Mode,Date\n" +
        'INV-3001,"2,345.10",Cash,2026-01-01\n';

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      const data = (prisma.invoicePayment.create.mock.calls[0][0] as any).data;
      expect(data.amount).toBe(2345.1);
      expect(result.imported).toBe(1);
    });

    it("REG-B98 (T-B98): importExpenses stores a currency-symbol expense amount cent-exact", async () => {
      prisma.expenseCategory.create.mockResolvedValue({ id: "cat-1" });

      const csv = "Expense Category,Expense Date,Total\n" + 'Fuel,2026-01-05,"$3,456.78"\n';

      const result = await service.importExpenses(Buffer.from(csv), "user-1");

      expect(prisma.expense.create).toHaveBeenCalledTimes(1);
      const data = (prisma.expense.create.mock.calls[0][0] as any).data;
      expect(data.amount).toBe(3456.78);
      expect(result.imported).toBe(1);
    });

    // W-2067: a write error names its file row; a row skipped while planning must not shift the numbers.
    it("W-2067: importExpenses names the file row on an expense or vendor-bill failure, after a skipped row", async () => {
      prisma.expenseCategory.create.mockImplementation(async ({ data }: any) => ({
        id: data.code,
      }));
      prisma.expense.create
        .mockResolvedValueOnce({ id: "exp-1" })
        .mockRejectedValueOnce(new Error("db down"))
        .mockResolvedValueOnce({ id: "exp-4" })
        .mockResolvedValueOnce({ id: "exp-5" });
      vendorBills.create.mockRejectedValue(new Error("bill down"));

      const csv =
        "Expense Category,Expense Date,Total\n" +
        "Fuel,2026-01-05,10\n" + // row 1: written
        "Fuel,2026-01-06,0\n" + // row 2: dropped while planning
        "Fuel,2026-01-07,30\n" + // row 3: expense write fails
        "Inventory Purchase,2026-01-08,40\n" + // row 4: bill fails
        "Inventory Purchase,2026-01-09,50\n"; // row 5 (last): bill fails

      const result = await service.importExpenses(Buffer.from(csv), "user-1");

      expect(result.errors).toEqual([
        "Row 3: import failed",
        "Row 4 (vendor bill): import failed",
        "Row 5 (vendor bill): import failed",
      ]);
    });

    it("W-2269 (B239): the expense dedup window is the UTC calendar day on any host timezone", async () => {
      const oldTz = process.env.TZ;
      process.env.TZ = "America/Los_Angeles";
      try {
        prisma.expenseCategory.create.mockResolvedValue({ id: "cat-1" });
        const csv = "Expense Category,Expense Date,Total\nFuel,2026-01-05,10.00\n";

        await service.importExpenses(Buffer.from(csv), "user-1");

        const where = (prisma.expense.findMany.mock.calls[0][0] as any).where;
        expect(where.date.gte.toISOString()).toBe("2026-01-05T00:00:00.000Z");
        expect(where.date.lte.toISOString()).toBe("2026-01-05T23:59:59.999Z");
      } finally {
        if (oldTz === undefined) delete process.env.TZ;
        else process.env.TZ = oldTz;
      }
    });

    it("W-2269 (B240): orphanCount is the true count, not the 100-row sample length", async () => {
      prisma.customer.count.mockResolvedValue(150);
      prisma.customer.findMany.mockResolvedValue(
        Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, businessName: `Acme ${i}` })),
      );

      const res = await service.diagnoseOrphanedContacts("tenant-1");

      expect(res.orphanCount).toBe(150);
      expect(res.sample).toHaveLength(5);
      expect((prisma.customer.count.mock.calls[0][0] as any).where.tenantId).toBeNull();
    });

    it("REG-B98 (T-B98): importProducts stores a comma-thousands rate cent-exact", async () => {
      const csv = "Item Name,Rate\n" + 'Widget XL,"4,567.89"\n';

      const result = await service.importProducts(Buffer.from(csv), "user-1");

      // B858/B859 harness note: this write moves behind ProductsService (cause-ruling.md §2.B);
      // red until FIX2 lands (see file-header note).
      expect(productsService.create).toHaveBeenCalledTimes(1);
      const dto = productsService.create.mock.calls[0]?.[0];
      expect(dto?.pricePerUnit).toBe(4567.89);
      expect(result.imported).toBe(1);
    });

    // B1562-B1565 (import-stock decision 2026-12-02, PR-1). One existing product the importer can find: master finds it
    // with findFirst, the shared resolver with one prefetch (findMany), so each test is red or green on behaviour only.
    const COLA = {
      id: "prod-cola",
      name: "QA Cola 24pk",
      sku: "QA-COLA24",
      barcode: null,
      kind: "STANDARD",
      isActive: true,
      parentProductId: null,
      parent: null,
      unitsPerBox: 24,
      unit: "case",
      packLabel: null,
      baseUnitLabel: null,
      currentStock: 50,
    };
    const withCola = () => {
      prisma.product.findFirst.mockResolvedValue(COLA);
      prisma.product.findMany.mockResolvedValue([COLA]);
      stock.setState((ids) => ids.map((id) => ({ id, currentStock: 50 })));
    };
    const movements = () => prisma.stockMovement.create.mock.calls.map((c: any[]) => c[0].data);

    it("REG-B98 (T-B98): a comma-thousands figure is read exactly, and a non-numeric one skips the row instead of zeroing stock", async () => {
      withCola();
      const csv =
        "Item Name,SKU,Closing Stock\n" +
        'QA Cola 24pk,QA-COLA24,"2,100.00"\n' +
        "QA Cola 24pk,QA-COLA24,N/A\n";

      const result: any = await service.importInventory(Buffer.from(csv), "user-1");

      // The NaN-vs-0 contract is load-bearing: an unparseable cell must skip the row, never write the stock to 0.
      expect(result.updated).toBe(1);
      expect(result.skipped).toBe(1);
      expect(movements()).toHaveLength(1);
      expect(Number(movements()[0].stockAfter)).toBe(2100);
    });

    it("B1562 `Closing stock` header: the stock is set to the file's figure", async () => {
      withCola();

      await service.importInventory(
        Buffer.from("Item Name,SKU,Closing stock\nQA Cola 24pk,QA-COLA24,12\n"),
        "user-1",
      );

      expect(movements()).toHaveLength(1);
      expect(Number(movements()[0].quantity)).toBe(-38);
      expect(Number(movements()[0].stockAfter)).toBe(12);
    });

    it("B1562 blank stock cell: the row is skipped with a reason and the stock is unchanged", async () => {
      withCola();

      const result: any = await service.importInventory(
        Buffer.from("Item Name,SKU,Closing Stock\nQA Cola 24pk,QA-COLA24,\n"),
        "user-1",
      );

      expect(movements()).toHaveLength(0);
      expect(result.updated).toBe(0);
      expect(result.skipped).toBe(1);
      expect(result.errors).toEqual([
        "QA Cola 24pk: blank Closing Stock cell; stock left as it is",
      ]);
    });

    it("no stock column: a 400 naming the accepted headers, nothing written", async () => {
      withCola();

      await expect(
        service.importInventory(Buffer.from("Item Name,SKU\nQA Cola 24pk,QA-COLA24\n"), "user-1"),
      ).rejects.toThrow(/No stock column.*Closing Stock.*Stock On Hand/);
      expect(movements()).toHaveLength(0);
    });

    it("two stock columns: a 400 naming both and the accepted headers, nothing written", async () => {
      withCola();

      await expect(
        service.importInventory(
          Buffer.from("Item Name,SKU,Closing Stock,Stock\nQA Cola 24pk,QA-COLA24,12,13\n"),
          "user-1",
        ),
      ).rejects.toThrow(/2 stock columns \(Closing Stock, Stock\)\. Keep one of: Closing Stock/);
      expect(movements()).toHaveLength(0);
    });

    it("B1565 unknown item: nothing is created and the row is listed as unmatched", async () => {
      // no product in the tenant (findFirst null, findMany [] by default)
      const result: any = await service.importInventory(
        Buffer.from("Item Name,SKU,Closing Stock\nQA New Gum,QA-GUM-1,30\n"),
        "user-1",
      );

      expect(result.created).toBe(0);
      expect(prisma.product.create).not.toHaveBeenCalled();
      expect(movements()).toHaveLength(0);
      expect(result.skipped).toBe(1);
      expect(result.unmatched).toEqual([
        { row: 2, label: "QA New Gum", reason: "matched no product" },
      ]);
    });

    it("C11 keyword row: a code-less row named like a summary line is skipped WITH its reason", async () => {
      const result: any = await service.importInventory(
        Buffer.from("Item Name,SKU,Closing Stock\nQA Purchase Pads,,40\n"),
        "user-1",
      );

      expect(result.skipped).toBe(1);
      expect(result.errors).toEqual([
        'QA Purchase Pads: name contains "invoice", "purchase" or "account", read as a report summary row; add its SKU to count it',
      ]);
    });

    it("REG-B98 (T-B98): a comma/currency Balance Due drives PAID vs PARTIAL, and an absent Balance Due still falls back to the Zoho status label", async () => {
      prisma.customer.findMany.mockResolvedValue([{ id: "cust-1", businessName: "Acme Corp" }]);

      const csv =
        "Invoice Number,Customer Name,Invoice Date,Total,Balance Due,Invoice Status\n" +
        'INV-5001,Acme Corp,2026-09-15,"2,000.00","$0.00",\n' +
        'INV-5002,Acme Corp,2026-09-15,"2,000.00","$772.50",\n' +
        'INV-5003,Acme Corp,2026-09-15,"2,000.00",,Overdue\n';

      await service.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER);

      const calls = prisma.invoice.create.mock.calls as any[];
      const byNumber = (num: string) =>
        calls.find((c) => c[0].data.invoiceNumber === num)?.[0].data;

      // Comma-thousands "0.00" reads as fully paid (fully paid, balance ~0).
      expect(byNumber("INV-5001")?.status).toBe(InvoiceStatus.PAID);
      // Currency-symbol "$772.50" reads as a genuine partial balance.
      expect(byNumber("INV-5002")?.status).toBe(InvoiceStatus.PARTIAL);
      // An EMPTY Balance Due cell (the column exists) → the `|| "NaN"` absence
      // sentinel must still fall back to the Zoho label.
      expect(byNumber("INV-5003")?.status).toBe(InvoiceStatus.OVERDUE);
    });
  });

  describe("REG-B779 — the synthetic PAID/PARTIAL payment amount is rounded to the cent", () => {
    it("REG-B779: a PARTIAL invoice's synthetic payment (total - balanceDue) is cent-exact, not a float artifact", async () => {
      prisma.customer.findMany.mockResolvedValue([{ id: "cust-1", businessName: "Acme Corp" }]);

      // 100.10 - 55.33 === 44.769999999999996 in plain JS float subtraction —
      // both operands are already individually cent-rounded by parseImportMoney,
      // so this artifact comes ONLY from the subtraction itself.
      const csv =
        "Invoice Number,Customer Name,Invoice Date,Total,Balance Due,Invoice Status\n" +
        "INV-7791,Acme Corp,2026-09-15,100.10,55.33,Overdue\n";

      await service.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
      const invoiceData = (prisma.invoice.create.mock.calls[0][0] as any).data;
      expect(invoiceData.status).toBe(InvoiceStatus.PARTIAL);

      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      const paymentData = (prisma.invoicePayment.create.mock.calls[0][0] as any).data;
      expect(paymentData.amount).toBe(44.77);
      expect(paymentData.amount).not.toBe(44.769999999999996);
    });
  });

  describe("REG-B99 — payments dedupe with snapshot semantics", () => {
    it("REG-B99 (T-B99): a re-uploaded payments row (no InvoicePayment ID) dedupes against history without re-flipping statuses, while two identical rows in one file both import", async () => {
      // Stateful invoice fake so the post-loop status recalc really runs on BOTH
      // passes. Each invoice totals 1000 and the file pays 500, so a regressed
      // dedupe would double-record to 1000 and flip the invoice to PAID — the
      // exact user harm B99 names.
      const invoiceStore: Record<string, any> = {
        "inv-1": {
          id: "inv-1",
          invoiceNumber: "INV-9001",
          total: 1000,
          status: InvoiceStatus.SENT,
          dueDate: null,
          paidAt: null,
        },
        "inv-2": {
          id: "inv-2",
          invoiceNumber: "INV-9002",
          total: 1000,
          status: InvoiceStatus.SENT,
          dueDate: null,
          paidAt: null,
        },
      };
      prisma.invoice.findFirst.mockImplementation(
        async ({ where }: any) =>
          Object.values(invoiceStore).find((i) => i.invoiceNumber === where.invoiceNumber) ?? null,
      );

      // A tiny stateful fake so a "re-upload" genuinely sees the payment the
      // previous run wrote, the way a real Postgres re-read would.
      const paymentStore: any[] = [];
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        // `status` is not written by the importer — schema.prisma defaults
        // InvoicePayment.status to PAID, so every row it creates is CONFIRMED.
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });
      prisma.invoicePayment.findFirst.mockResolvedValue(null); // no InvoicePayment ID on any row

      // The recalc reads every invoice with its payments, then writes the changed
      // ones through `$transaction([...updates])` — the array form, not a callback.
      prisma.invoice.findMany.mockImplementation(async () =>
        Object.values(invoiceStore).map((inv) => ({
          ...inv,
          payments: paymentStore.filter((p) => p.invoiceId === inv.id),
        })),
      );
      prisma.invoice.update.mockImplementation(async ({ where, data }: any) => {
        Object.assign(invoiceStore[where.id], data);
        return invoiceStore[where.id];
      });
      // SA-424 N2: the end sweep is a compare-and-set on the status it read.
      prisma.invoice.updateMany.mockImplementation(async ({ where, data }: any) => {
        const inv = invoiceStore[where.id];
        if (!inv || inv.status !== where.status) return { count: 0 };
        Object.assign(inv, data);
        return { count: 1 };
      });
      const transaction = prisma.$transaction as unknown as jest.Mock;
      transaction.mockImplementation(async (ops: any) => Promise.all(ops));

      // ── Re-upload: the exact same single-row file imported twice ───────────
      const reuploadCsv =
        "Invoice Number,Amount Applied to Invoice,Mode,Date\n" +
        "INV-9001,500.00,Cash,2026-02-10\n";

      const firstRun = await service.importPayments(
        Buffer.from(reuploadCsv),
        "user-1",
        TEST_RECORDER,
      );
      expect(firstRun.imported).toBe(1);
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      // 500 of a 1000 invoice — the recalc flips SENT → PARTIAL exactly once.
      expect(invoiceStore["inv-1"].status).toBe(InvoiceStatus.PARTIAL);
      const invoiceWritesAfterFirstRun = prisma.invoice.update.mock.calls.length;
      const recalcTxAfterFirstRun = transaction.mock.calls.length;

      const secondRun = await service.importPayments(
        Buffer.from(reuploadCsv),
        "user-1",
        TEST_RECORDER,
      );
      expect(secondRun.imported).toBe(0);
      expect(secondRun.duplicates).toBe(1);
      // No second create call — the dedupe must fire BEFORE any write.
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      // …and statuses are not double-flipped: the surviving single 500 payment
      // still recomputes to PARTIAL, so the recalc writes nothing on this run.
      expect(invoiceStore["inv-1"].status).toBe(InvoiceStatus.PARTIAL);
      expect(invoiceStore["inv-1"].paidAt).toBeNull();
      expect(prisma.invoice.update.mock.calls.length).toBe(invoiceWritesAfterFirstRun);
      expect(transaction.mock.calls.length).toBe(recalcTxAfterFirstRun);

      // ── Snapshot semantics: two identical LEGIT rows in ONE file both import ──
      const twoRowCsv =
        "Invoice Number,Amount Applied to Invoice,Mode,Date\n" +
        "INV-9002,100.00,Cash,2026-02-01\n" +
        "INV-9002,100.00,Cash,2026-02-01\n";

      const thirdRun = await service.importPayments(
        Buffer.from(twoRowCsv),
        "user-1",
        TEST_RECORDER,
      );
      expect(thirdRun.imported).toBe(2);
      expect(thirdRun.duplicates).toBe(0);
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(3); // 1 (run 1) + 2 (run 3)
      expect(invoiceStore["inv-2"].status).toBe(InvoiceStatus.PARTIAL);
    });

    it("REG-B99 (T-B99): the synthetic zoho-import placeholder is replaced by the real payment, never treated as a duplicate of it", async () => {
      prisma.invoice.findMany.mockResolvedValue([]); // status recalc is not under test here
      prisma.invoice.findFirst.mockResolvedValue({ id: "inv-3", invoiceNumber: "INV-9003" });
      prisma.invoicePayment.findFirst.mockResolvedValue(null); // no InvoicePayment ID on the row

      // importInvoices already wrote the placeholder for this PAID invoice:
      // same amount, method OTHER, createdAt = the invoice's payment date.
      const paymentStore: any[] = [
        {
          id: "pay-placeholder",
          invoiceId: "inv-3",
          amount: 100,
          method: "OTHER",
          reference: "zoho-import",
          notes: "Imported from Zoho",
          status: "PAID",
          createdAt: new Date("2026-06-01"),
        },
      ];
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.delete.mockImplementation(async ({ where }: any) => {
        const i = paymentStore.findIndex((p) => p.id === where.id);
        return paymentStore.splice(i, 1)[0];
      });
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });

      // Blank Mode maps to OTHER — exactly the placeholder's method — and the
      // date matches, so an unfiltered snapshot would call this a duplicate.
      const csv =
        "Invoice Number,Amount Applied to Invoice,Mode,Date,Reference Number\n" +
        "INV-9003,100.00,,2026-06-01,CHK-4471\n";

      const result = (await service.importPayments(
        Buffer.from(csv),
        "user-1",
        TEST_RECORDER,
      )) as any;

      expect(result.imported).toBe(1);
      expect(result.duplicates).toBe(0);
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      const created = (prisma.invoicePayment.create.mock.calls[0][0] as any).data;
      expect(created.reference).toBe("CHK-4471");
      // The placeholder is gone; only the real payment survives.
      expect(paymentStore).toHaveLength(1);
      expect(paymentStore[0].reference).toBe("CHK-4471");
    });

    it("REG-B99 (T-B99): one history row dedupes AT MOST ONE incoming row — the second identical real payment still imports", async () => {
      // The file holds two identical legitimate $500 CASH rows for one invoice.
      // On the operator's first upload row 1 persisted and row 2 hit the per-row
      // catch, so history holds ONE of them. They re-upload the same file (the
      // documented recovery): row 1 must dedupe against that single history row
      // and row 2 — a real payment that was never recorded — must land. A
      // snapshot match that is not consumed lets that one history row absorb
      // BOTH rows, reporting "0 imported, 2 duplicates" and losing $500.
      const invoice = {
        id: "inv-4",
        invoiceNumber: "INV-9004",
        total: 1000,
        status: InvoiceStatus.PARTIAL,
        dueDate: null,
        paidAt: null,
      };
      prisma.invoice.findFirst.mockResolvedValue(invoice);

      const paymentStore: any[] = [
        {
          id: "pay-history",
          invoiceId: "inv-4",
          amount: 500,
          method: "CASH",
          reference: null,
          status: "PAID",
          createdAt: new Date("2026-03-01"),
        },
      ];
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });
      prisma.invoicePayment.findFirst.mockResolvedValue(null); // no InvoicePayment ID on any row

      prisma.invoice.findMany.mockImplementation(async () => [
        { ...invoice, payments: paymentStore.filter((p) => p.invoiceId === invoice.id) },
      ]);
      prisma.invoice.update.mockImplementation(async ({ data }: any) => {
        Object.assign(invoice, data);
        return invoice;
      });
      // SA-424 N2: the end sweep is a compare-and-set on the status it read.
      prisma.invoice.updateMany.mockImplementation(async ({ where, data }: any) => {
        if (invoice.status !== where.status) return { count: 0 };
        Object.assign(invoice, data);
        return { count: 1 };
      });
      (prisma.$transaction as unknown as jest.Mock).mockImplementation(async (ops: any) =>
        Promise.all(ops),
      );

      const csv =
        "Invoice Number,Amount Applied to Invoice,Mode,Date\n" +
        "INV-9004,500.00,Cash,2026-03-01\n" +
        "INV-9004,500.00,Cash,2026-03-01\n";

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.duplicates).toBe(1);
      expect(result.imported).toBe(1);
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      // The money is whole again: 500 (history) + 500 (the recovered row).
      expect(paymentStore).toHaveLength(2);
      expect(paymentStore.reduce((s, p) => s + Number(p.amount), 0)).toBe(1000);
      expect(invoice.status).toBe(InvoiceStatus.PAID);
    });

    it("REG-B99 (T-B99): the post-import recalc counts CONFIRMED payments only — a DRAFT payment covering the full total never flips an invoice to PAID", async () => {
      // The uploaded file touches INV-9007 alone, but the recalc sweeps EVERY
      // invoice in the tenant — so an unrelated upload must not settle invoices
      // on the strength of unconfirmed money. Only `status === "PAID"` counts
      // (../invoices/payment-predicates.ts, campaign batch F03).
      const draftCovered = {
        id: "inv-draft",
        invoiceNumber: "INV-9005",
        total: 1000,
        status: InvoiceStatus.SENT,
        dueDate: null,
        paidAt: null,
      };
      const confirmedCovered = {
        id: "inv-confirmed",
        invoiceNumber: "INV-9006",
        total: 1000,
        status: InvoiceStatus.SENT,
        dueDate: null,
        paidAt: null,
      };
      // One cent short of the total: PAID slack is a tenth of a cent
      // (InvoicesService.recomputeStatus), not a whole cent.
      const centShort = {
        id: "inv-short",
        invoiceNumber: "INV-9008",
        total: 1000,
        status: InvoiceStatus.SENT,
        dueDate: null,
        paidAt: null,
      };
      const target = {
        id: "inv-target",
        invoiceNumber: "INV-9007",
        total: 250,
        status: InvoiceStatus.SENT,
        dueDate: null,
        paidAt: null,
      };
      const invoiceStore = [draftCovered, confirmedCovered, centShort, target];

      const paymentStore: any[] = [
        {
          id: "pay-draft",
          invoiceId: "inv-draft",
          amount: 1000,
          method: "CHECK",
          reference: null,
          status: "DRAFT", // an unconfirmed bulk bank-reconciliation row
          createdAt: new Date("2026-04-01"),
        },
        {
          id: "pay-confirmed",
          invoiceId: "inv-confirmed",
          amount: 1000,
          method: "CHECK",
          reference: null,
          status: "PAID",
          createdAt: new Date("2026-04-01"),
        },
        {
          id: "pay-short",
          invoiceId: "inv-short",
          amount: 999.99,
          method: "CHECK",
          reference: null,
          status: "PAID",
          createdAt: new Date("2026-04-01"),
        },
      ];

      prisma.invoice.findFirst.mockImplementation(
        async ({ where }: any) =>
          invoiceStore.find((i) => i.invoiceNumber === where.invoiceNumber) ?? null,
      );
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });
      prisma.invoicePayment.findFirst.mockResolvedValue(null); // no InvoicePayment ID on the row
      prisma.invoice.findMany.mockImplementation(async () =>
        invoiceStore.map((inv) => ({
          ...inv,
          payments: paymentStore.filter((p) => p.invoiceId === inv.id),
        })),
      );
      prisma.invoice.update.mockImplementation(async ({ where, data }: any) => {
        const inv = invoiceStore.find((i) => i.id === where.id)!;
        Object.assign(inv, data);
        return inv;
      });
      // SA-424 N2: the end sweep is a compare-and-set on the status it read.
      prisma.invoice.updateMany.mockImplementation(async ({ where, data }: any) => {
        const inv = invoiceStore.find((i) => i.id === where.id);
        if (!inv || inv.status !== where.status) return { count: 0 };
        Object.assign(inv, data);
        return { count: 1 };
      });
      (prisma.$transaction as unknown as jest.Mock).mockImplementation(async (ops: any) =>
        Promise.all(ops),
      );

      const csv =
        "Invoice Number,Amount Applied to Invoice,Mode,Date\n" +
        "INV-9007,100.00,Cash,2026-04-10\n";

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.imported).toBe(1);
      // The unconfirmed payment is NOT collected money: the invoice stays SENT.
      expect(draftCovered.status).toBe(InvoiceStatus.SENT);
      expect(draftCovered.paidAt).toBeNull();
      // The confirmed one settles, so the recalc itself still works.
      expect(confirmedCovered.status).toBe(InvoiceStatus.PAID);
      // A cent short is NOT paid.
      expect(centShort.status).toBe(InvoiceStatus.PARTIAL);
      // …and the row this file actually paid partly settles as normal.
      expect(target.status).toBe(InvoiceStatus.PARTIAL);
    });

    it("REG-B99 (T-B99): the pre-run snapshot is keyed PER INVOICE — one invoice's history never dedupes another invoice's row", async () => {
      // One file, two different invoices, one $500 CASH row each. Invoice A already
      // holds that payment (a re-upload), invoice B holds nothing (a brand-new
      // payment). Correct: B's row imports, A's row dedupes. A single FLAT snapshot
      // shared by every invoice would cross-contaminate the two — whichever invoice
      // is seen first would decide the fate of both, so a real payment is either
      // swallowed or double-recorded. The row order below (B first) is deliberate:
      // it makes the flat-snapshot failure surface as B's empty history letting A's
      // re-uploaded row through a second time.
      const invoiceA = {
        id: "inv-a",
        invoiceNumber: "INV-9101",
        total: 5000,
        status: InvoiceStatus.PARTIAL,
        dueDate: null,
        paidAt: null,
      };
      const invoiceB = {
        id: "inv-b",
        invoiceNumber: "INV-9102",
        total: 5000,
        status: InvoiceStatus.SENT,
        dueDate: null,
        paidAt: null,
      };
      const invoiceStore = [invoiceA, invoiceB];
      prisma.invoice.findFirst.mockImplementation(
        async ({ where }: any) =>
          invoiceStore.find((i) => i.invoiceNumber === where.invoiceNumber) ?? null,
      );

      // Only invoice A has history; invoice B has none at all.
      const paymentStore: any[] = [
        {
          id: "pay-a-history",
          invoiceId: "inv-a",
          amount: 500,
          method: "CASH",
          reference: null,
          status: "PAID",
          createdAt: new Date("2026-07-01"),
        },
      ];
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });
      prisma.invoicePayment.findFirst.mockResolvedValue(null); // no InvoicePayment ID on any row
      prisma.invoice.findMany.mockResolvedValue([]); // status recalc is not under test here

      const csv =
        "Invoice Number,Amount Applied to Invoice,Mode,Date\n" +
        "INV-9102,500.00,Cash,2026-07-01\n" +
        "INV-9101,500.00,Cash,2026-07-01\n";

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.imported).toBe(1);
      expect(result.duplicates).toBe(1);
      // Exactly one write, and it belongs to the invoice with NO history.
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      expect((prisma.invoicePayment.create.mock.calls[0][0] as any).data.invoiceId).toBe("inv-b");
      // Each invoice ends with exactly one $500 payment — none lost, none doubled.
      expect(paymentStore.filter((p) => p.invoiceId === "inv-a")).toHaveLength(1);
      expect(paymentStore.filter((p) => p.invoiceId === "inv-b")).toHaveLength(1);
      // Each invoice loaded its OWN history exactly once.
      // (the placeholder lookup, which carries a `reference`, is not a history load)
      const loads = prisma.invoicePayment.findMany.mock.calls.filter(
        ([a]: any[]) => a.where.reference === undefined,
      );
      expect(loads).toHaveLength(2);
    });

    it("REG-B99 (T-B99): a VOID payment in history is not collected money — an identical incoming row imports instead of being deduped away", async () => {
      // The operator's earlier check bounced and was voided. They re-record the
      // payment (same amount, same method, same day). A VOID row is money that was
      // never collected, so it must not stand in as the incoming row's duplicate —
      // deduping against it would silently drop the replacement payment.
      const invoice = {
        id: "inv-void",
        invoiceNumber: "INV-9201",
        total: 1000,
        status: InvoiceStatus.SENT,
        dueDate: null,
        paidAt: null,
      };
      prisma.invoice.findFirst.mockResolvedValue(invoice);

      const paymentStore: any[] = [
        {
          id: "pay-bounced",
          invoiceId: "inv-void",
          amount: 500,
          method: "CHECK",
          reference: "CHK-9001",
          status: "VOID", // the bounced check
          createdAt: new Date("2026-05-01"),
        },
      ];
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });
      prisma.invoicePayment.findFirst.mockResolvedValue(null); // no InvoicePayment ID on the row
      prisma.invoice.findMany.mockResolvedValue([]); // status recalc is not under test here

      const csv =
        "Invoice Number,Amount Applied to Invoice,Mode,Date,Reference Number\n" +
        "INV-9201,500.00,Check,2026-05-01,CHK-9002\n";

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.imported).toBe(1);
      expect(result.duplicates).toBe(0);
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      expect((prisma.invoicePayment.create.mock.calls[0][0] as any).data.reference).toBe(
        "CHK-9002",
      );
      // The voided row stays put; the replacement is recorded beside it.
      expect(paymentStore).toHaveLength(2);
    });

    it("REG-B99 (T-B99): a row whose InvoicePayment ID is already a payment reference on the invoice is SKIPPED by the reference check, not counted as an amount/date duplicate", async () => {
      // ID-bearing rows take the reference branch. The row below ALSO collides with
      // history on amount/method/date, so if that branch were bypassed the fallback
      // would classify it as a `duplicates` hit instead — a different tally the
      // operator reads on the import summary.
      const invoice = {
        id: "inv-zoho",
        invoiceNumber: "INV-9301",
        total: 1000,
        status: InvoiceStatus.PARTIAL,
        dueDate: null,
        paidAt: null,
      };
      prisma.invoice.findFirst.mockResolvedValue(invoice);

      const existing = {
        id: "pay-zoho-history",
        invoiceId: "inv-zoho",
        amount: 500,
        method: "CASH",
        reference: "PAY-778899",
        status: "PAID",
        createdAt: new Date("2026-08-01"),
      };
      const paymentStore: any[] = [existing];
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.findFirst.mockImplementation(
        async ({ where }: any) =>
          // W-1573: honour the query's `status` filter the way Postgres would.
          paymentStore.find(
            (p) =>
              p.invoiceId === where.invoiceId &&
              p.reference === where.reference &&
              statusMatches(where.status, p.status),
          ) ?? null,
      );
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });
      prisma.invoice.findMany.mockResolvedValue([]); // status recalc is not under test here

      const csv =
        "Invoice Number,InvoicePayment ID,Amount Applied to Invoice,Mode,Date\n" +
        "INV-9301,PAY-778899,500.00,Cash,2026-08-01\n";

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      // The reference branch increments `skipped`, NOT `duplicates`.
      expect(result.skipped).toBe(1);
      expect(result.duplicates).toBe(0);
      expect(result.imported).toBe(0);
      expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
      // W-1469 H-1: the dedupe reads non-VOID rows only (row 498 DEDUPE_STATUSES). W-1573: the
      // set is pinned, not the order DEDUPE_STATUSES happens to list it in.
      expect(prisma.invoicePayment.findFirst).toHaveBeenCalledTimes(1);
      const { where: dupWhere } = (prisma.invoicePayment.findFirst.mock.calls[0] as any)[0];
      expect(dupWhere).toEqual({
        invoiceId: "inv-zoho",
        reference: "PAY-778899",
        status: { in: expect.any(Array) },
      });
      expect([...dupWhere.status.in].sort()).toEqual(["DRAFT", "PAID", "PENDING"]);
      expect(paymentStore).toHaveLength(1);
    });

    it("REG-W1573 (T-B99): an ID-bearing row whose InvoicePayment ID is only on a VOID row imports (the reference check reads DEDUPE_STATUSES)", async () => {
      // The fake honours `status`, so a reference check that dropped its status filter would find
      // the voided row and skip the real payment.
      const invoice = {
        id: "inv-zoho-void",
        invoiceNumber: "INV-9303",
        total: 1000,
        status: InvoiceStatus.SENT,
        dueDate: null,
        paidAt: null,
      };
      prisma.invoice.findFirst.mockResolvedValue(invoice);
      const paymentStore: any[] = [
        {
          id: "pay-voided",
          invoiceId: "inv-zoho-void",
          amount: 500,
          method: "CASH",
          reference: "PAY-445566",
          status: "VOID",
          createdAt: new Date("2026-08-01"),
        },
      ];
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.findFirst.mockImplementation(
        async ({ where }: any) =>
          paymentStore.find(
            (p) =>
              p.invoiceId === where.invoiceId &&
              p.reference === where.reference &&
              statusMatches(where.status, p.status),
          ) ?? null,
      );
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });
      prisma.invoice.findMany.mockResolvedValue([]); // status recalc is not under test here

      const csv =
        "Invoice Number,InvoicePayment ID,Amount Applied to Invoice,Mode,Date\n" +
        "INV-9303,PAY-445566,500.00,Cash,2026-08-01\n";

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.imported).toBe(1);
      expect(result.skipped).toBe(0);
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      expect(paymentStore).toHaveLength(2);
    });

    it("REG-W1573 (T-B99): the amount/date fallback reads DEDUPE_STATUSES too: a row in any other status is not a duplicate", async () => {
      // The fallback snapshot must use the same status set as the reference check. Today the
      // enum's only non-dedupe status is VOID; a status added later (stood in for here by a value
      // outside DEDUPE_STATUSES) must not dedupe a real payment away either. A filter written as
      // `status !== "VOID"` lets it through.
      const invoice = {
        id: "inv-other",
        invoiceNumber: "INV-9304",
        total: 1000,
        status: InvoiceStatus.SENT,
        dueDate: null,
        paidAt: null,
      };
      prisma.invoice.findFirst.mockResolvedValue(invoice);
      const paymentStore: any[] = [
        {
          id: "pay-other",
          invoiceId: "inv-other",
          amount: 500,
          method: "CHECK",
          reference: "CHK-7001",
          status: "REFUNDED", // not a PaymentStatus today; outside DEDUPE_STATUSES
          createdAt: new Date("2026-05-01"),
        },
      ];
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });
      prisma.invoicePayment.findFirst.mockResolvedValue(null); // no InvoicePayment ID on the row
      prisma.invoice.findMany.mockResolvedValue([]); // status recalc is not under test here

      const csv =
        "Invoice Number,Amount Applied to Invoice,Mode,Date,Reference Number\n" +
        "INV-9304,500.00,Check,2026-05-01,CHK-7002\n";

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.imported).toBe(1);
      expect(result.duplicates).toBe(0);
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      expect(paymentStore).toHaveLength(2);
    });

    it("REG-B99 (T-B99): an ID-bearing row with a NEW InvoicePayment ID imports even when its amount/method/date collide with history", async () => {
      // A second, genuinely distinct payment of the same amount and method on the
      // same day, carrying its own Zoho id. The external id is authoritative: it
      // says this is NOT the row already on file, so the amount/date fallback must
      // never get a say and the payment must land.
      const invoice = {
        id: "inv-zoho2",
        invoiceNumber: "INV-9302",
        total: 2000,
        status: InvoiceStatus.PARTIAL,
        dueDate: null,
        paidAt: null,
      };
      prisma.invoice.findFirst.mockResolvedValue(invoice);

      const paymentStore: any[] = [
        {
          id: "pay-zoho2-history",
          invoiceId: "inv-zoho2",
          amount: 500,
          method: "CASH",
          reference: "PAY-111111",
          status: "PAID",
          createdAt: new Date("2026-08-02"),
        },
      ];
      prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
        paymentStore.filter(
          (p) =>
            p.invoiceId === where.invoiceId &&
            (where.reference === undefined || p.reference === where.reference),
        ),
      );
      prisma.invoicePayment.findFirst.mockImplementation(
        async ({ where }: any) =>
          paymentStore.find(
            (p) => p.invoiceId === where.invoiceId && p.reference === where.reference,
          ) ?? null,
      );
      prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
        const rec = { id: `pay-${paymentStore.length + 1}`, status: "PAID", ...data };
        paymentStore.push(rec);
        return rec;
      });
      prisma.invoice.findMany.mockResolvedValue([]); // status recalc is not under test here

      const csv =
        "Invoice Number,InvoicePayment ID,Amount Applied to Invoice,Mode,Date\n" +
        "INV-9302,PAY-222222,500.00,Cash,2026-08-02\n";

      const result = await service.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.imported).toBe(1);
      expect(result.duplicates).toBe(0);
      expect(result.skipped).toBe(0);
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
      const created = (prisma.invoicePayment.create.mock.calls[0][0] as any).data;
      // The Zoho id is stored as the reference so the NEXT re-upload dedupes on it.
      expect(created.reference).toBe("PAY-222222");
      expect(created.amount).toBe(500);
      // Both payments are on the books: 500 (history) + 500 (the new one).
      expect(paymentStore).toHaveLength(2);
      expect(paymentStore.reduce((s, p) => s + Number(p.amount), 0)).toBe(1000);
    });
  });

  describe("REG-B268 — a fallback row whose number reservation fails is a labelled error row", () => {
    it("REG-B268-E: importInvoices reports a source-numberless row whose reserveNext throws as ONE error row identified by its 'Invoice ID', and writes no invoice", async () => {
      prisma.customer.findMany.mockResolvedValue([{ id: "cust-1", businessName: "Acme Corp" }]);
      // The number-space is exhausted / contended: reserveNext gives up rather than
      // returning a number. Before B268/D4 the row still carried a synthesized
      // number, so the error line at least named the row; the fix must keep an
      // identifier without one.
      numbering.reserveNext.mockRejectedValue(new ConflictException("could not reserve"));

      // No "Invoice Number" column at all — the fallback branch, keyed on "Invoice ID".
      const csv =
        "Invoice ID,Customer Name,Invoice Date,Total,Invoice Status\nA1,Acme Corp,2026-09-15,100,Open\n";

      const result = await service.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.imported).toBe(0);
      expect(result.updated).toBe(0);
      expect(result.skipped).toBe(1);
      expect(prisma.invoice.create).not.toHaveBeenCalled();
      expect(prisma.invoice.update).not.toHaveBeenCalled();
      expect(result.errors).toHaveLength(1);
      // The row is identifiable: the label carries the CSV's own id and the line
      // never degenerates to a bare ": import failed".
      expect(result.errors[0]).toContain("A1");
      expect(result.errors[0].startsWith(":")).toBe(false);
    });
  });

  // F5 (REG-B268-E, cause-ruling.md §2 D2 follow-up / findings #3 on run 54): a
  // whitespace-only "Invoice ID" cell (a space, a tab, a stray quoted blank) was
  // truthy at grouping, so it grouped and reached the fallback branch with an
  // empty (post-.trim()) `importRef` — which skips the idempotency lookup
  // entirely (`importRef ? findLocalId : null`), so every re-upload of the SAME
  // row minted a FRESH number and duplicated the invoice — the exact B268/D4
  // class the whole file exists to close. Grouping now `.trim()`s the id and
  // rejects an empty result as a reported error row, before any customer/number
  // work runs, so the row is never silently dropped AND never silently minted
  // twice.
  describe("REG-B268-E — whitespace-only Invoice ID is rejected, never minted twice", () => {
    it("a space-only 'Invoice ID' cell is reported as a missing-id error row and mints nothing, on either import", async () => {
      prisma.customer.findMany.mockResolvedValue([{ id: "cust-1", businessName: "Acme Corp" }]);

      // A single space in the "Invoice ID" column — truthy before `.trim()`.
      const csv =
        'Invoice ID,Customer Name,Invoice Date,Total,Invoice Status\n" ",Acme Corp,2026-09-15,100,Open\n';

      const first = await service.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER);
      expect(first.imported).toBe(0);
      expect(first.skipped).toBe(1);
      expect(prisma.invoice.create).not.toHaveBeenCalled();
      expect(numbering.reserveNext).not.toHaveBeenCalled();
      expect(first.errors.some((e) => /missing invoice id/i.test(e))).toBe(true);

      // Re-uploading the SAME file must not mint a second (or first) number —
      // it is rejected identically every time, never duplicated.
      const second = await service.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER);
      expect(second.imported).toBe(0);
      expect(second.skipped).toBe(1);
      expect(prisma.invoice.create).not.toHaveBeenCalled();
      expect(numbering.reserveNext).not.toHaveBeenCalled();
    });

    // Opus re-check fix: the grouping key must trim EACH source separately
    // before the `||` fallback — trimming only the already-joined string let a
    // whitespace-only "Invoice ID" (truthy pre-trim) win over a perfectly
    // valid "Invoice Number" and misreport a healthy row as "missing invoice
    // id". Only a row where BOTH sources are blank after their OWN trim is
    // actually missing.
    it("a whitespace-only 'Invoice ID' alongside a valid 'Invoice Number' still imports normally", async () => {
      prisma.customer.findMany.mockResolvedValue([{ id: "cust-1", businessName: "Acme Corp" }]);
      prisma.invoice.findFirst.mockResolvedValue(null);
      prisma.invoice.create.mockResolvedValue({ id: "inv-1" });

      const csv =
        'Invoice Number,Invoice ID,Customer Name,Invoice Date,Total,Invoice Status\nINV-9001," ",Acme Corp,2026-09-15,100,Open\n';

      const result = await service.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.imported).toBe(1);
      expect(result.errors).toHaveLength(0);
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
      const data = (prisma.invoice.create.mock.calls[0][0] as any).data;
      expect(data.invoiceNumber).toBe("INV-9001");
      // Source-numbered branch — never touches the fallback mint/idempotency path.
      expect(numbering.reserveNext).not.toHaveBeenCalled();
    });

    it("both 'Invoice ID' and 'Invoice Number' whitespace-only is reported as a missing-id error row", async () => {
      prisma.customer.findMany.mockResolvedValue([{ id: "cust-1", businessName: "Acme Corp" }]);

      const csv =
        'Invoice Number,Invoice ID,Customer Name,Invoice Date,Total,Invoice Status\n" "," ",Acme Corp,2026-09-15,100,Open\n';

      const result = await service.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER);

      expect(result.imported).toBe(0);
      expect(result.skipped).toBe(1);
      expect(prisma.invoice.create).not.toHaveBeenCalled();
      expect(result.errors.some((e) => /missing invoice id/i.test(e))).toBe(true);
    });
  });

  describe("REG-B112 — UTF-8 BOM on the first CSV column", () => {
    it("REG-B112 (T-B112): a BOM-prefixed contacts buffer imports with a clean first-column key instead of being skipped", async () => {
      const bomCsv = "\uFEFFCustomer Name\nAcme Distributors\n";

      const result = await service.importContacts(Buffer.from(bomCsv, "utf8"), "user-1");

      expect(result.created).toBe(1);
      expect(result.skipped).toBe(0);
      expect(prisma.customer.create).toHaveBeenCalledTimes(1);
      const data = (prisma.customer.create.mock.calls[0][0] as any).data;
      expect(data.businessName).toBe("Acme Distributors");
    });
  });
});
