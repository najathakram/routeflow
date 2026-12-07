/**
 * B1405: the old invoice importer refuses a QuickBooks sales-export file (the legacy-import adapter's header
 * signature) with a coded 400 and writes nothing, so history is never posted as open balances. A RouteFlow/Zoho-shaped
 * invoice CSV still imports. Synthetic acme rows only.
 */
import { BadRequestException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { SAMPLE_HEADERS, salesCsv } from "../legacy-import/testing/synthetic-sales-file";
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

describe("ImportService.importInvoices: a QuickBooks-shaped file is refused (B1405)", () => {
  let service: ImportService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let customers: {
    assertCustomerCapNotExceeded: jest.Mock;
    maybeStartCustomerGrace: jest.Mock;
    update: jest.Mock;
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    customers = {
      assertCustomerCapNotExceeded: jest.fn().mockResolvedValue(undefined),
      maybeStartCustomerGrace: jest.fn().mockResolvedValue(undefined),
      // B858/B859 harness note: not yet called by ImportService (RC1) — added so this mock is
      // ready for FIX2's commercial-column update path.
      update: jest.fn().mockResolvedValue({ id: "cust-1" }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ImportService,
        { provide: PrismaService, useValue: prisma },
        { provide: VendorBillsService, useValue: { create: jest.fn(), receive: jest.fn() } },
        { provide: CustomersService, useValue: customers },
        // Harness: ImportService injects NumberingService (B267/B269);
        // these suites never exercise a mint, so the mock only satisfies DI.
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue("INV-2026-0001") },
        },
        // Harness: ImportService injects ExternalRefService (B268/D4 re-import
        // idempotency for source-numberless rows). Mocked at the module boundary;
        // `findLocalId` → null means "never imported before", the state every
        // suite here assumes.
        {
          provide: ExternalRefService,
          useValue: {
            findLocalId: jest.fn().mockResolvedValue(null),
            record: jest.fn().mockResolvedValue(undefined),
          },
        },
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
  });

  const ACME_QB_FILE = () =>
    salesCsv([
      ["1001", "Acme Foods", "9/15/2026", "Acme Widget", "", "2", "5.00", "10.00", "AW-1"],
      ["1001", "Acme Foods", "9/15/2026", "Acme Gadget", "", "1", "7.50", "7.50", "AG-1"],
      ["1002", "Acme Market", "9/16/2026", "Acme Widget", "", "3", "5.00", "15.00", "AW-1"],
    ]);
  const writes = () =>
    prisma.invoice.create.mock.calls.length +
    prisma.tenantTransaction.mock.calls.length +
    prisma.customer.create.mock.calls.length;

  it("a QuickBooks sales-export file is refused with a coded 400 and nothing is written", async () => {
    const err: any = await service.importInvoices(ACME_QB_FILE(), "user-1").then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: "IMPORT_QUICKBOOKS_FILE" });
    expect(err.getResponse().message).toContain("QuickBooks");
    expect(writes()).toBe(0);
  });

  it("a QuickBooks file with a leading stray byte is still refused", async () => {
    const lead = salesCsv(
      [["1001", "Acme Foods", "9/15/2026", "Acme Widget", "", "2", "5.00", "10.00", "AW-1"]],
      { lead: [0xa0] },
    );
    await expect(service.importInvoices(lead, "user-1")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(writes()).toBe(0);
  });

  it("a QuickBooks file whose first data row is short is still refused (the header decides, not row 1)", async () => {
    const file = salesCsv([
      ["1001", "Acme Foods", "9/15/2026", "Acme Widget", "", "2", "5.00", "10.00"], // 8 cells: no SKU cell
      ["1001", "Acme Foods", "9/15/2026", "Acme Gadget", "", "1", "7.50", "7.50", "AG-1"],
    ]);
    await expect(service.importInvoices(file, "user-1")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(writes()).toBe(0);
  });

  it("a QuickBooks file with a no-break space before a later header is still refused", async () => {
    const headers = [...SAMPLE_HEADERS];
    headers[2] = " " + headers[2];
    const file = salesCsv(
      [["1001", "Acme Foods", "9/15/2026", "Acme Widget", "", "2", "5.00", "10.00", "AW-1"]],
      { headers },
    );
    await expect(service.importInvoices(file, "user-1")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(writes()).toBe(0);
  });

  it("the refusal says plainly that QuickBooks files cannot be imported on this page", async () => {
    const err: any = await service.importInvoices(ACME_QB_FILE(), "user-1").then(
      () => null,
      (e) => e,
    );
    expect(err.getResponse().message).toBe(
      "QuickBooks files can't be imported on this page. Nothing was imported. Contact support to bring in QuickBooks history.",
    );
  });

  // Seat B (R-2498): the guard decides on a header SIGNATURE, not the exact 9-column order.
  const CELL: Record<string, string> = {
    "Invoice Number": "1001",
    "Customer Name": "Acme Foods",
    "Invoice Date": "9/15/2026",
    "Item Name": "Acme Widget",
    "Item Descripton": "",
    Quantity: "2",
    "Item Price": "5.00",
    Total: "10.00",
    SKU: "AW-1",
  };
  const fileOf = (headers: string[]) => salesCsv([headers.map((h) => CELL[h] ?? "")], { headers });
  const base = [...SAMPLE_HEADERS];
  const variants: [string, string[]][] = [
    ["an empty first column", ["", ...base]],
    ["a trailing empty column", [...base, ""]],
    ["an extra column", [...base, "Memo"]],
    ["reordered columns", [base[1]!, base[0]!, ...base.slice(2)]],
    ["a renamed SKU", base.map((h) => (h === "SKU" ? "Item Code" : h))],
    ["a lower-case header row", base.map((h) => h.toLowerCase())],
  ];
  it.each(variants)("a QuickBooks file with %s is still refused", async (_n, headers) => {
    await expect(service.importInvoices(fileOf(headers), "user-1")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(writes()).toBe(0);
  });

  it("the page's own 8 key columns (no description column) still import", async () => {
    const headers = base.filter((h) => h !== "Item Descripton");
    const res: any = await service.importInvoices(fileOf(headers), "user-1");
    expect(res.imported).toBe(1);
  });

  it("a Zoho-shaped file with an item description and a status column still imports", async () => {
    const headers = [...base, "Invoice Status"];
    const file = salesCsv(
      [headers.map((h) => (h === "Invoice Status" ? "Paid" : (CELL[h] ?? "")))],
      {
        headers,
      },
    );
    const res: any = await service.importInvoices(file, "user-1");
    expect(res.imported).toBe(1);
  });

  // R-2510: only what the importer actually reads exempts a file; QuickBooks' own money-column names still count.
  const withCols = (extra: Record<string, string>, rename: Record<string, string> = {}) => {
    const headers = [...base.map((h) => rename[h] ?? h), ...Object.keys(extra)];
    const cell = (h: string) =>
      extra[h] ?? CELL[Object.keys(rename).find((k) => rename[k] === h) ?? h] ?? "";
    return salesCsv([headers.map(cell)], { headers });
  };
  const refusedCases: [string, () => Buffer][] = [
    ["a Status column the importer ignores", () => withCols({ Status: "Paid" })],
    ["a lower-case balance due column", () => withCols({ "balance due": "0.00" })],
    ["a Balance column with blank cells", () => withCols({ Balance: "" })],
    ["a QuickBooks running Balance column", () => withCols({ Balance: "10.00" })],
    ["a lower-case invoice status column", () => withCols({ "invoice status": "Paid" })],
    ["a blank Invoice Status column", () => withCols({ "Invoice Status": "" })],
    ["Sales Price instead of Item Price", () => withCols({}, { "Item Price": "Sales Price" })],
    ["Rate instead of Item Price", () => withCols({}, { "Item Price": "Rate" })],
    ["Amount instead of Total", () => withCols({}, { Total: "Amount" })],
    ["Qty instead of Quantity", () => withCols({}, { Quantity: "Qty" })],
  ];
  it.each(refusedCases)("a QuickBooks file with %s is still refused", async (_n, mk) => {
    await expect(service.importInvoices(mk(), "user-1")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(writes()).toBe(0);
  });

  it("a file with a non-blank Invoice Status or Balance Due on every invoice still imports", async () => {
    for (const extra of [{ "Invoice Status": "Paid" }, { "Balance Due": "0.00" }]) {
      const res: any = await service.importInvoices(withCols(extra), "user-1");
      expect(res.imported).toBe(1);
    }
  });

  it("a title row above the header and a semicolon file write nothing (pinned, not guarded)", async () => {
    const title = Buffer.from(
      ["Acme Foods,,,,,,,,", ...base.map(() => "")].join(String.fromCharCode(10)),
    );
    const semi = Buffer.from(
      [base.join(";"), base.map((h) => CELL[h] ?? "").join(";")].join(String.fromCharCode(10)),
    );
    for (const f of [title, semi]) {
      const res: any = await service.importInvoices(f, "user-1");
      expect(res.imported).toBe(0);
    }
    expect(writes()).toBe(0);
  });

  it("a RouteFlow-shaped invoice CSV still imports", async () => {
    const res: any = await service.importInvoices(
      Buffer.from(
        [
          "Invoice Number,Customer Name,Total",
          "INV-1,Acme Supply,10",
          "INV-2,Acme Supply,20",
          "",
        ].join("\n"),
      ),
      "user-1",
    );
    expect(res.imported).toBe(2);
  });

  it("a 9-column file with other header names is not mistaken for QuickBooks", async () => {
    const header =
      "Invoice Number,Customer Name,Invoice Date,Item Name,Description,Quantity,Item Price,Total,Invoice Status";
    const res: any = await service.importInvoices(
      Buffer.from(
        [header, "INV-1,Acme Supply,2026-09-15,Acme Widget,,1,10,10,Sent", ""].join("\n"),
      ),
      "user-1",
    );
    expect(res.imported).toBe(1);
  });
});
