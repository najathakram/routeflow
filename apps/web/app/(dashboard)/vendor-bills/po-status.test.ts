import { readFileSync } from "fs";
import { join } from "path";
import { billablePurchaseOrders, PO_STATUS_FILTERS } from "./po-status";

// W-1477 S2b (R-513 LOW): the vendor-bills page showed a cancelled PO as the raw "CANCELLED", had no Cancelled chip
// (and a Partial chip on PARTIALLY_RECEIVED, which the server never returns), and its bill form offered cancelled
// POs that the server then refused.
describe("vendor-bills PO status (W-1477 S2b)", () => {
  it("the chips are All plus every real status, Cancelled included", () => {
    expect(PO_STATUS_FILTERS).toEqual([
      { value: "", label: "All" },
      { value: "DRAFT", label: "Draft" },
      { value: "SENT", label: "Sent" },
      { value: "PARTIAL", label: "Partial" },
      { value: "RECEIVED", label: "Received" },
      { value: "CLOSED", label: "Closed" },
      { value: "CANCELLED", label: "Cancelled" },
    ]);
  });

  it("the bill form's PO picker drops closed and cancelled POs", () => {
    const pos = ["DRAFT", "SENT", "PARTIAL", "RECEIVED", "CLOSED", "CANCELLED"].map((status) => ({
      id: status,
      status,
    }));
    expect(billablePurchaseOrders(pos).map((p) => p.id)).toEqual([
      "DRAFT",
      "SENT",
      "PARTIAL",
      "RECEIVED",
    ]);
  });

  it("the page uses these and the shared PO badge, not its own status list", () => {
    const page = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(page).toMatch(/billablePurchaseOrders\(/);
    expect(page).toMatch(/poStatusBadge\(po\.status/);
    expect(page).not.toMatch(/PARTIALLY_RECEIVED/);
    expect(page).not.toMatch(/function poBadge/);
  });
});
