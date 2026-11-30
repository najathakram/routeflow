import { readFileSync } from "fs";
import { join } from "path";
// The real shared list (bare "@routeflow/types" maps to a hand mock in this jest config).
import { PURCHASE_ORDER_STATUS_VALUES } from "@routeflow/types/api/enums";
import { poActions, poCanCancel, poLifecycleLine, poStatusPill } from "../lib/po-list-logic";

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
    expect(screen).toMatch(/close:\s*canClose\s*\}\s*=\s*poActions\(po\.status\)/);
    // R-513 LOW: Cancel goes through the bill-aware rule, and the dates through the web-style formatter.
    expect(screen).toMatch(/const canCancel = poCanCancel\(po\)/);
    expect(screen).toMatch(/const lifecycle = poLifecycleLine\(po\)/);
    expect(screen).not.toMatch(/toLocaleDateString\(\)/);
    expect(screen).not.toMatch(/canClose\s*=\s*po\.status/);
    expect(screen).toMatch(/useCancelPO\(\)/);
    expect(screen).toMatch(/\{canCancel \? \(/);
  });
});

// R-513 LOW: mobile offered Cancel on a PO with a live supplier bill, and the server then refused it. Web hides it.
describe("poCanCancel — the status rule AND no live bill (W-1477 S2b)", () => {
  it.each([
    ["SENT, no bill", { status: "SENT" as const, vendorBill: null }, true],
    ["DRAFT, bill field absent", { status: "DRAFT" as const }, true],
    ["SENT with a DRAFT bill", { status: "SENT" as const, vendorBill: { status: "DRAFT" } }, false],
    ["SENT with a PAID bill", { status: "SENT" as const, vendorBill: { status: "PAID" } }, false],
    ["SENT with a VOID bill", { status: "SENT" as const, vendorBill: { status: "VOID" } }, true],
    ["PARTIAL, no bill", { status: "PARTIAL" as const, vendorBill: null }, false],
  ])("%s → %p", (_label, po, expected) => {
    expect(poCanCancel(po)).toBe(expected);
  });
});

// R-513 LOW: mobile printed the stamps with a bare toLocaleDateString() ("11/30/2026" on most devices) where web
// prints "Nov 30, 2026". Noon UTC keeps the day the same in any timezone the test box runs in.
describe("poLifecycleLine — the stamps read like web (W-1477 S2b)", () => {
  it("names each stamp the PO has, in order, as Mon D, YYYY", () => {
    expect(
      poLifecycleLine({
        sentAt: "2026-11-28T12:00:00.000Z",
        closedAt: null,
        cancelledAt: "2026-11-30T12:00:00.000Z",
      }),
    ).toBe("Sent Nov 28, 2026 · Cancelled Nov 30, 2026");
  });

  it("a PO from before the stamps (or a bad value) shows nothing", () => {
    expect(poLifecycleLine({})).toBe("");
    expect(poLifecycleLine({ sentAt: "not a date" })).toBe("");
  });
});
