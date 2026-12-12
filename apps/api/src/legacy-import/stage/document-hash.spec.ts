import {
  documentContentHash,
  existingLinesVerdict,
  storedRowContentHash,
  type ExistingLine,
  type IncomingLine,
} from "./document-hash";
import { toDocumentRow, toLineRows } from "./stage-rows";
import type { StageDocument } from "./stage-types";

/** One synthetic `acme` document, the same shape the grouper hands the writer (only the fields the hash reads). */
const fixtureDocument = (): StageDocument =>
  ({
    sourceKey: "untyped+:1001",
    docNumber: "1001",
    customerKey: "Acme Foods",
    issueDate: "2025-01-05",
    lines: [
      {
        lineNo: 1,
        kind: "PRODUCT",
        itemName: "Widget",
        description: "Acme Widget",
        quantity: 2,
        unitPrice: 5,
        total: 10,
        sku: null,
      },
      {
        lineNo: 2,
        kind: "PRODUCT",
        itemName: "Gadget",
        description: "Acme Gadget",
        quantity: 1,
        unitPrice: 7.5,
        total: 7.5,
        sku: null,
      },
    ],
  }) as unknown as StageDocument;

describe("documentContentHash (W-1890 rule E)", () => {
  // Taken from the function on master before W-1890 touched it. Staged rows made before the fix are compared against this
  // exact value, so it may never change for a document.
  it("returns the pinned value for one document, as it did before W-1890", () => {
    expect(documentContentHash(fixtureDocument())).toBe(
      "514689196308afd6e3cc3da387c2b581a6de5c89f1c122ee8fe702e057549716",
    );
  });
});

describe("storedRowContentHash (W-1890 rule D)", () => {
  const at = { tenantId: "acme-tenant", batchId: "acme-batch", fileId: "acme-file" };

  it("over the stored row and its lines equals the hash of the document they came from", () => {
    const doc = fixtureDocument();
    const row = toDocumentRow(doc, at);
    expect(storedRowContentHash(row, toLineRows(doc, row))).toBe(documentContentHash(doc));
  });

  it("with the lines removed equals the hash of the same document with no lines", () => {
    const doc = fixtureDocument();
    const row = toDocumentRow(doc, at);
    expect(storedRowContentHash(row, [])).toBe(documentContentHash({ ...doc, lines: [] }));
    expect(storedRowContentHash(row, [])).not.toBe(documentContentHash(doc));
  });

  it("reads Decimal-like column values and orders the lines by lineNo", () => {
    const doc = fixtureDocument();
    const row = toDocumentRow(doc, at);
    const decimal = (n: number) => ({ toString: () => n.toFixed(4) });
    const lines = toLineRows(doc, row)
      .map((l) => ({ ...l, qty: decimal(l.qty ?? 0), total: decimal(l.total ?? 0) }))
      .reverse();
    expect(storedRowContentHash(row, lines)).toBe(documentContentHash(doc));
  });
});

describe("existingLinesVerdict (W-1890 fix round 2: compare the lines, not only count and sum)", () => {
  const OWN = "acme-batch";
  const OTHER = "acme-other-batch";
  // a stored line: Decimal-like columns, as the database hands them back
  const stored = (over: Partial<ExistingLine> = {}): ExistingLine => ({
    lineNo: 1,
    kind: "PRODUCT",
    sourceItemText: "Widget A",
    description: "Acme Widget",
    qty: "15.000",
    unitPrice: "5.0000",
    total: "75.00",
    batchId: OWN,
    ...over,
  });
  // an incoming line: the raw createMany data
  const incoming = (over: Partial<IncomingLine> = {}): IncomingLine => ({
    lineNo: 1,
    kind: "PRODUCT",
    sourceItemText: "Widget A",
    description: "Acme Widget",
    qty: 15,
    unitPrice: 5,
    total: 75,
    ...over,
  });

  it("own lines, same count and sum, different item text -> own-conflict", () => {
    expect(
      existingLinesVerdict([stored()], [incoming({ sourceItemText: "Widget B" })], 75, OWN),
    ).toBe("own-conflict");
  });

  it("own lines, same count and total, a different qty and unit price split -> own-conflict", () => {
    expect(existingLinesVerdict([stored()], [incoming({ qty: 25, unitPrice: 3 })], 75, OWN)).toBe(
      "own-conflict",
    );
  });

  it("own lines, identical -> present", () => {
    expect(existingLinesVerdict([stored()], [incoming()], 75, OWN)).toBe("present");
  });

  it("own lines, incoming carries decimals that round to the stored values -> present", () => {
    const raw = incoming({ qty: 15.0004, unitPrice: 5.00004, total: 75.004 });
    expect(existingLinesVerdict([stored()], [raw], 75, OWN)).toBe("present");
  });

  it("own lines, a tie at the stored scale matches either stored side -> present", () => {
    for (const total of ["1.01", "1.00"]) {
      expect(
        existingLinesVerdict(
          [stored({ qty: "1.000", unitPrice: "1.0000", total })],
          [incoming({ qty: 1, unitPrice: 1, total: 1.005 })],
          Number(total), // the row's linesTotal is what the sum test compares with the stored sum
          OWN,
        ),
      ).toBe("present");
    }
  });

  it("own lines, nothing but null versus undefined text differs -> present", () => {
    expect(
      existingLinesVerdict(
        [stored({ description: null })],
        [incoming({ description: undefined })],
        75,
        OWN,
      ),
    ).toBe("present");
  });

  it("own lines, a qty off by more than half a unit of its scale is a different line -> own-conflict", () => {
    expect(existingLinesVerdict([stored()], [incoming({ qty: 15.0006 })], 75, OWN)).toBe(
      "own-conflict",
    );
  });

  it("another batch's equal lines -> duplicate", () => {
    expect(existingLinesVerdict([stored({ batchId: OTHER })], [incoming()], 75, OWN)).toBe(
      "duplicate",
    );
  });

  it("another batch's equal lines with a different item text are still duplicate (count plus sum, unchanged)", () => {
    expect(
      existingLinesVerdict(
        [stored({ batchId: OTHER })],
        [incoming({ sourceItemText: "Widget B" })],
        75,
        OWN,
      ),
    ).toBe("duplicate");
  });

  it("own and other lines mixed, equal count and sum -> duplicate", () => {
    const two = [
      stored({ batchId: OWN, total: "40.00" }),
      stored({ lineNo: 2, batchId: OTHER, total: "35.00" }),
    ];
    const lines = [incoming({ total: 40 }), incoming({ lineNo: 2, total: 35 })];
    expect(existingLinesVerdict(two, lines, 75, OWN)).toBe("duplicate");
  });

  it("another batch's unequal lines, none of them own -> other-import", () => {
    expect(
      existingLinesVerdict([stored({ batchId: OTHER, total: "50.00" })], [incoming()], 75, OWN),
    ).toBe("other-import");
  });

  it("own lines with a different count -> own-conflict", () => {
    expect(
      existingLinesVerdict(
        [stored()],
        [incoming({ total: 35 }), incoming({ lineNo: 2, total: 40 })],
        75,
        OWN,
      ),
    ).toBe("own-conflict");
  });
});
