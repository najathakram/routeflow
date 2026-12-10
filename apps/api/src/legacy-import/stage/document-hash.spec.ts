import { documentContentHash } from "./document-hash";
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
