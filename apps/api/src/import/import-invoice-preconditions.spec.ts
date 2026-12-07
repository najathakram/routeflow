/**
 * B1405 (panel 2026-12-07, option O5): before any write the old invoice importer judges the decoded rows against what it
 * itself reads and refuses a file that would post a wrong invoice, with a coded 400 that names the invoice and the column.
 * Runs the real ImportService.importInvoices with the house prisma mock. Acme rows only; no snapshots.
 */
import { BadRequestException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import * as fs from "fs";
import * as path from "path";
import { recogniseInvoiceStatus } from "./invoice-import-preconditions";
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

describe("ImportService.importInvoices: preconditions (B1405, B335 invoice slice, qty 0)", () => {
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

  const H8 = [
    "Invoice Number",
    "Customer Name",
    "Invoice Date",
    "Item Name",
    "Quantity",
    "Item Price",
    "Total",
    "SKU",
  ];
  const QB9 = [
    "Invoice Number",
    "Customer Name",
    "Invoice Date",
    "Item Name",
    "Item Descripton",
    "Quantity",
    "Item Price",
    "Total",
    "SKU",
  ];
  const QBD = [
    "Invoice Number",
    "Customer Name",
    "Date",
    "Item",
    "Item Descripton",
    "Qty",
    "Sales Price",
    "Amount",
    "SKU",
  ];
  const NL = String.fromCharCode(10);
  const cell = (v: string) => (/[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const csv = (headers: string[], rows: Record<string, string>[]) =>
    Buffer.from(
      [headers, ...rows.map((r) => headers.map((h) => r[h] ?? ""))]
        .map((r) => r.map(cell).join(","))
        .join(NL) + NL,
    );
  /** One invoice line in the page's key columns; `extra` adds or overrides cells. */
  const line = (n: string, extra: Record<string, string> = {}): Record<string, string> => ({
    "Invoice Number": n,
    "Customer Name": "Acme Foods",
    "Invoice Date": "2026-09-15",
    "Item Name": "Acme Widget",
    Quantity: "2",
    "Item Price": "5.00",
    Total: "10.00",
    SKU: "AW-1",
    ...extra,
  });
  const withStatus = (extra: Record<string, string> = {}) =>
    line("1001", { "Invoice Status": "Open", ...extra });
  const H8S = [...H8, "Invoice Status"];

  const created = () =>
    prisma.invoice.create.mock.calls.map((c: any) => [
      c[0]?.data?.status,
      Number(c[0]?.data?.total),
    ]);
  const writes = () =>
    prisma.invoice.create.mock.calls.length +
    prisma.tenantTransaction.mock.calls.length +
    prisma.customer.create.mock.calls.length;
  /** Runs the import and returns what a reviewer needs to see: the refusal (code, message, problems) or what was created. */
  const run = async (buf: Buffer) => {
    const err: any = await service.importInvoices(buf, "user-1").then(
      () => null,
      (e) => e,
    );
    const body = err instanceof BadRequestException ? (err.getResponse() as any) : null;
    return {
      refused: !!body,
      code: body?.code,
      message: body?.message as string | undefined,
      problems: body?.problems as any[] | undefined,
      created: created(),
      writes: writes(),
    };
  };
  const expectRefused = async (buf: Buffer, ...parts: string[]) => {
    const r = await run(buf);
    expect({ refused: r.refused, code: r.code, created: r.created, writes: r.writes }).toEqual({
      refused: true,
      code: "IMPORT_INVOICE_FILE_REFUSED",
      created: [],
      writes: 0,
    });
    for (const p of parts) expect(r.message).toContain(p);
    expect(r.message).not.toMatch(/QuickBooks/i);
    return r;
  };

  it("a QuickBooks 9-column sales file with no status is refused, 0 writes", async () => {
    await expectRefused(
      csv(QB9, [
        {
          "Invoice Number": "1001",
          "Customer Name": "Acme Foods",
          "Invoice Date": "9/15/2026",
          "Item Name": "Acme Widget",
          Quantity: "2",
          "Item Price": "5.00",
          Total: "10.00",
          SKU: "AW-1",
        },
        {
          "Invoice Number": "1002",
          "Customer Name": "Acme Market",
          "Invoice Date": "9/16/2026",
          "Item Name": "Acme Gadget",
          Quantity: "1",
          "Item Price": "7.50",
          Total: "7.50",
          SKU: "AG-1",
        },
      ]),
      "Invoice 1001",
      "Invoice Status",
    );
  });

  it("QuickBooks Desktop names (Date, Item, Qty, Sales Price, Amount) are refused", async () => {
    await expectRefused(
      csv(QBD, [
        {
          "Invoice Number": "1001",
          "Customer Name": "Acme Foods",
          Date: "9/15/2026",
          Item: "Acme Widget",
          Qty: "2",
          "Sales Price": "5.00",
          Amount: "10.00",
          SKU: "AW-1",
        },
        {
          "Invoice Number": "1002",
          "Customer Name": "Acme Market",
          Date: "9/16/2026",
          Item: "Acme Gadget",
          Qty: "1",
          "Sales Price": "7.50",
          Amount: "7.50",
          SKU: "AG-1",
        },
      ]),
      "Invoice 1001",
    );
  });

  it("a 2-line invoice whose Total differs per row is refused even with Invoice Status Paid", async () => {
    const r = await expectRefused(
      csv(H8S, [
        withStatus({ "Invoice Status": "Paid", Total: "10.00", "Item Price": "5.00" }),
        withStatus({
          "Invoice Status": "Paid",
          Total: "17.50",
          "Item Price": "7.50",
          Quantity: "1",
        }),
      ]),
      "Invoice 1001",
      "Total",
    );
    expect(r.problems?.[0]).toMatchObject({ invoice: "1001", column: "Total" });
  });

  it("two equal lines under a Total of one line are refused", async () => {
    await expectRefused(
      csv(H8S, [
        withStatus({ "Invoice Status": "Paid", Total: "5.00", Quantity: "1" }),
        withStatus({ "Invoice Status": "Paid", Total: "5.00", Quantity: "1" }),
      ]),
      "Invoice 1001",
    );
  });

  it("an unknown status word is refused, naming the word", async () => {
    await expectRefused(
      csv(H8S, [withStatus({ "Invoice Status": "Paid in full" })]),
      "Paid in full",
    );
  });

  it("Pending is refused", async () => {
    await expectRefused(csv(H8S, [withStatus({ "Invoice Status": "Pending" })]), "Pending");
  });

  it("Paid with Balance Due equal to Total is refused", async () => {
    await expectRefused(
      csv(
        [...H8S, "Balance Due"],
        [withStatus({ "Invoice Status": "Paid", "Balance Due": "10.00" })],
      ),
      "Invoice 1001",
    );
  });

  it("Partially Paid with no balance column is refused", async () => {
    await expectRefused(
      csv(H8S, [withStatus({ "Invoice Status": "Partially Paid" })]),
      "Invoice 1001",
    );
  });

  it("a Balance that differs between rows of one invoice is refused", async () => {
    await expectRefused(
      csv(
        [...H8S, "Balance Due"],
        [
          withStatus({
            "Balance Due": "2.50",
            Quantity: "1",
            "Item Price": "5.00",
            Total: "10.00",
          }),
          withStatus({
            "Balance Due": "7.50",
            Quantity: "1",
            "Item Price": "5.00",
            Total: "10.00",
          }),
        ],
      ),
      "Balance Due",
    );
  });

  it("Quantity 0 is refused, not read as 1", async () => {
    await expectRefused(csv(H8S, [withStatus({ Quantity: "0" })]), "Quantity");
  });

  it("a missing Invoice Date is refused, not dated today", async () => {
    await expectRefused(csv(H8S, [withStatus({ "Invoice Date": "" })]), "Invoice Date");
  });

  it("the page's 8 key columns with no Invoice Status are refused with the add-Invoice-Status message", async () => {
    const r = await expectRefused(csv(H8, [line("1001"), line("1002")]));
    expect(r.message).toBe(
      "Nothing was imported. Invoice 1001 has no Invoice Status, so we can't tell whether it's paid or still open (1 other invoice has the same problem). Add an Invoice Status column, such as Paid, Open or Partially Paid, to every invoice, then upload the file again.",
    );
  });

  it("8 key columns + bare Balance are refused with a message naming Balance Due", async () => {
    await expectRefused(
      csv([...H8, "Balance"], [line("1001", { Balance: "0.00" })]),
      "Balance Due",
    );
  });

  // --- guards: these import today and must keep importing -----------------------------------------------
  it("guard: a Zoho row with SubTotal 100, Shipping 5, Total 113, Balance Due 0, Paid imports PAID 113", async () => {
    const headers = [...H8S, "SubTotal", "Shipping Charge", "Balance Due"];
    const r = await run(
      csv(headers, [
        withStatus({
          "Invoice Status": "Paid",
          Quantity: "1",
          "Item Price": "100.00",
          SubTotal: "100.00",
          "Shipping Charge": "5.00",
          Total: "113.00",
          "Balance Due": "0.00",
        }),
      ]),
    );
    expect({ refused: r.refused, created: r.created }).toEqual({
      refused: false,
      created: [["PAID", 113]],
    });
  });

  it("guard: 8 key columns + Balance Due imports PAID 17.5 and SENT 15", async () => {
    const r = await run(
      csv(
        [...H8, "Balance Due"],
        [
          line("1001", {
            Quantity: "1",
            "Item Price": "17.50",
            Total: "17.50",
            "Balance Due": "0.00",
          }),
          line("1002", {
            Quantity: "1",
            "Item Price": "15.00",
            Total: "15.00",
            "Balance Due": "15.00",
          }),
        ],
      ),
    );
    expect({ refused: r.refused, created: r.created }).toEqual({
      refused: false,
      created: [
        ["PAID", 17.5],
        ["SENT", 15],
      ],
    });
  });

  it("guard: Invoice Status Open with the Total repeated on 2 rows imports SENT at the Total", async () => {
    const r = await run(
      csv(H8S, [
        withStatus({ Total: "10.00", Quantity: "1" }),
        withStatus({ Total: "10.00", Quantity: "1" }),
      ]),
    );
    expect({ refused: r.refused, created: r.created }).toEqual({
      refused: false,
      created: [["SENT", 10]],
    });
  });

  it("guard: Overdue with Balance Due 0.00 imports PAID", async () => {
    const r = await run(
      csv(
        [...H8S, "Balance Due"],
        [
          withStatus({
            "Invoice Status": "Overdue",
            "Balance Due": "0.00",
            Quantity: "1",
            "Item Price": "10.00",
          }),
        ],
      ),
    );
    expect({ refused: r.refused, created: r.created }).toEqual({
      refused: false,
      created: [["PAID", 10]],
    });
  });

  it.each(["Unpaid", "Viewed"])("guard: status %s imports SENT", async (word) => {
    const r = await run(csv(H8S, [withStatus({ "Invoice Status": word })]));
    expect({ refused: r.refused, created: r.created }).toEqual({
      refused: false,
      created: [["SENT", 10]],
    });
  });

  it("guard: a line-less group with a status imports as before", async () => {
    const r = await run(
      csv(
        ["Invoice Number", "Customer Name", "Invoice Date", "Total", "Invoice Status"],
        [
          {
            "Invoice Number": "1001",
            "Customer Name": "Acme Foods",
            "Invoice Date": "2026-09-15",
            Total: "10.00",
            "Invoice Status": "Open",
          },
        ],
      ),
    );
    expect({ refused: r.refused, created: r.created }).toEqual({
      refused: false,
      created: [["SENT", 10]],
    });
  });

  it("guard: a title-row file and a semicolon file write nothing (kept pins)", async () => {
    const title = Buffer.from(["Acme Foods,,,,,,,,", H8.join(","), ""].join(NL));
    const semi = Buffer.from(
      [H8.join(";"), H8.map((h) => line("1001")[h] ?? "").join(";"), ""].join(NL),
    );
    for (const f of [title, semi]) {
      const res: any = await service.importInvoices(f, "user-1");
      expect(res.imported).toBe(0);
    }
    expect(writes()).toBe(0);
  });

  // --- round 6 (R-2529, R-2530) ----------------------------------------------------------------------------
  const statusOf = async (buf: Buffer) => {
    const r = await run(buf);
    return r.refused ? "REFUSED" : r.created;
  };

  it("a bare Balance never counts: no status + Outstanding Amount 10 + Balance 0 is refused naming Balance, never PAID", async () => {
    await expectRefused(
      csv(
        [...H8, "Outstanding Amount", "Balance"],
        [line("1001", { "Outstanding Amount": "10.00", Balance: "0" })],
      ),
      '"Balance"',
    );
  });

  it("Outstanding Amount alone is read: no status + Outstanding Amount 10 on a Total of 10 is SENT 10", async () => {
    expect(
      await statusOf(
        csv([...H8, "Outstanding Amount"], [line("1001", { "Outstanding Amount": "10.00" })]),
      ),
    ).toEqual([["SENT", 10]]);
  });

  it("Open + a bare Balance 0 is refused, never PAID and never a payment", async () => {
    await expectRefused(csv([...H8S, "Balance"], [withStatus({ Balance: "0" })]), '"Balance"');
    expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
  });

  it("a file whose only status-like column is Balance is refused", async () => {
    await expectRefused(csv([...H8, "Balance"], [line("1001", { Balance: "10.00" })]), "Balance");
  });

  it("`Invoice status` = Void + Balance Due 0 is VOID, never PAID or SENT", async () => {
    expect(
      await statusOf(
        csv(
          [...H8, "Invoice status", "Balance Due"],
          [line("1001", { "Invoice status": "Void", "Balance Due": "0" })],
        ),
      ),
    ).toEqual([["VOID", 10]]);
  });

  it("`Status` = Void + Balance Due 10 is VOID, never PAID or SENT", async () => {
    expect(
      await statusOf(
        csv(
          [...H8, "Status", "Balance Due"],
          [line("1001", { Status: "Void", "Balance Due": "10.00" })],
        ),
      ),
    ).toEqual([["VOID", 10]]);
  });

  const NBSP_STATUS = String.fromCharCode(160) + "Invoice Status";

  it("an NBSP-prefixed status header is read as the status: Paid + Balance Due 0 is PAID", async () => {
    expect(
      await statusOf(
        csv(
          [...H8, NBSP_STATUS, "Balance Due"],
          [line("1001", { [NBSP_STATUS]: "Paid", "Balance Due": "0" })],
        ),
      ),
    ).toEqual([["PAID", 10]]);
  });

  it("an NBSP-prefixed status header is read as the status: Open + Balance Due 0 is refused", async () => {
    await expectRefused(
      csv(
        [...H8, NBSP_STATUS, "Balance Due"],
        [line("1001", { [NBSP_STATUS]: "Open", "Balance Due": "0" })],
      ),
    );
  });

  it("Paid + `Balance due` 10 on a Total of 10 is refused (the balance never overrules the word)", async () => {
    await expectRefused(
      csv(
        [...H8S, "Balance due"],
        [withStatus({ "Invoice Status": "Paid", "Balance due": "10.00" })],
      ),
      "Invoice 1001",
    );
  });

  it("a status word and a balance that disagree are refused: Open + Balance Due 0, Open + Balance Due 4", async () => {
    for (const bd of ["0", "4.00"]) {
      await expectRefused(
        csv([...H8S, "Balance Due"], [withStatus({ "Balance Due": bd })]),
        "Invoice 1001",
      );
    }
  });

  it("any other payment-looking header is refused naming the column", async () => {
    const r = await expectRefused(
      csv([...H8S, "Payment Status"], [withStatus({ "Payment Status": "Paid" })]),
      '"Payment Status"',
      "can't be read",
    );
    expect(r.problems?.[0]).toMatchObject({
      reason: "COLUMN_UNREADABLE",
      column: "Payment Status",
    });
  });

  it("a multi-row invoice with no readable line prices is refused (Sales Price + Total 5.00 on 2 rows + Paid)", async () => {
    const h = [
      "Invoice Number",
      "Customer Name",
      "Invoice Date",
      "Invoice Status",
      "Item Name",
      "Sales Price",
      "Total",
    ];
    const row = (item: string) => ({
      "Invoice Number": "1001",
      "Customer Name": "Acme Foods",
      "Invoice Date": "2026-09-15",
      "Invoice Status": "Paid",
      "Item Name": item,
      "Sales Price": "5.00",
      Total: "5.00",
    });
    await expectRefused(
      csv(h, [row("Acme Widget"), row("Acme Gadget")]),
      "can't check the lines add up",
    );
  });

  it("a stated SubTotal is bounded by the Total too: lines and SubTotal 100 under a Total of 5 is refused", async () => {
    await expectRefused(
      csv([...H8S, "SubTotal"], [withStatus({ SubTotal: "10.00", Total: "5.00" })]),
      "Invoice 1001",
    );
  });

  it.each(["2026-02-30", "45678", "46000", "0", "07.12.2026", "2026-13-01"])(
    "the Invoice Date %s is refused",
    async (d) => {
      await expectRefused(csv(H8S, [withStatus({ "Invoice Date": d })]), "Invoice Date");
    },
  );

  it.each(["2026-09-15", "09/15/2026", "15 Sep 2026", "2026-09-15T10:00:00Z"])(
    "the documented Invoice Date %s imports",
    async (d) => {
      expect(await statusOf(csv(H8S, [withStatus({ "Invoice Date": d })]))).toEqual([["SENT", 10]]);
    },
  );

  it.each(["Infinity", "1,5", "-2", "abc", "1e3"])("the Quantity %s is refused", async (q) => {
    await expectRefused(csv(H8S, [withStatus({ Quantity: q, Total: "100.00" })]), "Quantity");
  });

  it("a negative Total is refused: credits do not come in through this importer", async () => {
    await expectRefused(
      csv(H8S, [withStatus({ Total: "-10.00", "Item Price": "-5.00" })]),
      "negative Total",
    );
  });

  it("one invoice number on rows with different Invoice IDs is refused, never judged as two invoices", async () => {
    const h = [...H8S, "Invoice ID"];
    await expectRefused(
      csv(h, [
        withStatus({ "Invoice ID": "zoho-1", Quantity: "1", "Item Price": "5.00" }),
        withStatus({ "Invoice ID": "zoho-2", Quantity: "1", "Item Price": "5.00" }),
      ]),
      "appears with different ids",
    );
  });

  it("Discount Amount is an invoice-level cell: rows that disagree are refused, and one value is counted once", async () => {
    const h = [...H8S, "Discount Amount"];
    const row = (d: string) =>
      withStatus({ "Discount Amount": d, Quantity: "1", "Item Price": "5.00", Total: "8.00" });
    await expectRefused(csv(h, [row("2.00"), row("3.00")]), "Discount Amount");
    expect(await statusOf(csv(h, [row("2.00"), row("2.00")]))).toEqual([["SENT", 8]]);
  });

  // --- pins (decision record: "Pin") -------------------------------------------------------------------------
  it.each([
    "closed",
    "paid",
    "overdue",
    "draft",
    "partial",
    "partially paid",
    "void",
    "voided",
    "write off",
    "write-off",
    "written off",
    "written-off",
    "sent",
    "open",
    "unpaid",
    "viewed",
  ])(
    "pin: the status word %s gives the same status through the writer as recogniseInvoiceStatus",
    async (word) => {
      const expected = recogniseInvoiceStatus(word)!;
      const partial = expected === "PARTIAL";
      const h = partial ? [...H8S, "Balance Due"] : H8S;
      const buf = csv(h, [
        withStatus({ "Invoice Status": word, ...(partial ? { "Balance Due": "4.00" } : {}) }),
      ]);
      expect(await statusOf(buf)).toEqual([[expected, 10]]);
    },
  );

  it("pin: nothing under src/import, specs included, imports legacy-import", () => {
    const needle = ["legacy", "import"].join("-");
    const bad: string[] = [];
    // Two DB specs on master (W-1437 A3) borrow the staging harness; they are the only allowed ones, a new file is not.
    const MASTER_DB_SPECS = [
      "external-ref-confirmed-rebind.db.spec.ts",
      "external-ref-first-write.db.spec.ts",
    ];
    for (const f of fs.readdirSync(__dirname)) {
      if (MASTER_DB_SPECS.includes(f)) continue;
      if (!/\.[cm]?[tj]sx?$/.test(f)) continue;
      const text = fs.readFileSync(path.join(__dirname, f), "utf8");
      const importLines = text
        .split(/\r?\n/)
        .filter((l) => /^\s*(import|export)\b.*\bfrom\b|require\(/.test(l));
      if (importLines.some((l) => l.includes("/" + needle + "/") || l.includes("/" + needle + '"')))
        bad.push(f);
    }
    expect(bad).toEqual([]);
  });

  it("pin: a refusal never calls invoice.create, customer.create or user.create", async () => {
    await expectRefused(csv(H8, [line("1001")]));
    expect(prisma.invoice.create).not.toHaveBeenCalled();
    expect(prisma.customer.create).not.toHaveBeenCalled();
    expect((prisma as any).user?.create ?? jest.fn()).not.toHaveBeenCalled();
  });
});
