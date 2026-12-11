import {
  SAMPLE_DESCRIPTION_HEADER,
  SAMPLE_HEADERS,
  buildSyntheticSalesFile,
  salesCsv,
} from "../testing/synthetic-sales-file";
import { createAdapterRegistry, defaultAdapterRegistry, defineAdapter } from "./adapter-registry";
import type { SourceAdapter } from "./adapter-types";
import { SALES_LINES_SAMPLE_ADAPTER } from "./sales-lines-sample";
import { fileBlockedMessage, readSalesFile } from "./read-sales-file";

type Row = string[];
const row = (over: Partial<Record<number, string>> = {}): Row => {
  const base = ["1001", "ACME", "3/4/2025", "Acme Widget", "", "3", "3.33", "10.00", ""];
  return base.map((v, i) => over[i] ?? v);
};

describe("sample-signature adapter: registry", () => {
  it("recognises the sample header (trimmed, 0xA0 already stripped by the decoder)", () => {
    const r = defaultAdapterRegistry.resolve([...SAMPLE_HEADERS]);
    expect(r).toEqual({ ok: true, adapter: SALES_LINES_SAMPLE_ADAPTER });
  });

  it("accepts any spelling in the description slot but exact names everywhere else", () => {
    const h = [...SAMPLE_HEADERS];
    h[4] = "Item Description";
    expect(defaultAdapterRegistry.resolve(h).ok).toBe(true);
    const wrong = [...SAMPLE_HEADERS];
    wrong[6] = "Price";
    expect(defaultAdapterRegistry.resolve(wrong).ok).toBe(false);
    const reordered = [...SAMPLE_HEADERS].reverse();
    expect(defaultAdapterRegistry.resolve(reordered).ok).toBe(false);
  });

  it("refuses an unknown header with one plain message, no line break", () => {
    const r = defaultAdapterRegistry.resolve(["Date", "Num", "Name", "Amount"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toMatch(/\.$/);
      expect(r.message).not.toMatch(/\n/);
    }
  });

  it("states linksKnown = false for the sample shape (no payment links in the file)", () => {
    expect(SALES_LINES_SAMPLE_ADAPTER.linksKnown).toBe(false);
  });

  it("linksKnown is required: defineAdapter throws without it", () => {
    const noLinks = {
      key: "x",
      version: 1,
      fileKind: "SALES_LINES",
      matches: () => true,
      adaptRecord: () => ({ line: null }),
    } as unknown;
    expect(() => defineAdapter(noLinks as Parameters<typeof defineAdapter>[0])).toThrow(
      /linksKnown/,
    );
  });

  it("refuses to register an adapter object that was never checked", () => {
    const unchecked = { ...SALES_LINES_SAMPLE_ADAPTER, dateColumn: undefined } as unknown;
    expect(() => createAdapterRegistry([unchecked as SourceAdapter])).toThrow(/dateColumn/);
  });

  it("refuses a registry with a duplicate key", () => {
    expect(() =>
      createAdapterRegistry([SALES_LINES_SAMPLE_ADAPTER, SALES_LINES_SAMPLE_ADAPTER]),
    ).toThrow(/duplicate/i);
  });

  it("refuses an ambiguous header (two adapters match)", () => {
    const twin = defineAdapter({ ...SALES_LINES_SAMPLE_ADAPTER, key: "twin" });
    const reg = createAdapterRegistry([SALES_LINES_SAMPLE_ADAPTER, twin]);
    const r = reg.resolve([...SAMPLE_HEADERS]);
    expect(r.ok).toBe(false);
  });

  it("an unknown layout says what to export, from where, and what to do next (W-1437)", () => {
    expect(defaultAdapterRegistry.resolve(["Foo", "Bar"])).toEqual({
      ok: false,
      message:
        "We can't read this report. Export Sales by Customer Detail from QuickBooks Desktop as CSV, then upload it again.",
    });
  });

  it("a header two layouts match says to export again with the default columns (W-1437)", () => {
    const twin = defineAdapter({ ...SALES_LINES_SAMPLE_ADAPTER, key: "twin" });
    const reg = createAdapterRegistry([SALES_LINES_SAMPLE_ADAPTER, twin]);
    expect(reg.resolve([...SAMPLE_HEADERS])).toEqual({
      ok: false,
      message: "We couldn't tell which report this is. Export it again with the default columns.",
    });
  });

  it("has no Type / Open Balance adapter yet", () => {
    const withType = [...SAMPLE_HEADERS, "Type", "Open Balance"];
    expect(defaultAdapterRegistry.resolve(withType).ok).toBe(false);
  });
});

// T4: the stored total is the file's Total, never qty x price.
describe("sample-signature adapter: money (T4)", () => {
  const adapt = (r: Row) =>
    SALES_LINES_SAMPLE_ADAPTER.adaptRecord({
      headers: [...SAMPLE_HEADERS],
      cells: r,
      recordNo: 2,
      physicalLine: 2,
    }).line;

  it("keeps the file Total when qty x price differs from it by 1 cent", () => {
    // 3 x 3.33 = 9.99, the file says 10.00
    const line = adapt(row());
    expect(line?.total).toBe(10);
    expect(line?.quantity).toBe(3);
    expect(line?.unitPrice).toBe(3.33);
  });

  it("does not rebuild a blank Total", () => {
    expect(adapt(row({ 7: "" }))?.total).toBeNull();
  });

  it("reads thousands commas and parentheses negatives", () => {
    const line = adapt(row({ 5: "1", 6: "1,234.50", 7: "(1,234.50)" }));
    expect(line?.unitPrice).toBe(1234.5);
    expect(line?.total).toBe(-1234.5);
  });

  it("leaves a blank quantity null, never 1", () => {
    expect(adapt(row({ 5: "" }))?.quantity).toBeNull();
  });

  it("accepts a 4-decimal unit price exactly", () => {
    const three = adapt(row({ 5: "3", 6: "0.333", 7: "1.00" }));
    expect(three?.unitPrice).toBe(0.333);
    expect(three?.total).toBe(1);
    expect(three?.defects).toEqual([]);
    expect(adapt(row({ 6: "0.3333" }))?.unitPrice).toBe(0.3333);
  });

  it("refuses a 5-decimal unit price, never rounds", () => {
    const line = adapt(row({ 6: "12.34567" }));
    expect(line?.unitPrice).toBeNull();
    expect(line?.defects).toEqual([
      expect.objectContaining({ code: "BAD_MONEY", column: "Item Price" }),
    ]);
  });

  it("guard: a 3-decimal Total is still refused", () => {
    const line = adapt(row({ 7: "10.005" }));
    expect(line?.total).toBeNull();
    expect(line?.defects).toEqual([
      expect.objectContaining({ code: "BAD_MONEY", column: "Total" }),
    ]);
  });

  it("a priced line with a blank Total gets a MISSING_TOTAL defect (R-176 F2), still not rebuilt", () => {
    const line = adapt(row({ 7: "" }));
    expect(line?.total).toBeNull();
    expect(line?.defects).toEqual([
      expect.objectContaining({ code: "MISSING_TOTAL", column: "Total" }),
    ]);
  });

  it("a note line with no numbers has no MISSING_TOTAL defect", () => {
    expect(adapt(row({ 3: "", 4: "call first", 5: "", 6: "", 7: "" }))?.defects).toEqual([]);
  });

  it("converts M/D/YYYY to an ISO date and defects an impossible one", () => {
    expect(adapt(row({ 2: "3/4/2025" }))?.issueDate).toBe("2025-03-04");
    expect(adapt(row({ 2: "12/31/2024" }))?.issueDate).toBe("2024-12-31");
    const bad = adapt(row({ 2: "2/30/2025" }));
    expect(bad?.issueDate).toBeNull();
    expect(bad?.defects[0]).toMatchObject({ code: "BAD_DATE" });
  });

  it("keeps the description verbatim, including line breaks", () => {
    expect(adapt(row({ 4: "line one\nline two" }))?.description).toBe("line one\nline two");
  });

  it("carries the physical line and record number for every issue row", () => {
    const line = adapt(row());
    expect(line).toMatchObject({ recordNo: 2, physicalLine: 2 });
  });
});

// T7, adapter half: an all-negative document that matches nothing is history only.
describe("readSalesFile date order", () => {
  it("a day-first file is blocked with a date-order question, never read month-first", async () => {
    const bytes = salesCsv(
      [
        ["3001", "ACME", "25/03/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
        ["3002", "ACME", "04/05/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
      ],
      { lead: [0xa0] },
    );
    const out = await readSalesFile(bytes);
    expect(out.blocked).toBe(true);
    expect(out.blockReasons).toContain("DATE_ORDER");
    expect(out.documents).toEqual([]);
  });
});

const dayFirstFile = () =>
  salesCsv(
    [
      ["3001", "ACME", "25/03/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
      ["3002", "ACME", "04/05/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
    ],
    { lead: [0xa0] },
  );

describe("defineAdapter validates every required field from one list (R-2571)", () => {
  const FIELDS = [
    "key",
    "version",
    "fileKind",
    "linksKnown",
    "dateOrder",
    "dateColumn",
    "matches",
    "adaptRecord",
  ] as const;

  it.each(FIELDS)("an adapter with no %s is refused", (field) => {
    const bad = { ...SALES_LINES_SAMPLE_ADAPTER, [field]: undefined } as unknown;
    expect(() => defineAdapter(bad as Parameters<typeof defineAdapter>[0])).toThrow(
      new RegExp(field),
    );
  });

  it.each([
    ["key", ""],
    ["version", 1.5],
    ["version", 0],
    ["fileKind", "OTHER"],
    ["matches", "yes"],
    ["adaptRecord", {}],
  ])("%s = %p is refused", (field, value) => {
    const bad = { ...SALES_LINES_SAMPLE_ADAPTER, [field as string]: value } as unknown;
    expect(() => defineAdapter(bad as Parameters<typeof defineAdapter>[0])).toThrow(
      new RegExp(field as string),
    );
  });
});

describe("date order comes from the adapter, once (R-2569)", () => {
  const dayFirst = () =>
    salesCsv(
      [
        ["3001", "ACME", "25/03/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
        ["3002", "ACME", "04/05/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
      ],
      { lead: [0xa0] },
    );

  it("defineAdapter refuses an adapter with no dateColumn", () => {
    const bad = { ...SALES_LINES_SAMPLE_ADAPTER, dateColumn: undefined } as unknown;
    expect(() => defineAdapter(bad as Parameters<typeof defineAdapter>[0])).toThrow(/dateColumn/);
    const neg = { ...SALES_LINES_SAMPLE_ADAPTER, dateColumn: -1 } as unknown;
    expect(() => defineAdapter(neg as Parameters<typeof defineAdapter>[0])).toThrow(/dateColumn/);
  });

  it("an adapter object with no dateColumn never stages a day-first file", async () => {
    const broken = {
      ...SALES_LINES_SAMPLE_ADAPTER,
      dateColumn: undefined,
    } as unknown as SourceAdapter;
    const registry = {
      adapters: [broken],
      resolve: () => ({ ok: true as const, adapter: broken }),
    };
    const out = await readSalesFile(dayFirst(), { registry }).catch((e: Error) => e);
    const staged = out instanceof Error ? [] : out.documents.map((d) => d.issueDate);
    expect(staged).not.toContain("2025-04-05");
  });

  it("adaptRecord reads the order the adapter declares", () => {
    const dmy = defineAdapter({ ...SALES_LINES_SAMPLE_ADAPTER, key: "dmy", dateOrder: "DMY" });
    const line = dmy.adaptRecord({
      headers: [...SAMPLE_HEADERS],
      cells: row({ 2: "25/03/2025" }),
      recordNo: 2,
      physicalLine: 2,
    }).line;
    expect(line?.issueDate).toBe("2025-03-25");
  });

  it("a trailing time does not hide the order: 25/03/2025 00:00 plus 04/05/2025 is blocked", async () => {
    const bytes = salesCsv(
      [
        ["3001", "ACME", "25/03/2025 00:00", "Acme Widget", "", "1", "5.00", "5.00", ""],
        ["3002", "ACME", "04/05/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
      ],
      { lead: [0xa0] },
    );
    const out = await readSalesFile(bytes);
    expect(out.blocked).toBe(true);
    expect(out.blockReasons).toContain("DATE_ORDER");
  });

  it("a file that contradicts itself is not asked 'choose the order'; it says the dates contradict", async () => {
    const bytes = salesCsv(
      [
        ["3001", "ACME", "25/03/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
        ["3002", "ACME", "03/25/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
      ],
      { lead: [0xa0] },
    );
    const out = await readSalesFile(bytes, { dateOrder: "DMY" });
    expect(out.blockReasons).toContain("DATE_ORDER_CONFLICT");
    const m = fileBlockedMessage(out.blockReasons);
    expect(m).toBe(
      "Some dates in this file are day first and some are month first. Fix them in your accounting software, then upload again. Nothing was saved from this file yet.",
    );
    expect(m).not.toContain("How are dates written in this file?");
  });

  it("a 2-digit year is refused but still counts for the order check", async () => {
    const bytes = salesCsv(
      [
        ["3001", "ACME", "25/03/25", "Acme Widget", "", "1", "5.00", "5.00", ""],
        ["3002", "ACME", "04/05/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
      ],
      { lead: [0xa0] },
    );
    const out = await readSalesFile(bytes);
    expect(out.blockReasons).toContain("DATE_ORDER");
  });
});

describe("a file of only ambiguous days asks, and a chosen order answers (R-2568)", () => {
  const ambiguous = () =>
    salesCsv(
      [
        ["4001", "ACME", "01/02/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
        ["4002", "ACME", "03/04/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
      ],
      { lead: [0xa0] },
    );

  it("returns the date-order question and stages nothing", async () => {
    const out = await readSalesFile(ambiguous());
    expect(out.blocked).toBe(true);
    expect(out.blockReasons).toContain("DATE_ORDER");
    expect(out.documents).toEqual([]);
  });

  it("with DMY chosen it stages 01/02/2025 as 2025-02-01", async () => {
    const out = await readSalesFile(ambiguous(), { dateOrder: "DMY" });
    expect(out.blocked).toBe(false);
    expect(out.documents.map((d) => d.issueDate)).toEqual(["2025-02-01", "2025-04-03"]);
  });

  it("a chosen order the file's own days contradict is still blocked", async () => {
    const out = await readSalesFile(dayFirstFile(), { dateOrder: "MDY" });
    expect(out.blockReasons).toContain("DATE_ORDER");
  });
});

describe("readSalesFile (T7 adapter half, end to end)", () => {
  it("stages an all-negative document as NEGATIVE_UNKNOWN, history only, never a credit", async () => {
    const bytes = salesCsv(
      [
        ["2001", "ACME", "1/15/2025", "Acme Widget", "", "2", "5.00", "10.00", ""],
        ["2002", "ACME", "1/16/2025", "Acme Widget", "", "-1", "5.00", "-5.00", ""],
        ["2002", "ACME", "1/16/2025", "", "Discount", "", "", "-2.00", ""],
      ],
      { lead: [0xa0] },
    );
    const out = await readSalesFile(bytes);
    const byNumber = Object.fromEntries(out.documents.map((d) => [d.docNumber, d]));
    expect(byNumber["2001"]).toMatchObject({ kind: "INVOICE", historyOnly: false });
    expect(byNumber["2002"]).toMatchObject({
      kind: "NEGATIVE_UNKNOWN",
      historyOnly: true,
      netTotal: -7,
      sourceKey: "untyped-:2002",
    });
    expect(out.documents.some((d) => d.kind === ("CREDIT_MEMO" as string))).toBe(false);
    expect(out.adapterKey).toBe(SALES_LINES_SAMPLE_ADAPTER.key);
    expect(out.linksKnown).toBe(false);
  });

  it("holds the twin's document whose row was short", async () => {
    const twin = buildSyntheticSalesFile({ withShortRow: true });
    const out = await readSalesFile(twin.bytes);
    const held = out.documents.filter((d) => d.held);
    expect(held).toHaveLength(1);
    expect(held[0].holdCodes).toContain("ROW_SHORT");
    expect(held[0].keyFinal).toBe(false);
    expect(out.blocked).toBe(false);
  });

  it("holds a document whose positive row was dropped, so its key sign cannot silently flip", async () => {
    const bytes = salesCsv([
      ["1001", "ACME", "1/15/2025", "Acme Widget", "", "6", "20.00", "120.00", "", "extra"],
      ["1001", "ACME", "1/15/2025", "", "Discount", "", "", "-20.00", ""],
      ["1002", "ACME", "1/15/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
    ]);
    const out = await readSalesFile(bytes);
    const d1001 = out.documents.find((d) => d.docNumber === "1001");
    expect(d1001).toMatchObject({ held: true, keyFinal: false });
    expect(d1001?.holdCodes).toContain("ROW_LONG");
    expect(out.documents.find((d) => d.docNumber === "1002")).toMatchObject({
      held: false,
      keyFinal: true,
    });
  });

  it("holds a document whose negative row was dropped (net would read +10, file says -20)", async () => {
    const bytes = salesCsv([
      ["3001", "ACME", "1/15/2025", "Acme Widget", "", "1", "10.00", "10.00", ""],
      ["3001", "ACME", "1/15/2025", "", "Discount", "", "", "-30.00"],
    ]);
    const out = await readSalesFile(bytes);
    expect(out.documents[0]).toMatchObject({ docNumber: "3001", held: true, keyFinal: false });
  });

  it("BLOCKS the file, with no documents out, when a row has no document number", async () => {
    const bytes = salesCsv([
      ["1001", "ACME", "1/15/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
      ["", "ACME", "1/15/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
    ]);
    const out = await readSalesFile(bytes);
    expect(out.blocked).toBe(true);
    expect(out.blockReasons).toContain("BLANK_DOCUMENT_NUMBER");
    expect(out.documents).toEqual([]);
    expect(out.issues.some((i) => i.code === "BLANK_DOCUMENT_NUMBER")).toBe(true);
  });

  it("BLOCKS the file when a short row has a blank first cell", async () => {
    const bytes = salesCsv([
      ["1001", "ACME", "1/15/2025", "Acme Widget", "", "1", "5.00", "5.00", ""],
      ["", "ACME"],
    ]);
    const out = await readSalesFile(bytes);
    expect(out.blocked).toBe(true);
    expect(out.blockReasons).toContain("ROW_SHORT");
    expect(out.documents).toEqual([]);
  });

  it("does not block on a blank line or an all-empty row", async () => {
    const bytes = Buffer.concat([
      salesCsv([["1001", "ACME", "1/15/2025", "Acme Widget", "", "1", "5.00", "5.00", ""]]),
      Buffer.from("\r\n,,,,,,,,\r\n"),
    ]);
    const out = await readSalesFile(bytes);
    expect(out.blocked).toBe(false);
    expect(out.documents).toHaveLength(1);
  });

  it("holds a document with a priced line and a blank Total (issue raised, key provisional)", async () => {
    const bytes = salesCsv([
      ["4001", "ACME", "1/15/2025", "Acme Widget", "", "2", "5.00", "", ""],
      ["4001", "ACME", "1/15/2025", "", "Discount", "", "", "-1.00", ""],
    ]);
    const out = await readSalesFile(bytes);
    expect(out.documents[0]).toMatchObject({ held: true, keyFinal: false });
    expect(out.issues.map((i) => i.code)).toContain("MISSING_TOTAL");
  });

  it("an empty file is refused with one plain sentence (W-1437)", async () => {
    await expect(readSalesFile(Buffer.from(""))).rejects.toMatchObject({
      code: "EMPTY_FILE",
      message: "This file is empty. Export the report again and upload it.",
    });
  });

  it("refuses an unknown header file before reading any row", async () => {
    const bytes = salesCsv([["a", "b"]], { headers: ["Foo", "Bar"] });
    await expect(readSalesFile(bytes)).rejects.toMatchObject({ code: "UNKNOWN_SHAPE" });
  });

  it("reads the synthetic twin into 50 documents with the stray byte reported once", async () => {
    const twin = buildSyntheticSalesFile({ withShortRow: false });
    const out = await readSalesFile(twin.bytes);
    expect(out.documents).toHaveLength(twin.documentCount);
    expect(out.documents).toHaveLength(50);
    expect(out.documents.reduce((n, d) => n + d.lines.length, 0)).toBe(170);
    expect(out.issues.filter((i) => i.code === "LEADING_BYTE_STRIPPED")).toHaveLength(1);
    expect(SAMPLE_DESCRIPTION_HEADER).toBe(SAMPLE_HEADERS[4]);
  });

  it("surfaces a short row as an issue and keeps the other rows", async () => {
    const twin = buildSyntheticSalesFile({ withShortRow: true });
    const out = await readSalesFile(twin.bytes);
    expect(out.issues.filter((i) => i.code === "ROW_SHORT")).toHaveLength(1);
    expect(out.documents.reduce((n, d) => n + d.lines.length, 0)).toBe(169);
  });
});
