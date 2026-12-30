/**
 * W-3478: one table over the facts the imports look at. A cell is what a person ends up with: who the row landed on,
 * what is owed, or why nothing was written. Every mix was also run on the code before the change; a cell that differs
 * from it on purpose has its item number in the row.
 */
import { ForbiddenException, Logger } from "@nestjs/common";
import { batchWorld } from "../testing/batch-world";
import { importWorld, type Row } from "../testing/import-world";

jest.mock("bcrypt", () => ({ hash: async () => "hashed" }));
// The write-off ledger is raw SQL with specs of its own.
jest.mock("../invoices/invoice-write-off", () => ({
  ...jest.requireActual("../invoices/invoice-write-off"),
  ensureWriteOffEvent: async () => {},
}));
beforeAll(() => Logger.overrideLogger(false));
// The mocks of a mix can only be freed between turns of the event loop.
afterEach(() => new Promise(setImmediate));

const HEAD = "Invoice Number,Invoice ID,Customer Name,Invoice Date,Invoice Status,Total";
const deli = (id: string, businessName = "Acme Deli", more: Row = {}) => ({
  id,
  businessName,
  isWalkIn: false,
  ...more,
});
const REMOVED = { deletedAt: new Date("2026-01-01") };
const why = (errors: string[]) => {
  const text = errors.join(" ");
  const known = [
    [/no customer is called .* Did you mean/, "similar"],
    [/2 customers are called/, "two"],
    [/this invoice belongs to/, "another's"],
    [/reserved for walk-in/, "walk-in"],
    [/is owed on it here/, "still owed"],
    [/but another date/, "other date"],
    [/invoice is (voided|written off)/, "closed"],
    [/is not a date/, "not a date"],
    [/limit reached/, "limit"],
  ] as const;
  return known.find(([re]) => re.test(text))?.[1] ?? text;
};

describe("which customer an invoice row lands on", () => {
  // Number: new | none, only an Invoice ID | on the first stored customer's invoice | on another shop's invoice.
  it.each<[string, string, Row[], string]>([
    ["the same name", "Acme Deli", [deli("c2")], "c2 | c2 | c2 | another's"],
    ["other capitals", "ACME deli", [deli("c2")], "c2 | c2 | c2 | another's"],
    ["extra spaces in the file", "Acme   Deli", [deli("c2")], "c2 | c2 | c2 | another's"],
    // As before: extra spaces in the STORED name are not seen, so a second customer is made.
    ["extra spaces here", "Acme Deli", [deli("c2", "Acme  Deli")], "new | new | c2 | another's"],
    [
      "W-3479 only a longer name",
      "Acme Deli",
      [deli("c2", "Acme Deli North")],
      "similar | similar | another's | another's",
    ],
    [
      "W-3479 a longer name first",
      "Acme Deli",
      [deli("c1", "Acme Deli North"), deli("c2")],
      "c2 | c2 | another's | another's",
    ],
    ["a shorter name", "Acme Deli", [deli("c2", "Acme")], "new | new | another's | another's"],
    ["W-3479 two of one name", "Acme Deli", [deli("c2"), deli("c3")], "two | two | c2 | another's"],
    ["no such customer", "Acme Deli", [], "new | new | another's | another's"],
    ["removed", "Acme Deli", [deli("c2", "Acme Deli", REMOVED)], "c2 | c2 | c2 | another's"],
    [
      "removed, and a live one",
      "Acme Deli",
      [deli("c0", "Acme Deli", REMOVED), deli("c2")],
      "c2 | c2 | c0 | another's",
    ],
    [
      "a removed longer name",
      "Acme Deli",
      [deli("c0", "Acme Deli North", REMOVED)],
      "new | new | another's | another's",
    ],
    [
      "the walk-in name",
      "Walk-in",
      [deli("c2", "Walk-in", { isWalkIn: true })],
      "walk-in | walk-in | walk-in | walk-in",
    ],
  ])("%s", async (_name, inFile, stored, expected) => {
    const got: string[] = [];
    for (const number of ["new", "none", "here", "other"]) {
      const w = importWorld({
        customers: [deli("c9", "Zed Shop"), ...stored],
        invoices: ["here", "other"].includes(number)
          ? [
              {
                id: "i1",
                invoiceNumber: "A-1",
                customerId: (number === "here" && stored[0]?.id) || "c9",
              },
            ]
          : [],
      });
      const file = [
        `${number === "none" ? "" : "A-1"},Z1,${inFile},2026-09-15,Overdue,100.00`,
        "G-1,Z2,Zed Shop,2026-09-15,Paid,50.00",
      ];
      const r = await w.invoicesFile(HEAD, ...file);
      const row = w.invoices.find((i) => i.invoiceNumber !== "G-1");
      if (r.errors.length) expect(row?.status ?? "SENT").toBe("SENT");
      else expect(row).toMatchObject({ status: "OVERDUE", total: 100 });
      got.push(r.errors.length ? why(r.errors) : row!.customerId.replace(/^newcust\d+/, "new"));

      // The good row beside it is always written, and the same file again changes nothing.
      expect(w.invoices.filter((i) => i.invoiceNumber === "G-1")).toHaveLength(1);
      const before = JSON.stringify([w.invoices, w.customers, w.payments]);
      await w.invoicesFile(HEAD, ...file);
      expect(JSON.stringify([w.invoices, w.customers, w.payments])).toBe(before);
    }
    expect(got.join(" | ")).toBe(expected);
  });
});

describe("an invoice's subtotal + tax, on a total of 108.00", () => {
  const LINES: Record<string, string[] | null> = {
    "no lines": null,
    "2 x 50": ["2,50.00,"],
    "2.5 x 40": ["2.5,40.00,"],
    "two lines": ["1,60.00,60.00", "1,40.00,40.00"],
    "a line that holds the tax": ["1,108.00,108.00"],
  };
  const upload = async (taxColumn: string, tax: string | null, sub: string | null, key: string) => {
    const w = importWorld({ customers: [deli("c1")] });
    const lines = LINES[key];
    const head = [
      HEAD,
      tax !== null && taxColumn,
      sub !== null && "SubTotal",
      lines && "Item Name,Quantity,Item Price,Item Total",
    ];
    const rows = (lines ?? [""]).map((l, n) =>
      [
        "A-1,Z1,Acme Deli,2026-09-15,Open,108.00",
        tax !== null && (n > 0 && taxColumn === "Item Tax Amount" ? "0.00" : tax),
        sub,
        lines && `Tea,${l}`,
      ]
        .filter((c) => c !== false && c !== null)
        .join(","),
    );
    try {
      await w.invoicesFile(head.filter(Boolean).join(","), ...rows);
      const { subtotal, taxAmount, total } = w.invoices[0];
      expect(total).toBe(108);
      return `${subtotal}+${taxAmount}`;
    } catch (e: any) {
      expect(w.invoices).toEqual([]);
      return e.getResponse().problems[0].reason;
    }
  };

  // Before W-1836 any tax column refused the file; W-959: a stated SubTotal of 0.00 was replaced by the total.
  // Tax: no column | 8.00 | 0.00 | blank.
  it.each<[string | null, string, string]>([
    [null, "no lines", "108+0 | 100+8 | 108+0 | 108+0"],
    [null, "2 x 50", "108+0 | 100+8 | 108+0 | 108+0"],
    [null, "2.5 x 40", "108+0 | 100+8 | 108+0 | 108+0"],
    [null, "two lines", "108+0 | 100+8 | 108+0 | 108+0"],
    [null, "a line that holds the tax", "108+0 | LINES_EXCEED_TOTAL | 108+0 | 108+0"],
    ["100.00", "no lines", "100+0 | 100+8 | 100+0 | 100+0"],
    ["100.00", "2 x 50", "100+0 | 100+8 | 100+0 | 100+0"],
    ["100.00", "2.5 x 40", "100+0 | 100+8 | 100+0 | 100+0"],
    ["100.00", "two lines", "100+0 | 100+8 | 100+0 | 100+0"],
    ["100.00", "a line that holds the tax", Array(4).fill("LINES_DIFFER_SUBTOTAL").join(" | ")],
    ["0.00", "no lines", "0+0 | 0+8 | 0+0 | 0+0"],
    ["0.00", "2 x 50", Array(4).fill("LINES_DIFFER_SUBTOTAL").join(" | ")],
  ])("SubTotal %s, %s", async (sub, lines, expected) => {
    for (const column of ["Tax Amount", "Item Tax Amount"]) {
      const got: string[] = [];
      for (const tax of [null, "8.00", "0.00", " "])
        got.push(await upload(column, tax, sub, lines));
      expect([column, got.join(" | ")]).toEqual([column, expected]);
      expect(await upload(column, "-8.00", sub, lines)).toBe("TAX_OUT_OF_RANGE");
      expect(await upload(column, "200.00", sub, lines)).toBe("TAX_OUT_OF_RANGE");
      expect(await upload(column, "8%", sub, lines)).toBe("MONEY_INVALID");
    }
  });
});

describe("the same invoice again: its status here and its payments", () => {
  const HERE = ["DRAFT", "SENT", "OVERDUE", "PARTIAL", "PAID", "VOID", "WRITTEN_OFF"];
  const WORDS: Record<string, string> = {
    "Open,": "SENT",
    "Overdue,": "OVERDUE",
    "Draft,": "DRAFT",
    "Void,": "VOID",
    "Written Off,": "WRITTEN_OFF",
  };
  // "still owed" = W-1834, nothing is written. The other words of the file are followed, as before.
  it.each<[string, Row | null, number, string, string]>([
    ["W-1834 no payment", null, 100, "PAID 100", "PARTIAL 60"],
    ["40 paid", { amount: 40 }, 100, "still owed", "PARTIAL 40"],
    ["100 paid", { amount: 100 }, 100, "PAID 100", "PARTIAL 100"],
    ["100 waiting", { amount: 100, status: "PENDING" }, 100, "still owed", "PARTIAL 0"],
    ["W-1834 100 void", { amount: 100, status: "VOID" }, 100, "PAID 100", "PARTIAL 60"],
    ["no payment, 120 here", null, 120, "still owed", "still owed"],
    ["40 paid, 120 here", { amount: 40 }, 120, "still owed", "PARTIAL 40"],
    ["100 paid, 120 here", { amount: 100 }, 120, "still owed", "PARTIAL 100"],
    ["100 void, 120 here", { amount: 100, status: "VOID" }, 120, "still owed", "still owed"],
  ])("%s", async (_name, payment, total, paid, part) => {
    for (const here of HERE) {
      for (const [word, expected] of [
        ["Paid,", paid],
        ["Paid,0.00", paid],
        ["Partially Paid,40.00", part],
        ...Object.entries(WORDS),
      ]) {
        // Found by its number, or by its Invoice ID (another total there is another invoice).
        for (const number of total === 100 ? ["A-1", ""] : ["A-1"]) {
          const w = importWorld({
            customers: [deli("c1")],
            invoices: [
              {
                id: "i1",
                invoiceNumber: "A-1",
                status: here,
                total,
                paidAt: here === "PAID" ? new Date("2026-09-15") : null,
              },
            ],
            payments: payment ? [{ invoiceId: "i1", ...payment }] : [],
          });
          w.refs.set("Z1", "i1");
          const file = `${number},Z1,Acme Deli,2026-09-15,${word.replace(",", ",100.00,")}`;
          const r = await w.invoicesFile(`${HEAD},Balance Due`, file);
          const sum = () =>
            w.payments.filter((p) => p.status === "PAID").reduce((n, p) => n + p.amount, 0);
          const settled = payment && !payment.status ? payment.amount : 0;
          const closed = ["VOID", "WRITTEN_OFF"].includes(here);
          const wanted =
            closed && here !== WORDS[word]
              ? "closed"
              : /\d/.test(expected) || expected === "still owed"
                ? expected
                : `${expected} ${settled}`;
          const facts = [here, word, number];
          const got = r.errors.length ? why(r.errors) : `${w.invoices[0].status} ${sum()}`;
          expect([...facts, got]).toEqual([...facts, wanted]);
          if (r.errors.length) expect([w.invoices[0].status, sum()]).toEqual([here, settled]);

          const before = JSON.stringify([w.invoices, w.payments]);
          await w.invoicesFile(`${HEAD},Balance Due`, file);
          expect(JSON.stringify([w.invoices, w.payments])).toBe(before);
        }
      }
    }
  });

  // Customer and total the same | another total | another customer.
  it.each([
    ["2026-09-15", "updated | new | new"],
    ["2026-09-16", "other date | new | new"], // W-3558
  ])("an Invoice ID used again, dated %s", async (date, expected) => {
    const got: string[] = [];
    for (const [name, total] of [
      ["Acme Deli", "100.00"],
      ["Acme Deli", "70.00"],
      ["Zed Shop", "100.00"],
    ]) {
      const w = importWorld({
        customers: [deli("c1"), deli("c9", "Zed Shop")],
        invoices: [{ id: "i1", invoiceNumber: "A-1" }],
      });
      w.refs.set("Z1", "i1");
      const r = await w.invoicesFile(HEAD, `,Z1,${name},${date},Paid,${total}`);
      got.push(r.updated ? "updated" : r.imported ? "new" : why(r.errors));
      expect(w.invoices[0].status).toBe(r.updated ? "PAID" : "SENT");
    }
    expect(got.join(" | ")).toBe(expected);
  });
});

describe("payments file", () => {
  const start = (payments: Row[] = [], invoice: Row = {}) =>
    importWorld({
      customers: [deli("c1")],
      invoices: [
        { id: "i1", invoiceNumber: "A-1", total: 500, ...invoice },
        { id: "i2", invoiceNumber: "G-1" },
      ],
      payments: payments.map((p) => ({
        invoiceId: "i1",
        amount: 50,
        createdAt: new Date("2026-09-20"),
        ...p,
      })),
    });

  // How many are written for: no reference | CHK 1 | CHK 1 and CHK 2 | CHK 1 twice.
  it.each<[string, Row | null, string, string]>([
    ["nothing", null, "1 1 2 2", "1 1 2 2"],
    ["no reference", { reference: null }, "0 0 1 1", "1 1 2 2"],
    ["CHK 1", { reference: "CHK 1" }, "0 0 1 1", "1 1 2 2"],
    ["W-2055 CHK 2", { reference: "CHK 2" }, "0 1 1 2", "1 1 2 2"],
    [
      "imported with an ID, CHK 1 in its note",
      { reference: "9", notes: "CHK 1", recordedVia: "IMPORT" },
      "0 0 1 1",
      "0 0 1 1",
    ],
    ["imported with an ID", { reference: "9", recordedVia: "IMPORT" }, "0 0 1 1", "0 0 1 1"],
    ["an old row with an ID", { reference: "9", recordedVia: null }, "0 0 1 1", "0 0 1 1"],
    ["an old CHK 1", { reference: "CHK 1", recordedVia: null }, "0 0 1 1", "1 1 2 2"],
    ["the import's own stand-in", { reference: "zoho-import" }, "1 1 2 2", "1 1 2 2"],
    ["CHK 1, void", { reference: "CHK 1", status: "VOID" }, "1 1 2 2", "1 1 2 2"],
  ])("already here: %s", async (_name, here, withoutId, withId) => {
    const head = "Invoice Number,Amount,Mode,Date,Reference Number,InvoicePayment ID";
    for (const [id, mode, date, expected] of [
      ["", "Check", "2026-09-20", withoutId],
      ["", "Cash", "2026-09-20", "1 1 2 2"],
      ["", "Check", "2026-09-22", "1 1 2 2"],
      ["9", "Check", "2026-09-20", withId],
    ]) {
      const got: number[] = [];
      for (const refs of [[""], ["CHK 1"], ["CHK 1", "CHK 2"], ["CHK 1", "CHK 1"]]) {
        const w = start(here ? [here] : []);
        const file = refs.map((r, n) => `A-1,50.00,${mode},${date},${r},${id && id + (n || "")}`);
        got.push((await w.paymentsFile(head, ...file)).imported);
        expect(await w.paymentsFile(head, ...file)).toMatchObject({ imported: 0, errors: [] });
      }
      expect([id, mode, date, got.join(" ")]).toEqual([id, mode, date, expected]);
    }
  });

  // Invoice sent | paid | void.
  it.each([
    ["Acme Deli", "saved | saved | closed"],
    ["ACME  deli", "saved | saved | closed"],
    ["", "saved | saved | closed"],
    ["Acme", "another's | another's | another's"], // W-3479, and the two below
    ["Acme Deli North", "another's | another's | another's"],
    ["Zed Shop", "another's | another's | another's"],
  ])("the row names %p", async (name, expected) => {
    const got: string[] = [];
    for (const status of ["SENT", "PAID", "VOID"]) {
      const w = start([], { status });
      const r = await w.paymentsFile(
        "Invoice Number,Customer Name,Amount,Mode,Date",
        `A-1,${name},50.00,Check,2026-09-20`,
        "G-1,Acme Deli,30.00,Cash,2026-09-20",
      );
      got.push(r.errors.length ? why(r.errors) : "saved");
      expect(w.payments.map((p) => p.amount)).toEqual(r.errors.length ? [30] : [50, 30]);
    }
    expect(got.join(" | ")).toBe(expected);
  });

  it.each<[string, Date | "not a date"]>([
    ["2026-01-05", new Date("2026-01-05")],
    ["01/05/2026", new Date("2026-01-05")],
    ["5 Jan 2026", new Date("2026-01-05")],
    ["2026-01-05 14:30", new Date(2026, 0, 5, 14, 30)],
    ["2026-01-05T14:30:00Z", new Date("2026-01-05T14:30:00Z")],
    ["2026-01-05T20:00:00-05:00", new Date("2026-01-06T01:00:00Z")],
    ['"Jan 5, 2026"', new Date(2026, 0, 5)],
    ["1/5/26", new Date(2026, 0, 5)],
    ["2026", new Date("2026-01-01")],
    ["46027", new Date("2026-01-05")], // W-2999, and the three refused numbers below
    ["46027.5", "not a date"],
    ["99999", "not a date"],
    ["0026-01-05", "not a date"],
    ["25/09/2026", "not a date"],
    ["someday", "not a date"],
  ])("the date %s, in the payments and the expenses file", async (cell, expected) => {
    const w = start();
    const p = await w.paymentsFile("Invoice Number,Amount,Date", `A-1,50.00,${cell}`);
    const e = await w.expensesFile("Total,Expense Date", `50.00,${cell}`);
    const expense = (w.prisma.expense.create as jest.Mock).mock.calls[0]?.[0].data.date;
    expect([w.payments[0]?.createdAt ?? why(p.errors), expense ?? why(e.errors)]).toEqual([
      expected,
      expected,
    ]);
  });
});

describe("customers file and the customer limit", () => {
  // Under the limit | over it (W-1085) | the check itself fails.
  it.each([
    [["Acme Deli"], "1 updated | 1 updated | fails"],
    [["ACME DELI"], "1 updated | 1 updated | fails"],
    [["Birch"], "1 made | limit | fails"],
    [["Birch", "Acme Deli"], "1 made 1 updated | 1 updated limit | fails"],
  ])("%j", async (names, expected) => {
    for (const dryRun of [false, true]) {
      const got: string[] = [];
      for (const fault of [null, new ForbiddenException("limit reached"), new Error("db down")]) {
        const stored = { contactName: "Acme Deli", addresses: [], contactPersons: [] };
        const w = importWorld({ customers: [deli("c1", "Acme Deli", stored)] });
        w.customersService.assertCustomerCapNotExceeded.mockImplementation(async () => {
          if (fault) throw fault;
        });
        const answer = await w
          .contactsFile({ dryRun }, "Customer Name,Notes", ...names.map((n) => `${n},hello`))
          .then(
            (r) =>
              [r.created && `${r.created} made`, r.updated && `${r.updated} updated`, why(r.errors)]
                .filter(Boolean)
                .join(" "),
            () => "fails",
          );
        got.push(answer);
        expect(w.customers[0].notes).toBe(
          answer.includes("updated") && !dryRun ? "hello" : undefined,
        );
        expect(w.customers).toHaveLength(answer.includes("made") && !dryRun ? 2 : 1);
      }
      expect(got.join(" | ")).toBe(expected);
    }
  });
});

describe("scanned supplier bills: owed + tax", () => {
  const LINES: Record<string, Row[]> = {
    "no lines": [],
    "2 pieces x 50": [{ qty: 2, unitCost: 50 }],
    "2.5 x 40": [{ qty: 2.5, unitCost: 40 }],
    "2 cases of 12 x 50": [{ qty: 2, unitCost: 50, packSize: 12 }],
    "1 x 108, the tax inside": [{ qty: 1, unitCost: 108 }],
    "1 x 110, less a discount": [{ qty: 1, unitCost: 110 }],
  };
  const post = async (facts: Row, bill?: Row) => {
    const w = batchWorld(facts.number ?? null, true);
    w.prisma.supplier.findMany.mockImplementation((async ({ where }: any) =>
      (where?.id?.in ?? []).map((id: string) => ({ id }))) as any);
    Object.assign(w.rows[0], {
      total: facts.total,
      supplierMatchId: facts.supplier ?? null,
      extractedPayload: {
        tax: facts.tax,
        invoiceDate: "2026-12-20",
        items: LINES[facts.lines].map((l) => ({ confidence: "high", reviewed: true, ...l })),
      },
    });
    if (bill)
      w.bills.push({
        id: "old",
        billNumber: "BILL-0",
        status: "DRAFT",
        supplierId: null,
        supplierInvoiceNumber: null,
        billDate: new Date("2026-12-20"),
        notes: "Supplier invoice #A-1",
        ...bill,
      });
    await expect(w.post()).resolves.toMatchObject({ duplicates: 0, failed: 0 });
    // The other row is posted too, and each bill's goods are in stock once.
    expect(w.rows.map((r) => r.status)).toEqual(["POSTED", "POSTED"]);
    expect(w.stock).toEqual(w.rows.map((r) => r.vendorBillId));
    return w;
  };

  // Printed tax: none | 0 | 8 (W-3478) | -8 | 200, more than the bill.
  it.each([
    ["no lines", "108.00", "108+0 | 108+0 | 108+8 | 108+0 | 108+0"],
    ["2 pieces x 50", "108.00", "100+0 | 100+0 | 108+8 | 100+0 | 100+0"],
    ["2.5 x 40", "108.00", "100+0 | 100+0 | 108+8 | 100+0 | 100+0"],
    ["2 cases of 12 x 50", "108.00", "100+0 | 100+0 | 108+8 | 100+0 | 100+0"],
    ["1 x 108, the tax inside", "108.00", "108+0 | 108+0 | 108+0 | 108+0 | 108+0"],
    ["1 x 110, less a discount", "108.00", "110+0 | 110+0 | 110+0 | 110+0 | 110+0"],
    // No total was read: it is stored as 0.00, so nothing says the tax is wrong.
    ["no lines", "0.00", "0+0 | 0+0 | 0+0 | 0+0 | 0+0"],
    ["2 pieces x 50", "0.00", "100+0 | 100+0 | 108+8 | 100+0 | 300+200"],
  ])("%s, printed total %s", async (lines, total, expected) => {
    const got: string[] = [];
    for (const tax of [null, 0, 8, -8, 200]) {
      const { bills } = await post({ lines, total, tax });
      got.push(`${Number(bills[0].totalOwed)}+${Number(bills[0].taxAmount ?? 0)}`);
      const sent = bills[0].items?.createMany.data ?? [];
      expect(sent.map((l: Row) => [Number(l.qty), l.packSize ?? undefined])).toEqual(
        LINES[lines].map((l) => [l.qty, l.packSize]),
      );
    }
    expect(got.join(" | ")).toBe(expected);
  });

  // Row without a number | number, no supplier | number and supplier.
  const WITH_LINES = ["2 pieces x 50", "2.5 x 40", "2 cases of 12 x 50"];
  it.each<[string, Row, string, string[]?]>([
    ["with the tax", { supplierInvoiceNumber: "A-1", totalOwed: 108 }, "new | old | old"],
    // Posted before W-3478, so without the tax: still this invoice, never billed and stocked twice.
    ["without the tax", { supplierInvoiceNumber: "A-1", totalOwed: 100 }, "new | old | old"],
    ["without the tax, number in its notes", { totalOwed: 100 }, "new | old | old"],
    ["of another amount", { supplierInvoiceNumber: "A-1", totalOwed: 55 }, "new | new | old"],
    // Without lines a bill always owed the printed total, so 100 is another amount.
    [
      "of 100, no lines on the row",
      { supplierInvoiceNumber: "A-1", totalOwed: 100 },
      "new | new | old",
      ["no lines"],
    ],
  ])("tax 8, and a bill A-1 is here %s", async (_name, bill, expected, rows = WITH_LINES) => {
    for (const lines of rows) {
      const got: string[] = [];
      for (const who of [{}, { number: "A-1" }, { number: "A-1", supplier: "s1" }]) {
        const w = await post({ lines, total: "108.00", tax: 8, ...who }, bill);
        got.push(w.rows[0].vendorBillId === "old" ? "old" : "new");
        expect(Number(w.bills[0].totalOwed)).toBe(bill.totalOwed);
      }
      expect([lines, got.join(" | ")]).toEqual([lines, expected]);
    }
  });
});
