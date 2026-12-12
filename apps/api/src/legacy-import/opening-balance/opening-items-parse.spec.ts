/**
 * IF-3a (PR 4): the "open items" profile. One row per open invoice or unapplied credit, read strictly, and the reconcile
 * that compares what the file says with what would be staged, per customer and overall, per sign, to the cent. Pure: no
 * database. Synthetic `acme` rows only.
 */
import { ConflictException } from "@nestjs/common";
import { LEGACY_IMPORT_SWITCH_ENV } from "../stage/legacy-import-switch";
import type { StageIssueInput } from "../stage/stage-types";
import { csvCell } from "../testing/synthetic-sales-file";
import { readOpenItems } from "./open-items-profile";
import { reconcileOpenItems } from "./open-items-reconcile";
import { toOpenItemRow } from "./open-items-rows";
import { OPENING_ITEMS_NOTICE, OpeningItemsService } from "./opening-items.service";

const HEADERS = ["Customer", "Number", "Date", "Due Date", "Open Balance", "Original Amount"];
const csv = (rows: string[][], headers = HEADERS) =>
  Buffer.from([headers, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n");
const read = (rows: string[][], cutoverDate = "2026-11-30") =>
  readOpenItems(csv(rows), { cutoverDate });
const at = { tenantId: "t-1", batchId: "b-1", fileId: "f-1", source: "QUICKBOOKS" as const };
const ABC = [
  ["Acme Foods", "1001", "9/15/2026", "10/15/2026", "75.00", "100.00"],
  ["Acme Foods", "1002", "2026-11-03", "2026-12-03", "50.00", ""],
  ["Acme Market", "CM-7", "10/21/2026", "", "-40.00", "-40.00"],
];

describe("open items: the date order is asked, never guessed (R-2568)", () => {
  const AMBIG = [
    ["Acme Foods", "3001", "01/02/2026", "03/04/2026", "10.00", ""],
    ["Acme Foods", "3002", "02/03/2026", "", "20.00", ""],
  ];

  it("a file of only ambiguous days asks for the order and reads nothing", async () => {
    await expect(read(AMBIG)).rejects.toMatchObject({ code: "DATE_ORDER" });
  });

  it("with DMY chosen, 01/02/2026 is 2026-02-01", async () => {
    const r = await readOpenItems(csv(AMBIG), { cutoverDate: "2026-11-30", dateOrder: "DMY" });
    expect(r.items.map((i) => i.docDate)).toEqual(["2026-02-01", "2026-03-02"]);
  });

  it("a day-first file read month-first is refused", async () => {
    const rows = [["Acme Foods", "3003", "25/03/2026", "", "10.00", ""]];
    await expect(read(rows)).rejects.toMatchObject({ code: "DATE_ORDER" });
  });
});

describe("IF-3a open items: read", () => {
  it("reads a Windows-1252 open-items file with a FILE_ENCODING warning", async () => {
    const text = [HEADERS, ["Café Acme", "2001", "9/15/2026", "10/15/2026", "12.50", ""]]
      .map((r) => r.map(csvCell).join(","))
      .join("\r\n");
    const r = await readOpenItems(Buffer.from(text, "latin1"), { cutoverDate: "2026-11-30" });
    expect(r.items.map((i) => [i.customer, i.number, i.balance])).toEqual([
      ["Café Acme", "2001", 12.5],
    ]);
    expect(r.issues.filter((i) => i.code === "FILE_ENCODING")).toEqual([
      expect.objectContaining({ severity: "WARNING" }),
    ]);
  });

  it("A has 1001 and 1002, B has credit CM-7: two INVOICE rows and one CREDIT_MEMO, each date as written", async () => {
    const r = await read(ABC);
    expect(r.items.map((i) => [i.customer, i.number, i.docDate, i.dueDate, i.balance])).toEqual([
      ["Acme Foods", "1001", "2026-09-15", "2026-10-15", 75],
      ["Acme Foods", "1002", "2026-11-03", "2026-12-03", 50],
      ["Acme Market", "CM-7", "2026-10-21", null, -40],
    ]);
    const rows = r.items.map((i) => toOpenItemRow(i, at));
    expect(rows.map((x) => [x.kind, x.sourceKey, x.sourceBalance, x.total, x.linesTotal])).toEqual([
      ["INVOICE", "untyped+:1001", 75, 100, 0],
      ["INVOICE", "untyped+:1002", 50, null, 0],
      ["CREDIT_MEMO", "untyped-:cm-7", 40, 40, 0],
    ]);
    expect(rows[0]!.docDate.toISOString()).toBe("2026-09-15T00:00:00.000Z");
    expect(rows[2]!.dueDate).toBeNull();
  });

  it("a blank due date is a WARNING and stays blank; nothing is invented", async () => {
    const r = await read([ABC[2]!]);
    expect(r.items[0]!.dueDate).toBeNull();
    expect(r.issues.map((i) => [i.severity, i.code])).toEqual([["WARNING", "BLANK_DUE_DATE"]]);
  });

  it("an open balance of 10.005 is an ERROR and is not read as 10.01 or 10.00", async () => {
    const r = await read([["Acme Foods", "1003", "9/21/2026", "10/21/2026", "10.005", ""]]);
    expect(r.items).toEqual([]);
    expect(r.issues.map((i) => [i.severity, i.code, i.physicalLine])).toEqual([
      ["ERROR", "BAD_MONEY", 2],
    ]);
  });

  it("the same document twice in one file is an ERROR on both rows and neither is read", async () => {
    const r = await read([ABC[0]!, ["Acme Foods", " 1001 ", "9/16/2026", "", "5.00", ""]]);
    expect(r.items).toEqual([]);
    expect(r.issues.filter((i) => i.code === "OPEN_ITEM_DUPLICATE").map((i) => i.severity)).toEqual(
      ["ERROR", "ERROR"],
    );
  });

  it("REG-IF3B PR2 duplicate pass and key agree: case and spacing copies are one document", async () => {
    for (const [a, b] of [
      ["INV-7", "inv-7 "],
      ["INV  7", "INV 7"],
    ]) {
      const r = await read([
        ["Acme Foods", a, "9/15/2026", "", "5.00", ""],
        ["Acme Foods", b, "9/16/2026", "", "6.00", ""],
      ]);
      expect(r.items).toEqual([]);
      expect(r.issues.filter((i) => i.code === "OPEN_ITEM_DUPLICATE")).toHaveLength(2);
      const one = async (n: string) =>
        toOpenItemRow((await read([["Acme Foods", n, "9/15/2026", "", "5.00", ""]])).items[0]!, at);
      const [ra, rb] = [await one(a), await one(b)];
      expect(ra.sourceKey).toBe(rb.sourceKey);
      expect(ra.sourceNumber).toBe(a.trim());
    }
  });

  it("a document dated after the cutover day is an ERROR and is not read", async () => {
    const r = await read([["Acme Foods", "1004", "12/21/2026", "12/31/2026", "9.00", ""]]);
    expect(r.items).toEqual([]);
    expect(r.issues.map((i) => [i.severity, i.code])).toEqual([["ERROR", "AFTER_CUTOVER"]]);
    expect(r.issues[0]!.message).toBe(
      "Dated December 21, 2026, after your start date of November 30, 2026. Skipped: enter it in RouteFlow.",
    );
  });

  it("an open balance of 0.00 is counted and skipped, never a 0.00 document", async () => {
    const r = await read([["Acme Foods", "1005", "9/21/2026", "10/21/2026", "0.00", "20.00"]]);
    expect(r.items).toEqual([]);
    expect(r.zeroSkipped).toBe(1);
    expect(r.issues).toEqual([]);
  });

  it("a file without the open-items columns is refused whole", async () => {
    await expect(
      readOpenItems(csv([["x"]], ["Invoice Number"]), { cutoverDate: "2026-11-30" }),
    ).rejects.toMatchObject({
      code: "UNKNOWN_SHAPE",
      message:
        "This report needs the columns Customer, Number, Date, Due Date and Open Balance. Missing: Customer, Date, Due Date, Open Balance.",
    });
  });
});

describe("IF-3a open items: reconcile", () => {
  const signed = (row: ReturnType<typeof toOpenItemRow>) => ({
    customer: row.sourceCustomerKey,
    balance: row.kind === "CREDIT_MEMO" ? -row.sourceBalance : row.sourceBalance,
  });

  it("source totals per sign equal staged totals, per customer and overall", async () => {
    const r = await read(ABC);
    const staged = r.items.map((i) => signed(toOpenItemRow(i, at)));
    const out = reconcileOpenItems(r.sourceRows, staged);
    const side = { debit: 125, credit: 40, net: 85 };
    expect(out.overall).toEqual({ source: side, staged: side, matches: true });
    expect(out.customers).toEqual([
      {
        customer: "Acme Foods",
        source: { debit: 125, credit: 0, net: 125 },
        staged: { debit: 125, credit: 0, net: 125 },
        matches: true,
      },
      {
        customer: "Acme Market",
        source: { debit: 0, credit: 40, net: -40 },
        staged: { debit: 0, credit: 40, net: -40 },
        matches: true,
      },
    ]);
  });

  it("a held row shows as a gap: the source side keeps it, the staged side does not", async () => {
    const r = await read([...ABC, ["Acme Market", "CM-7", "10/22/2026", "", "-1.10", ""]]);
    const staged = r.items.map((i) => signed(toOpenItemRow(i, at)));
    const out = reconcileOpenItems(r.sourceRows, staged);
    const market = out.customers.find((c) => c.customer === "Acme Market")!;
    expect(market.source.credit).toBe(41.1);
    expect(market.staged.credit).toBe(0);
    expect(market.matches).toBe(false);
    expect(out.overall.matches).toBe(false);
  });

  // R-793 F1: a held row whose balance reads non-zero is money the file states, so it stays on the source side.
  const reconcileRead = async (rows: string[][]) => {
    const r = await read(rows);
    return reconcileOpenItems(
      r.sourceRows,
      r.items.map((i) => signed(toOpenItemRow(i, at))),
    );
  };

  it("a row naming no customer is held, and its 50.00 still shows on the source side as a gap", async () => {
    const out = await reconcileRead([
      ["Acme Foods", "1001", "9/21/2026", "10/21/2026", "100.00", ""],
      ["", "1002", "9/22/2026", "10/22/2026", "50.00", ""],
    ]);
    expect(out.overall.source.debit).toBe(150);
    expect(out.overall.staged.debit).toBe(100);
    expect(out.overall.matches).toBe(false);
  });

  it("an unreadable Original Amount holds the row, and its 100.00 open balance still shows as a gap", async () => {
    const out = await reconcileRead([
      ["Acme Foods", "1001", "9/21/2026", "10/21/2026", "100.00", "abc"],
    ]);
    expect(out.overall.source.debit).toBe(100);
    expect(out.overall.staged.debit).toBe(0);
    expect(out.overall.matches).toBe(false);
  });

  it("a row naming no document number is held, and its -25.00 credit still shows as a gap", async () => {
    const out = await reconcileRead([["Acme Market", "", "9/21/2026", "", "-25.00", ""]]);
    expect(out.overall.source.credit).toBe(25);
    expect(out.overall.staged.credit).toBe(0);
    expect(out.overall.matches).toBe(false);
  });

  it("matches per sign, never on the net: +10.00 and -10.00 in the file against nothing staged is a gap", () => {
    const rows = [
      { customer: "Acme Foods", balance: 10 },
      { customer: "Acme Foods", balance: -10 },
    ];
    const out = reconcileOpenItems(rows, []);
    expect(out.overall.source.net).toBe(0);
    expect(out.overall.staged.net).toBe(0);
    expect(out.overall.matches).toBe(false);
    expect(out.customers[0]!.matches).toBe(false);
  });

  it("matches per sign: debits equal but credits differ is a gap, and so is the reverse", () => {
    const debitsOnly = reconcileOpenItems(
      [{ customer: "Acme Foods", balance: 10 }],
      [
        { customer: "Acme Foods", balance: 10 },
        { customer: "Acme Foods", balance: -5 },
      ],
    );
    expect(debitsOnly.overall.matches).toBe(false);
    const creditsOnly = reconcileOpenItems(
      [{ customer: "Acme Foods", balance: -5 }],
      [
        { customer: "Acme Foods", balance: 7 },
        { customer: "Acme Foods", balance: -5 },
      ],
    );
    expect(creditsOnly.overall.matches).toBe(false);
  });

  it("sums in cents: 0.01 + 0.06 is exactly 0.07 on both sides (a float sum reads 7 against 7.000000000000001)", () => {
    const rows = [
      { customer: "Acme Foods", balance: 0.01 },
      { customer: "Acme Foods", balance: 0.06 },
    ];
    const out = reconcileOpenItems(rows, [{ customer: "Acme Foods", balance: 0.07 }]);
    expect(out.overall.source.debit).toBe(0.07);
    expect(out.overall.matches).toBe(true);
  });
});

describe("W-1437 PR-1: open items, the same rule", () => {
  it("a Windows-1252 file with ACME E-acute right-quote and a stray 0xA0 keeps the name and shows the check", async () => {
    const text = (s: string) => [...s].map((c) => c.charCodeAt(0));
    const bytes = Buffer.concat([
      Buffer.from(HEADERS.map(csvCell).join(",") + "\r\n"),
      Buffer.from([
        ...text('"ACM'),
        0xc9,
        0x92,
        ...text('S TACOS",2001,9/15/2026,10/15/2026,12.50,\r\n"Acme'),
        0xa0,
        ...text('Foods",2002,9/15/2026,10/15/2026,5.00,\r\n'),
      ]),
    ]);
    const r = await readOpenItems(bytes, { cutoverDate: "2026-11-30" });
    expect(r.items.map((i) => i.customer)).toEqual(["ACMÉ’S TACOS", "Acme Foods"]);
    expect(r.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(["FILE_ENCODING", "ENCODING_CHECK"]),
    );
  });
});

describe("W-1437 PR-1: open items, last line without a newline", () => {
  it("names the last line by its own number", async () => {
    const bytes = Buffer.concat([
      Buffer.from(HEADERS.map(csvCell).join(",") + "\r\n"),
      Buffer.from('"Acme', "latin1"),
      Buffer.from([0xa0]),
      Buffer.from('Foods",2001,9/15/2026,10/15/2026,5.00,\r\n', "latin1"),
      Buffer.from('"Café Acme",2002,9/15/2026,10/15/2026,6.00,', "utf8"),
    ]);
    const r = await readOpenItems(bytes, { cutoverDate: "2026-11-30" });
    const check = r.issues.find((i) => i.code === "ENCODING_CHECK");
    expect(check?.physicalLine).toBe(3);
  });
});

// W-1437 PR-5 (decision rows :80, :210): C7 duplicate check, S1 Total rows, S2 unnumbered payments.
describe("W-1437 PR-5: opening parse", () => {
  const codes = (r: { issues: StageIssueInput[] }, code: string): StageIssueInput[] =>
    r.issues.filter((i) => i.code === code);

  it("one number with a debit and a credit is two rows", async () => {
    const r = await read([
      ["Acme Foods", "1029", "9/15/2026", "10/15/2026", "30.00", ""],
      ["Acme Foods", "1029", "9/16/2026", "10/16/2026", "-5.00", ""],
    ]);
    expect(r.items.map((i) => i.balance)).toEqual([30, -5]);
    expect(codes(r, "OPEN_ITEM_DUPLICATE")).toEqual([]);
    const keys = r.items.map((i) => toOpenItemRow(i, at).sourceKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("one number under two customers stays an ERROR on both rows, naming both customers", async () => {
    for (const [a, b] of [
      ["30.00", "5.00"],
      ["30.00", "-5.00"],
    ]) {
      const r = await read([
        ["Acme Foods", "1029", "9/15/2026", "", a!, ""],
        ["Acme Market", "1029", "9/16/2026", "", b!, ""],
      ]);
      expect(r.items).toEqual([]);
      const dup = codes(r, "OPEN_ITEM_DUPLICATE");
      expect(dup.map((i) => i.severity)).toEqual(["ERROR", "ERROR"]);
      for (const i of dup) {
        expect(i.message).toContain("Acme Foods");
        expect(i.message).toContain("Acme Market");
      }
    }
  });

  it("the same number, sign and customer twice stays an ERROR; the other sign still reads", async () => {
    const r = await read([
      ["Acme Foods", "1029", "9/15/2026", "", "30.00", ""],
      ["Acme Foods", "1029", "9/16/2026", "", "31.00", ""],
      ["acme  foods", "1029", "9/17/2026", "", "-5.00", ""],
    ]);
    expect(r.items.map((i) => i.balance)).toEqual([-5]);
    expect(codes(r, "OPEN_ITEM_DUPLICATE")).toHaveLength(2);
  });

  describe("a Total row is a checksum, never source", () => {
    const body = [...ABC];
    const withTotals = (grand: string, foods = "125.00") => [
      ...body.slice(0, 2),
      ["Total Acme Foods", "", "", "", foods, ""],
      body[2]!,
      ["Total Acme Market", "", "", "", "-40.00", ""],
      ["TOTAL", "", "", "", grand, ""],
    ];

    it("section and grand totals that tie add nothing to the source side and raise no issue", async () => {
      const r = await read(withTotals("85.00"));
      expect(r.sourceRows.map((s) => s.balance)).toEqual([75, 50, -40]);
      expect(r.issues).toEqual([expect.objectContaining({ code: "BLANK_DUE_DATE" })]);
      expect(r.items).toHaveLength(3);
    });

    it("a grand Total that differs from the rows is an ERROR, still never source", async () => {
      const r = await read(withTotals("86.00"));
      const bad = codes(r, "OPEN_ITEM_TOTAL_MISMATCH");
      expect(bad).toHaveLength(1);
      expect(bad[0]).toMatchObject({ severity: "ERROR" });
      expect(r.sourceRows.map((s) => s.balance)).toEqual([75, 50, -40]);
    });

    it("a section Total that differs from its customer's rows is an ERROR", async () => {
      const r = await read(withTotals("85.00", "124.99"));
      expect(codes(r, "OPEN_ITEM_TOTAL_MISMATCH")).toHaveLength(1);
    });

    it("a real held row still counts on the source side and in the section sum (R-793 F1)", async () => {
      const r = await read([
        ["Acme Foods", "1001", "soon", "", "75.00", ""],
        ["Acme Foods", "1002", "9/16/2026", "", "50.00", ""],
        ["Total Acme Foods", "", "", "", "125.00", ""],
      ]);
      expect(r.sourceRows.map((s) => s.balance)).toEqual([75, 50]);
      expect(codes(r, "OPEN_ITEM_TOTAL_MISMATCH")).toEqual([]);
      expect(codes(r, "BLANK_DOCUMENT_NUMBER")).toEqual([]);
    });

    it("a customer named Total Foods with a document number is a real row", async () => {
      const r = await read([["Total Foods", "7001", "9/15/2026", "", "10.00", ""]]);
      expect(r.items.map((i) => i.customer)).toEqual(["Total Foods"]);
      expect(r.sourceRows).toHaveLength(1);
    });
  });

  describe("a blank-number payment is held with a release", () => {
    const PAY_TEXT =
      "This payment of 25.00 from Acme Foods dated 3/25/2026 has no reference number, so it is held. Give it a reference number in your accounting software and upload the file again.";
    const pay = (date = "3/25/2026", amount = "-25.00") => ["Acme Foods", "", date, "", amount, ""];

    it("is an ERROR issue that asks for a reference, never staged and never given a key", async () => {
      const r = await read([pay()]);
      expect(r.items).toEqual([]);
      expect(codes(r, "BLANK_DOCUMENT_NUMBER")).toEqual([]);
      const held = codes(r, "OPEN_ITEM_UNNUMBERED_PAYMENT");
      expect(held).toHaveLength(1);
      expect(held[0]).toMatchObject({ severity: "ERROR" });
      expect(held[0]!.message).toBe(PAY_TEXT);
      expect(held[0]!.message).toContain("Acme Foods");
      expect(r.sourceRows.map((s) => s.balance)).toEqual([-25]);
    });

    it("two unnumbered same-day same-amount payments are 2 rows, never merged", async () => {
      const r = await read([pay(), pay()]);
      const held = codes(r, "OPEN_ITEM_UNNUMBERED_PAYMENT");
      expect(held).toHaveLength(2);
      expect(new Set(held.map((h) => h.sourceDocKey)).size).toBe(2);
      expect(r.sourceRows).toHaveLength(2);
    });

    it("a blank-number debit is still BLANK_DOCUMENT_NUMBER", async () => {
      const r = await read([pay("3/25/2026", "25.00")]);
      expect(codes(r, "BLANK_DOCUMENT_NUMBER")).toHaveLength(1);
      expect(codes(r, "BLANK_DOCUMENT_NUMBER")[0]!.message).toBe(
        "No document number. Add one in your accounting software and export again.",
      );
      expect(codes(r, "OPEN_ITEM_UNNUMBERED_PAYMENT")).toEqual([]);
    });

    it("a payment dated after the cutover day carries the same text", async () => {
      const r = await read([pay("12/25/2026")]);
      const held = codes(r, "OPEN_ITEM_UNNUMBERED_PAYMENT");
      expect(held).toHaveLength(1);
      expect(held[0]!.message).toBe(PAY_TEXT.replace("3/25/2026", "12/25/2026"));
    });

    it("the occurrence key reads the calendar day, so 03/25/2026 and 3/25/2026 are one group of two", async () => {
      const r = await read([pay("03/25/2026"), pay("3/25/2026"), pay("3/26/2026")]);
      const keys = codes(r, "OPEN_ITEM_UNNUMBERED_PAYMENT").map((h) => h.sourceDocKey!);
      expect(keys).toHaveLength(3);
      const [a, b, c] = keys.map((k) => k.split("|"));
      expect(a!.slice(0, -1)).toEqual(b!.slice(0, -1));
      expect([a!.at(-1), b!.at(-1)]).toEqual(["1", "2"]);
      expect(a!.slice(0, -1)).not.toEqual(c!.slice(0, -1));
      expect(a!.join("|")).toContain("2026-03-25");
    });
  });

  describe("what is a Total row (decision :47, lead ruling)", () => {
    it("a customer named Total ... with a date is data: held and still on the source side", async () => {
      const r = await read([["Total Acme Payments", "", "3/25/2026", "", "-25.00", ""]]);
      expect(codes(r, "OPEN_ITEM_UNNUMBERED_PAYMENT")).toHaveLength(1);
      expect(codes(r, "OPEN_ITEM_TOTAL_MISMATCH")).toEqual([]);
      expect(r.sourceRows.map((s) => s.balance)).toEqual([-25]);
    });

    it("a Total row whose section was never opened above is data, as on master", async () => {
      const r = await read([
        ["Acme Foods", "1001", "9/15/2026", "", "75.00", ""],
        ["Total Acme Market", "", "", "", "75.00", ""],
      ]);
      expect(codes(r, "BLANK_DOCUMENT_NUMBER")).toHaveLength(1);
      expect(r.sourceRows.map((s) => s.balance)).toEqual([75, 75]);
    });

    it("a second Total for a section already closed is data", async () => {
      const r = await read([
        ["Acme Foods", "1001", "9/15/2026", "", "75.00", ""],
        ["Total Acme Foods", "", "", "", "75.00", ""],
        ["Total Acme Foods", "", "", "", "75.00", ""],
      ]);
      expect(r.sourceRows.map((s) => s.balance)).toEqual([75, 75]);
      expect(codes(r, "BLANK_DOCUMENT_NUMBER")).toHaveLength(1);
    });

    it("Total Acme Foods adds up the Parent:Job rows under it, with no false 0.00", async () => {
      const rows = (t: string) => [
        ["Acme Foods:Job 1", "1001", "9/15/2026", "", "30.00", ""],
        ["Acme Foods:Job 2", "1002", "9/16/2026", "", "20.00", ""],
        ["Acme Foods", "1003", "9/17/2026", "", "5.00", ""],
        ["Acme Market", "1004", "9/17/2026", "", "7.00", ""],
        ["Total Acme Foods", "", "", "", t, ""],
      ];
      const ok = await read(rows("55.00"));
      expect(ok.issues.map((i) => i.code)).not.toContain("OPEN_ITEM_TOTAL_MISMATCH");
      expect(ok.issues.map((i) => i.code)).not.toContain("OPEN_ITEM_TOTAL_UNMATCHED");
      const bad = await read(rows("56.00"));
      const mm = codes(bad, "OPEN_ITEM_TOTAL_MISMATCH");
      expect(mm).toHaveLength(1);
      expect(mm[0]!.message).toContain("55.00");
      expect(bad.sourceRows).toHaveLength(4);
    });

    it("a section the rows cannot be matched to is skipped with a WARNING, never an ERROR", async () => {
      const r = await read([
        ["Acme Foods", "", "", "", "", ""],
        ["Total Acme Foods", "", "", "", "10.00", ""],
      ]);
      expect(codes(r, "OPEN_ITEM_TOTAL_MISMATCH")).toEqual([]);
      const w = codes(r, "OPEN_ITEM_TOTAL_UNMATCHED");
      expect(w).toHaveLength(1);
      expect(w[0]).toMatchObject({ severity: "WARNING" });
      expect(r.sourceRows).toEqual([]);
    });
  });
});

describe("W-1437 staff wording of the opening-balances steps", () => {
  it("a staged opening batch says it is ready to review and that nothing is in the books", () => {
    expect(OPENING_ITEMS_NOTICE).toBe(
      "Ready to review. Nothing is in your books yet. Check the held items, then post from the Balances step.",
    );
  });

  it("an unanswered date question says nothing was saved yet (W-1938)", async () => {
    const prev = process.env[LEGACY_IMPORT_SWITCH_ENV];
    process.env[LEGACY_IMPORT_SWITCH_ENV] = "true";
    try {
      const prisma = { getTenantId: () => "t-1", tenantTransaction: jest.fn() };
      const features = { getEffectiveMode: jest.fn(async () => "on") };
      const svc = new OpeningItemsService(prisma as any, features as any);
      const attempt = svc.upload(
        "u-1",
        { cutoverDate: "2026-11-30" },
        {
          bytes: csv([
            ["Acme Foods", "3001", "01/02/2026", "03/04/2026", "10.00", ""],
            ["Acme Foods", "3002", "02/03/2026", "", "20.00", ""],
          ]),
          fileName: "acme-open.csv",
        },
      );
      await expect(attempt).rejects.toMatchObject({
        response: expect.objectContaining({
          code: "LEGACY_IMPORT_DATE_ORDER",
          message: "How are dates written in this file? Nothing was saved from this file yet.",
        }),
      });
      expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env[LEGACY_IMPORT_SWITCH_ENV];
      else process.env[LEGACY_IMPORT_SWITCH_ENV] = prev;
    }
  });

  it("a self-contradicting date file says nothing was saved yet, and opens no transaction (W-1938)", async () => {
    const prev = process.env[LEGACY_IMPORT_SWITCH_ENV];
    process.env[LEGACY_IMPORT_SWITCH_ENV] = "true";
    try {
      const prisma = { getTenantId: () => "t-1", tenantTransaction: jest.fn() };
      const features = { getEffectiveMode: jest.fn(async () => "on") };
      const svc = new OpeningItemsService(prisma as any, features as any);
      const attempt = svc.upload(
        "u-1",
        { cutoverDate: "2026-11-30" },
        {
          bytes: csv([
            ["Acme Foods", "3001", "25/03/2026", "", "10.00", ""],
            ["Acme Foods", "3002", "03/25/2026", "", "20.00", ""],
          ]),
          fileName: "acme-open.csv",
        },
      );
      await expect(attempt).rejects.toMatchObject({
        response: expect.objectContaining({
          code: "LEGACY_IMPORT_DATE_CONFLICT",
          message: expect.stringMatching(/Nothing was saved from this file yet\.$/),
        }),
      });
      expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env[LEGACY_IMPORT_SWITCH_ENV];
      else process.env[LEGACY_IMPORT_SWITCH_ENV] = prev;
    }
  });

  it("an upload after the balances are posted points at the customer's page", async () => {
    const prev = process.env[LEGACY_IMPORT_SWITCH_ENV];
    process.env[LEGACY_IMPORT_SWITCH_ENV] = "true";
    try {
      const tx = {
        $executeRaw: jest.fn(async () => 0),
        customer: { findMany: jest.fn(async () => []) },
        importExternalRef: { findMany: jest.fn(async () => []) },
        legacyImportBatch: { findFirst: jest.fn(async () => ({ id: "b-9", status: "CONFIRMED" })) },
        legacyImportFile: { findFirst: jest.fn(async () => null) },
      };
      const prisma = {
        getTenantId: () => "t-1",
        tenantTransaction: jest.fn(async (fn: any) => fn(tx)),
      };
      const features = { getEffectiveMode: jest.fn(async () => "on") };
      const svc = new OpeningItemsService(prisma as any, features as any);
      const attempt = svc.upload(
        "u-1",
        { cutoverDate: "2026-11-30" },
        { bytes: csv(ABC), fileName: "acme-open.csv" },
      );
      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(attempt).rejects.toMatchObject({
        response: expect.objectContaining({
          message:
            "Opening balances are already posted. Add a missed invoice from the customer's page.",
        }),
      });
    } finally {
      if (prev === undefined) delete process.env[LEGACY_IMPORT_SWITCH_ENV];
      else process.env[LEGACY_IMPORT_SWITCH_ENV] = prev;
    }
  });
});
