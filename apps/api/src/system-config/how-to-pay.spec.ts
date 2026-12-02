import { readFileSync } from "fs";
import { join } from "path";
import { HOW_TO_PAY_LABELS, howToPayApplies, howToPayRows } from "./how-to-pay";
import { REMITTANCE_FIELDS } from "./system-config.service";

/**
 * W-1475 S4a (T18) / W-1486 T9: ONE builder for the "How to pay" rows, shared by statements and invoices. Rows come
 * from the remittance tab's fields, in `REMITTANCE_FIELDS` order, with the tab's own labels (SA-C 7288159670 and
 * 7290998993 C9); an empty field prints no row; the tab's Notes field prints last with no label.
 */
describe("howToPayRows (W-1475 T18, W-1486 T9)", () => {
  it("two fields set → two rows, in REMITTANCE_FIELDS order, with the tab's labels", () => {
    expect(howToPayRows({ achInstructions: "ACH to 000111", payToName: "Acme Foods LLC" })).toEqual(
      [
        { field: "payToName", label: "Pay to", value: "Acme Foods LLC" },
        { field: "achInstructions", label: "ACH instructions", value: "ACH to 000111" },
      ],
    );
  });

  it("nothing set → no rows (the block does not print)", () => {
    expect(howToPayRows({})).toEqual([]);
  });

  it("a blank or whitespace-only field prints no row; a value prints trimmed", () => {
    expect(
      howToPayRows({ bankName: "   ", accountName: "", payToName: "  Acme Foods LLC " }),
    ).toEqual([{ field: "payToName", label: "Pay to", value: "Acme Foods LLC" }]);
  });

  it("every field set → one row each, in REMITTANCE_FIELDS order, Notes last with no label", () => {
    const all = Object.fromEntries(REMITTANCE_FIELDS.map((f) => [f, `${f} value`]));
    const rows = howToPayRows(all);
    expect(rows.map((r) => r.field)).toEqual([...REMITTANCE_FIELDS]);
    expect(rows[rows.length - 1]).toEqual({ field: "notes", label: null, value: "notes value" });
    expect(rows.slice(0, -1).every((r) => typeof r.label === "string" && r.label.length > 0)).toBe(
      true,
    );
  });

  it("the labels are the remittance tab's labels, one per field", () => {
    expect(HOW_TO_PAY_LABELS).toEqual({
      payToName: "Pay to",
      bankName: "Bank name",
      accountName: "Account name",
      accountNumber: "Account number",
      routingNumber: "Routing number",
      achInstructions: "ACH instructions",
      wireInstructions: "Wire instructions",
      checkInstructions: "Paying by check",
      mailingAddress: "Mailing address (for checks)",
      notes: null,
    });
  });

  it("the labels match the settings tab's own field labels word for word", () => {
    const page = readFileSync(
      join(__dirname, "..", "..", "..", "web", "app", "(dashboard)", "settings", "page.tsx"),
      "utf8",
    );
    for (const label of Object.values(HOW_TO_PAY_LABELS)) {
      if (label)
        expect({ label, onTab: page.includes(`label="${label}"`) }).toEqual({ label, onTab: true });
    }
  });

  it("markup in a value is kept as text (the block never interprets it)", () => {
    expect(howToPayRows({ notes: "<b>Pay by the 5th</b>" })).toEqual([
      { field: "notes", label: null, value: "<b>Pay by the 5th</b>" },
    ]);
  });
});

describe("howToPayApplies (W-1486 T9: the invoice rule; statements print whenever a field is set)", () => {
  it.each([
    ["SENT", true],
    ["VIEWED", true],
    ["PARTIAL", true],
    ["OVERDUE", true],
    ["DRAFT", true],
    ["PAID", false],
    ["VOID", false],
    ["WRITTEN_OFF", false],
  ])("%s → %s", (status, applies) => {
    expect(howToPayApplies({ status })).toBe(applies);
  });

  it("a paid-at-sale counter invoice → false", () => {
    const at = "2026-11-30T15:00:00.000Z";
    expect(
      howToPayApplies({
        status: "PAID",
        createdAt: at,
        order: { counterSale: true },
        payments: [{ createdAt: at, status: "PAID" }],
      }),
    ).toBe(false);
  });
});
