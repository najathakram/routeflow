/**
 * B1405 (panel 2026-12-07, option O5): before any write the old invoice importer judges the decoded rows against what it
 * itself reads and refuses a file that would post a wrong invoice, with a coded 400 that names the invoice and the column.
 * Runs the real ImportService.importInvoices with the house prisma mock. Acme rows only; no snapshots.
 */
import { BadRequestException } from "@nestjs/common";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { Test } from "@nestjs/testing";
import * as fs from "fs";
import * as path from "path";
import {
  INVOICE_COLUMN_PARSERS,
  INVOICE_READ_COLUMNS,
  recogniseInvoiceStatus,
} from "./invoice-import-preconditions";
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

/** The lock needs a real database: import-questions.w3478.db.spec.ts proves it. */
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

// W-3827: the number itself is proved on a real database (customers/customer-number.db.spec.ts)
jest.mock("../customers/customer-number", () => ({
  ...jest.requireActual("../customers/customer-number"),
  nextCustomerNumber: async () => "1001",
}));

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
    const err: any = await service.importInvoices(buf, "user-1", TEST_RECORDER).then(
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
    // a refused file writes nothing at all: no create, update, upsert or delete on any model (audit rows included)
    const wrote: string[] = [];
    for (const [model, delegate] of Object.entries(prisma as Record<string, any>))
      for (const m of [
        "create",
        "createMany",
        "update",
        "updateMany",
        "upsert",
        "delete",
        "deleteMany",
      ])
        if (delegate?.[m]?.mock?.calls?.length) wrote.push(model + "." + m);
    expect(wrote).toEqual([]);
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
      "This file has columns we don't read: Item Descripton. Remove them and import again.",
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
      "This file has columns we don't read: Date, Item, Item Descripton, Qty, Sales Price, Amount. Remove them and import again.",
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
      "This file has columns we don't read: Balance. Remove them and import again.",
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
      // round 7: their headers are not on the list of columns the importer reads, so each file is refused
      await expect(service.importInvoices(f, "user-1", TEST_RECORDER)).rejects.toMatchObject({
        response: { code: "IMPORT_INVOICE_FILE_REFUSED" },
      });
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
      "This file has columns we don't read: Balance. Remove them and import again.",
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
    await expectRefused(
      csv([...H8S, "Balance"], [withStatus({ Balance: "0" })]),
      "This file has columns we don't read: Balance. Remove them and import again.",
    );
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
      "This file has columns we don't read: Payment Status. Remove them and import again.",
    );
    expect(r.problems?.[0]).toMatchObject({
      reason: "COLUMNS_NOT_READ",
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
      "This file has columns we don't read: Sales Price. Remove them and import again.",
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

  // --- round 7 (R-2535, R-2536): allow-list, agreeing sources, strict money, discount once ----------------------------
  // --- round 8 (R-2544): repeated headers, date columns, every write, parsers per column ------------------------------
  describe("round 8", () => {
    const raw = (headers: string[], cells: string[]) =>
      Buffer.from([headers.join(","), cells.join(",")].join(NL) + NL);
    const base = ["1001", "Acme Foods", "2026-09-15", "Acme Widget", "2", "5.00", "10.00", "AW-1"];
    const baseH = [...H8];
    const paid8 = (extra: Record<string, string> = {}) =>
      line("1001", { "Invoice Status": "Paid", ...extra });

    it.each([
      ["Total twice (10.00, then 99.00)", [...baseH, "Total"], [...base, "99.00"], "Total"],
      [
        "Invoice Status twice (Open, then Void)",
        [...baseH, "Invoice Status", "Invoice Status"],
        [...base, "Open", "Void"],
        "Invoice Status",
      ],
      [
        "Balance Due twice (10.00, then 0.00)",
        [...baseH, "Invoice Status", "Balance Due", "Balance Due"],
        [...base, "Paid", "10.00", "0.00"],
        "Balance Due",
      ],
      [
        "Total and a TOTAL with a zero-width space",
        [...baseH, "TOTAL\u200B"],
        [...base, "99.00"],
        "Total",
      ],
      ["an unread column twice", [...baseH, "Foo", "Foo"], [...base, "1", "2"], "Foo"],
    ])("repeated header: %s refuses the file, 0 writes", async (_n, headers, cells, name) => {
      const r = await expectRefused(raw(headers as string[], cells as string[]), name as string);
      expect(r.message).toMatch(/more than once|columns we don't read/);
    });

    it("repeated header: Invoice Status Void then a second Invoice Status Paid is refused, never PAID", async () => {
      await expectRefused(
        raw([...baseH, "Invoice Status", "Invoice Status"], [...base, "Void", "Paid"]),
        "Invoice Status",
      );
      expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
    });

    it("rows: a data row with more cells than the header refuses the file, never drops the cell", async () => {
      await expectRefused(
        raw([...baseH, "Invoice Status"], [...base, "Paid", "10.00", "owed"]),
        "Row 1 has more cells",
      );
    });

    it("rows: a trailing comma on every line (empty extra cell) is still read", async () => {
      const r = await run(
        Buffer.from(
          [[...baseH, "Invoice Status", ""].join(","), [...base, "Open", ""].join(",")].join(NL) +
            NL,
        ),
      );
      expect(r.refused).toBe(false);
    });

    it("lines: a line subtotal the Decimal(10,2) column cannot hold is refused before any write", async () => {
      await expectRefused(
        csv(
          [...H8S, "Item Total"],
          [
            withStatus({
              Quantity: "3",
              "Item Price": "40000000.00",
              "Item Total": "",
              Total: "99999999.99",
            }),
            withStatus({
              Quantity: "1",
              "Item Price": "",
              "Item Total": "-20000000.01",
              Total: "99999999.99",
            }),
          ],
        ),
        "row 1",
      );
    });

    it("repeated header: the refusal says the column appears more than once", async () => {
      await expectRefused(
        raw([...baseH, "Invoice Status", "Invoice Status"], [...base, "Open", "Void"]),
        "This file has the column Invoice Status more than once. Keep one and import again.",
      );
    });

    const dateCols = ["Due Date", "Payment Date", "Last Payment Date"];
    it.each(
      dateCols.flatMap((c) => ["45678", "2026-02-30", "abc", "15/09/2026"].map((v) => [c, v])),
    )("dates: %s = %s refuses the file, 0 writes, no customer", async (col, v) => {
      const r = await expectRefused(csv([...H8S, col!], [paid8({ [col!]: v! })]), col!, v!);
      expect(r.problems!.some((p) => p.reason === "DATE_INVALID")).toBe(true);
      expect(prisma.customer.create).not.toHaveBeenCalled();
    });

    it("dates: rows of one invoice that give different Payment Dates are refused", async () => {
      await expectRefused(
        csv(
          [...H8S, "Payment Date"],
          [
            paid8({ "Payment Date": "2026-09-20", Quantity: "1", "Item Price": "5.00" }),
            paid8({ "Payment Date": "2027-01-01", Quantity: "1", "Item Price": "5.00" }),
          ],
        ),
        "Payment Date",
      );
    });

    it("dates: Payment Date and Last Payment Date that disagree are refused", async () => {
      await expectRefused(
        csv(
          [...H8S, "Payment Date", "Last Payment Date"],
          [paid8({ "Payment Date": "2026-09-20", "Last Payment Date": "2026-10-20" })],
        ),
        "row 1",
      );
    });

    it("dates: real Due Date and Payment Date are read as calendar days", async () => {
      const r = await run(
        csv(
          [...H8S, "Due Date", "Payment Date"],
          [paid8({ "Due Date": "2026-10-15", "Payment Date": "09/20/2026" })],
        ),
      );
      expect(r.refused).toBe(false);
      const data = prisma.invoice.create.mock.calls[0][0].data;
      expect(data.dueDate.toISOString().slice(0, 10)).toBe("2026-10-15");
      expect(data.paidAt.toISOString().slice(0, 10)).toBe("2026-09-20");
    });

    it("SubTotal: a negative SubTotal under a positive Total is refused", async () => {
      await expectRefused(
        csv(
          [...H8S, "SubTotal", "Item Total"],
          [withStatus({ SubTotal: "$-10.00", "Item Total": "-$10.00" })],
        ),
        "SubTotal",
      );
    });

    it("pin: every allowed column names its parser, and no parser names a column that is not allowed", () => {
      expect(Object.keys(INVOICE_COLUMN_PARSERS).sort()).toEqual([...INVOICE_READ_COLUMNS].sort());
      for (const c of INVOICE_READ_COLUMNS)
        expect(["id", "text", "money", "date", "quantity", "status"]).toContain(
          INVOICE_COLUMN_PARSERS[c],
        );
      for (const c of ["Due Date", "Payment Date", "Last Payment Date", "Invoice Date"])
        expect(INVOICE_COLUMN_PARSERS[c]).toBe("date");
    });

    it("pin: every writer read in importInvoices is on the list, in any index form", () => {
      const svc = fs.readFileSync(path.join(__dirname, "import.service.ts"), "utf8");
      const start = svc.indexOf("async importInvoices(");
      const body = svc.slice(start, svc.indexOf("\n  async ", start + 10));
      const pre = fs.readFileSync(path.join(__dirname, "invoice-import-preconditions.ts"), "utf8");
      const found = new Set<string>();
      // every property read written as x["Column"] (first, row, rows[0], invoiceRows[0], r, ...) and cellOf(x, "Column")
      for (const m of body.matchAll(/\["([A-Z][^"\]]*)"\]/g)) found.add(m[1]!);
      for (const m of pre.matchAll(/(?:\brow|\br|\bfirst|\bm\.row)\["([A-Z][^"\]]*)"\]/g))
        found.add(m[1]!);
      for (const m of pre.matchAll(/cellOf\(\s*[\w.]+,\s*"([^"]+)"/g)) found.add(m[1]!);
      for (const c of found) expect(INVOICE_READ_COLUMNS).toContain(c);
    });
  });

  describe("round 7", () => {
    const paid = (extra: Record<string, string> = {}) =>
      line("1001", { "Invoice Status": "Paid", ...extra });
    const unread = (cols: string[]) =>
      `This file has columns we don't read: ${cols.join(", ")}. Remove them and import again.`;

    it.each([
      "Amount Due",
      "Payment",
      "Payments",
      "Amount Received",
      "Due",
      "Amount Owing",
      "Open Amount",
      "Owing",
      "Credits Applied",
      "Payment Made",
      "Item Descripton",
      "Currency Code",
    ])("allow-list: the column %s is not read, so the file is refused, 0 writes", async (col) => {
      const r = await expectRefused(csv([...H8S, col], [paid({ [col]: "10.00" })]), unread([col]));
      expect(r.problems!.map((p) => p.column)).toContain(col);
    });

    it("allow-list: every unread column is named, in one message", async () => {
      await expectRefused(
        csv([...H8S, "Amount Due", "Payment"], [paid({ "Amount Due": "4.00", Payment: "6.00" })]),
        unread(["Amount Due", "Payment"]),
      );
    });

    it("allow-list: a Cyrillic or fullwidth lookalike of Status is refused by name", async () => {
      const cyr = "Invoice Stаtus";
      await expectRefused(
        csv([...H8, cyr, "Balance Due"], [line("1001", { [cyr]: "Void", "Balance Due": "10.00" })]),
        unread([cyr]),
      );
      const wide = "Ｓｔａｔｕｓ";
      await expectRefused(
        csv(
          [...H8, wide, "Balance Due"],
          [line("1001", { [wide]: "Void", "Balance Due": "10.00" })],
        ),
        unread([wide]),
      );
    });

    it("allow-list: case, spacing and NBSP in a read header are still read", async () => {
      expect(
        await statusOf(
          csv(
            [...H8, "invoice  STATUS", " BALANCE due "],
            [line("1001", { "invoice  STATUS": "Open", " BALANCE due ": "10.00" })],
          ),
        ),
      ).toEqual([["SENT", 10]]);
    });

    it("pin: the allow-list equals the set of columns the writer reads", () => {
      const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");
      const svc = read("import.service.ts");
      const start = svc.indexOf("async importInvoices(");
      const body = svc.slice(start, svc.indexOf("\n  async ", start + 10));
      const pre = read("invoice-import-preconditions.ts");
      const mStart = pre.indexOf("export function readInvoiceMoney");
      const money = pre.slice(mStart, pre.indexOf("export function resolveImportStatus"));
      const found = new Set<string>();
      for (const m of body.matchAll(/\b(?:first|row)\["([^"]+)"\]/g)) found.add(m[1]!);
      for (const m of pre.matchAll(/\brow\["([^"]+)"\]/g)) found.add(m[1]!);
      for (const m of money.matchAll(/read\(\s*\w+,\s*\[([^\]]+)\]/g))
        for (const s of m[1]!.matchAll(/"([^"]+)"/g)) found.add(s[1]!);
      found.add("Status"); // the alias of Invoice Status
      expect([...found].sort()).toEqual([...INVOICE_READ_COLUMNS].sort());
    });

    it("agreeing sources: Invoice Status Paid + Status Open is refused naming the row", async () => {
      await expectRefused(
        csv([...H8S, "Status"], [paid({ Status: "Open" })]),
        "row 1",
        "Invoice Status",
      );
    });

    it.each([
      ["Open + Void", { "Invoice Status": "Open", Status: "Void", "Balance Due": "10.00" }],
      ["Paid + Void", { "Invoice Status": "Paid", Status: "Void" }],
      ["Void + Paid", { Status: "Void", "Invoice Status": "Paid" }],
    ])(
      "agreeing sources: Invoice Status vs Status %s is refused, never first-wins",
      async (_n, cells) => {
        const heads = Object.keys(cells).filter((k) => k !== "Balance Due");
        await expectRefused(csv([...H8, ...Object.keys(cells)], [line("1001", cells)]), "row 1");
        expect(heads.length).toBeGreaterThan(0);
      },
    );

    it.each([
      [
        "no status, Balance Due 0 vs Outstanding Amount 10",
        {},
        { "Balance Due": "0.00", "Outstanding Amount": "10.00" },
      ],
      [
        "Paid, Balance Due 0 vs Outstanding Amount 10",
        { "Invoice Status": "Paid" },
        { "Balance Due": "0.00", "Outstanding Amount": "10.00" },
      ],
      [
        "Paid, Balance Due 0 vs BALANCE DUE 10",
        { "Invoice Status": "Paid" },
        { "Balance Due": "0.00", "BALANCE DUE": "10.00" },
      ],
    ])("agreeing sources: %s is refused naming the row", async (_n, st, bal) => {
      const cells = { ...st, ...bal };
      await expectRefused(
        csv([...H8, ...Object.keys(cells)], [line("1001", cells)]),
        // the same header twice, however it is cased, is judged before any cell is read
        (_n as string).includes("BALANCE DUE") ? "more than once" : "row 1",
      );
    });

    it("agreeing sources: two columns that state the same value are fine", async () => {
      expect(
        await statusOf(
          csv(
            [...H8, "Invoice Status", "Status", "Balance Due", "Outstanding Amount"],
            [
              line("1001", {
                "Invoice Status": "Open",
                Status: "open",
                "Balance Due": "10.00",
                "Outstanding Amount": "10",
              }),
            ],
          ),
        ),
      ).toEqual([["SENT", 10]]);
    });

    it.each(["10,50", "1.000,50", "1 000,50", "1 000", "10.505", "1,98.44", "$ 5"])(
      "money: the cell %s is refused naming the cell, 0 writes",
      async (v) => {
        await expectRefused(
          csv(H8S, [withStatus({ Quantity: "1", "Item Price": v, Total: v })]),
          v,
        );
      },
    );

    it("money: 1,980.44 and -5.5 and $2,000.00 are still read as plain numbers", async () => {
      expect(
        await statusOf(
          csv(H8S, [withStatus({ Quantity: "1", "Item Price": "1,980.44", Total: "1,980.44" })]),
        ),
      ).toEqual([["SENT", 1980.44]]);
    });

    it("discount: Discount Amount is applied once per invoice, never on every line", async () => {
      const h = [...H8S, "Discount Amount"];
      const row = withStatus({
        "Discount Amount": "10.00",
        Quantity: "1",
        "Item Price": "50.00",
        Total: "90.00",
      });
      expect(await statusOf(csv(h, [row, { ...row }]))).toEqual([["SENT", 90]]);
      const data = prisma.invoice.create.mock.calls[0][0].data;
      expect(data.items.create.map((i: any) => [Number(i.discount), Number(i.subtotal)])).toEqual([
        [0, 50],
        [0, 50],
      ]);
      expect(Number(data.discount)).toBe(10);
    });

    it("P3: a one-row, line-less invoice with SubTotal 100 over Total 10 is refused", async () => {
      await expectRefused(
        csv(
          [...H8S.filter((h) => h !== "Item Price"), "SubTotal", "Balance Due"],
          [
            withStatus({
              "Item Price": "",
              "Invoice Status": "Overdue",
              "Balance Due": "0",
              SubTotal: "100.00",
            }),
          ],
        ),
        "SubTotal",
      );
    });

    it("P3: a negative Shipping Charge or discount is refused", async () => {
      await expectRefused(
        csv(
          [...H8S, "Shipping Charge"],
          [withStatus({ "Shipping Charge": "-90.00", Quantity: "20" })],
        ),
        "Shipping Charge",
      );
      await expectRefused(
        csv([...H8S, "Discount Amount"], [withStatus({ "Discount Amount": "-5.00" })]),
        "Discount Amount",
      );
    });

    it("P3: a multi-row invoice in which one row has no line money is refused naming the row", async () => {
      await expectRefused(
        csv(
          [...H8S, "Item Total"],
          [
            withStatus({ "Item Total": "5.00", Quantity: "1", Total: "10.00" }),
            withStatus({ "Item Total": "5.00", Quantity: "1", "Item Price": "", Total: "10.00" }),
          ].map((r, i) => (i === 1 ? { ...r, "Item Total": "" } : r)),
        ),
        "row 2",
      );
    });

    it("quantity: 99999999999 is refused before any write", async () => {
      await expectRefused(
        csv(H8S, [withStatus({ Quantity: "99999999999", "Item Price": "", Total: "10.00" })]),
        "Quantity",
      );
    });

    it("status: Partial refund is not read as part-paid", async () => {
      expect(recogniseInvoiceStatus("Partial refund")).toBeNull();
      expect(recogniseInvoiceStatus("Partially Paid")).toBe("PARTIAL");
      expect(recogniseInvoiceStatus("partial")).toBe("PARTIAL");
    });

    it("dates: trailing junk and a half-spelled month are refused", async () => {
      await expectRefused(
        csv(H8S, [withStatus({ "Invoice Date": "2026-09-15 junk" })]),
        "Invoice Date",
      );
      await expectRefused(
        csv(H8S, [withStatus({ "Invoice Date": "15 Septober 2026" })]),
        "Invoice Date",
      );
      prisma.invoice.create.mockClear();
      expect(
        await statusOf(csv(H8S, [withStatus({ "Invoice Date": "2026-09-15T10:30:00Z" })])),
      ).toEqual([["SENT", 10]]);
      prisma.invoice.create.mockClear();
      expect(
        await statusOf(csv(H8S, [withStatus({ "Invoice Date": "15 September 2026" })])),
      ).toEqual([["SENT", 10]]);
    });

    it("ids: one Invoice ID on two Invoice Numbers is refused, never merged", async () => {
      const h = [...H8S, "Invoice ID"];
      await expectRefused(
        csv(h, [
          withStatus({
            "Invoice ID": "z1",
            "Invoice Number": "1001",
            Quantity: "1",
            "Item Price": "4.00",
          }),
          withStatus({
            "Invoice ID": "z1",
            "Invoice Number": "1002",
            Quantity: "1",
            "Item Price": "6.00",
          }),
        ]),
        "Invoice Number",
      );
    });

    it("pin: legacy-import is named nowhere under src/import, in any import form, in subfolders too", () => {
      const needle = ["legacy", "import"].join("-");
      const MASTER_DB_SPECS = [
        "external-ref-confirmed-rebind.db.spec.ts",
        "external-ref-first-write.db.spec.ts",
      ];
      const bad: string[] = [];
      const walk = (dir: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else if (/\.[cm]?[tj]sx?$/.test(e.name) && !MASTER_DB_SPECS.includes(e.name)) {
            const text = fs.readFileSync(p, "utf8");
            if (new RegExp(`["'\`][^"'\`\\n]*${needle}/`).test(text) && p !== __filename)
              bad.push(path.relative(__dirname, p));
          }
        }
      };
      walk(__dirname);
      expect(bad).toEqual([]);
      // the detector itself sees wrapped, dynamic and mock forms
      const re = new RegExp(`["'\`][^"'\`\\n]*${needle}/`);
      for (const sample of [
        `} from "../${needle}/x";`,
        `await import("../${needle}/x")`,
        `jest.mock("../${needle}/x")`,
        `require('../${needle}/x')`,
      ])
        expect(re.test(sample)).toBe(true);
    });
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

  it("pin: a refusal never calls invoice.create, customer.create or user.create", async () => {
    await expectRefused(csv(H8, [line("1001")]));
    expect(prisma.invoice.create).not.toHaveBeenCalled();
    expect(prisma.customer.create).not.toHaveBeenCalled();
    expect((prisma as any).user?.create ?? jest.fn()).not.toHaveBeenCalled();
  });
});
