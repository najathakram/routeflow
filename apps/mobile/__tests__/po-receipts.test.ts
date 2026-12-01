import { readFileSync } from "fs";
import { join } from "path";
import type { PurchaseOrderReceipt } from "@routeflow/types";
import { fmtReceiptAt, poReceiptRows } from "../lib/po-receipts";

// W-1477 S2a (row 11, receipt records): mobile PO detail shows the receipts history web has, with
// who received each entry. RN screens are not rendered in this lane, so the wiring is source-pinned.
describe("poReceiptRows — the PO detail's Receipts card (W-1477 S2a)", () => {
  const receipt = (over: Partial<PurchaseOrderReceipt>): PurchaseOrderReceipt => ({
    id: "m1",
    kind: "RECEIPT",
    productId: "p1",
    productName: "Widget",
    quantity: 20,
    unitCost: 6,
    at: "2026-11-02T10:00:00.000Z",
    ...over,
  });

  it("says what, how many and who for each entry, in the server's order", () => {
    const rows = poReceiptRows([
      receipt({ id: "m2", receivedBy: { id: "u1", username: "acme-receiver" } }),
      receipt({ id: "m1x", kind: "REVERSAL", quantity: -20, receivedBy: null }),
      receipt({ id: "m0", productName: null }),
    ]);
    expect(rows.map((r) => [r.id, r.entry, r.product, r.quantity, r.by])).toEqual([
      ["m2", "Received", "Widget", 20, "acme-receiver"],
      ["m1x", "Correction", "Widget", -20, "—"],
      ["m0", "Received", "—", 20, "—"],
    ]);
  });

  it("an order with no receipts (or an older server without the field) has no rows", () => {
    expect(poReceiptRows(undefined)).toEqual([]);
    expect(poReceiptRows([])).toEqual([]);
  });

  it("formats the instant, and a bad value as a dash", () => {
    expect(fmtReceiptAt("2026-11-02T10:00:00.000Z")).toMatch(/2026/);
    expect(fmtReceiptAt("not a date")).toBe("—");
  });

  it("the PO detail screen renders the Receipts card from poReceiptRows(po.receipts)", () => {
    const screen = readFileSync(
      join(__dirname, "..", "app/(operator)/purchase-orders/[id].tsx"),
      "utf8",
    );
    expect(screen).toMatch(/poReceiptRows\(po\.receipts\)/);
    expect(screen).toContain("Receipts");
    expect(screen).toContain("Nothing received yet.");
    expect(screen).toMatch(/By \{r\.by\}/);
  });
});
