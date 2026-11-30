import { readFileSync } from "fs";
import { join } from "path";
// The real shared list (bare "@routeflow/types" maps to a hand mock in this jest config).
import { PURCHASE_ORDER_STATUS_VALUES } from "@routeflow/types/api/enums";
import { poActions, poStatusPill } from "../lib/po-list-logic";

// W-1477 S1: mobile offered Close only on RECEIVED while web (and now the server) allow SENT, PARTIAL
// and RECEIVED. One rule, the same table on both screens. S2b adds Cancel (DRAFT or SENT) and CANCELLED.
describe("poActions — PO detail actions per status (W-1477 S1, S2b)", () => {
  const table = Object.fromEntries(PURCHASE_ORDER_STATUS_VALUES.map((s) => [s, poActions(s)]));

  it("matches web's rule for every status", () => {
    expect(table).toEqual({
      DRAFT: { send: true, receive: false, close: false, cancel: true },
      SENT: { send: false, receive: true, close: true, cancel: true },
      PARTIAL: { send: false, receive: true, close: true, cancel: false },
      RECEIVED: { send: false, receive: false, close: true, cancel: false },
      CLOSED: { send: false, receive: false, close: false, cancel: false },
      CANCELLED: { send: false, receive: false, close: false, cancel: false },
    });
  });

  it("a cancelled PO reads Cancelled", () => {
    expect(poStatusPill("CANCELLED")).toEqual({ variant: "gray", label: "Cancelled" });
  });

  it("the PO detail screen takes its flags from poActions, not a local comparison", () => {
    const screen = readFileSync(
      join(__dirname, "..", "app/(operator)/purchase-orders/[id].tsx"),
      "utf8",
    );
    expect(screen).toMatch(
      /close:\s*canClose,\s*cancel:\s*canCancel,?\s*\}\s*=\s*poActions\(po\.status\)/,
    );
    expect(screen).not.toMatch(/canClose\s*=\s*po\.status/);
    expect(screen).toMatch(/useCancelPO\(\)/);
    expect(screen).toMatch(/\{canCancel \? \(/);
  });
});
