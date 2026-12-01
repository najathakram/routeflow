import { readFileSync } from "fs";
import { join } from "path";
import { PURCHASE_ORDER_STATUS_VALUES } from "@routeflow/types";
import { poActions } from "../lib/po-list-logic";

// W-1477 S1: mobile offered Close only on RECEIVED while web (and now the server) allow SENT, PARTIAL
// and RECEIVED. One rule, the same table on both screens.
describe("poActions — PO detail actions per status (W-1477 S1)", () => {
  const table = Object.fromEntries(PURCHASE_ORDER_STATUS_VALUES.map((s) => [s, poActions(s)]));

  it("matches web's rule for every status", () => {
    expect(table).toEqual({
      DRAFT: { send: true, receive: false, close: false },
      SENT: { send: false, receive: true, close: true },
      PARTIAL: { send: false, receive: true, close: true },
      RECEIVED: { send: false, receive: false, close: true },
      CLOSED: { send: false, receive: false, close: false },
    });
  });

  it("the PO detail screen takes its flags from poActions, not a local comparison", () => {
    const screen = readFileSync(
      join(__dirname, "..", "app/(operator)/purchase-orders/[id].tsx"),
      "utf8",
    );
    expect(screen).toMatch(/close:\s*canClose\s*\}\s*=\s*poActions\(po\.status\)/);
    expect(screen).not.toMatch(/canClose\s*=\s*po\.status/);
  });
});
