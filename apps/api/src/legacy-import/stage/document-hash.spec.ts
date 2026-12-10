import { documentContentHash, storedRowContentHash } from "./document-hash";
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
