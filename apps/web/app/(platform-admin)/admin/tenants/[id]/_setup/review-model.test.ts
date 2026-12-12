import { buildRows } from "./feature-rows";
import {
  REASON_CHIPS,
  conflictSentence,
  missingFor,
  reasonOf,
  refusalSentence,
  tickWords,
  toChanges,
} from "./review-model";
import { NOW, SNAPSHOT } from "./setup.fixtures";

const rows = buildRows(SNAPSHOT);
const byKey = new Map(rows.map((r) => [r.key, r]));
const DAY = 86_400_000;

describe("review model (W-1954 A2c)", () => {
  it("a flip becomes the one verb that does it: GRANT, DENY or CLEAR", () => {
    const changes = toChanges(
      byKey,
      {
        routes: { to: false }, // in the plan, no override: DENY
        buyer_portal: { to: false }, // a free grant outside the plan: CLEAR it
        commissions: { to: true }, // denied but in the plan: CLEAR the deny
        recurring_invoices: { to: true, end: 30 }, // outside the plan: GRANT with an end
      },
      NOW,
    );
    expect(changes).toEqual([
      { type: "override", key: "routes", action: "DENY" },
      { type: "override", key: "buyer_portal", action: "CLEAR" },
      { type: "override", key: "commissions", action: "CLEAR" },
      {
        type: "override",
        key: "recurring_invoices",
        action: "GRANT",
        expiresAt: new Date(NOW.getTime() + 30 * DAY).toISOString(),
      },
    ]);
  });

  it("'No end date' sends an explicit null, never an absent field", () => {
    const [c] = toChanges(byKey, { recurring_invoices: { to: true, end: "none" } }, NOW);
    expect(c).toHaveProperty("expiresAt", null);
  });

  it("nothing is preselected: no chip is a reason until pressed; one chip is a complete reason", () => {
    expect(reasonOf(null, "")).toBe("");
    expect(reasonOf(null, "  ")).toBe("");
    expect(reasonOf(REASON_CHIPS[0], "")).toBe(REASON_CHIPS[0]);
    expect(reasonOf(REASON_CHIPS[0], "Asked on the phone")).toBe(
      `${REASON_CHIPS[0]}: Asked on the phone`,
    );
    expect(reasonOf(null, "Asked on the phone")).toBe("Asked on the phone");
  });

  it("Save names everything missing in one list", () => {
    expect(
      missingFor({ reason: "", confirm: "tick", ticked: false, typed: "", name: "Acme" }),
    ).toEqual(["a reason", "the box that says you checked"]);
    expect(
      missingFor({ reason: "x y z", confirm: "none", ticked: false, typed: "", name: "Acme" }),
    ).toEqual([]);
    expect(
      missingFor({ reason: "x y z", confirm: "typed", ticked: true, typed: "acme", name: "Acme" }),
    ).toEqual([]);
    expect(
      missingFor({ reason: "x y z", confirm: "typed", ticked: true, typed: "ac", name: "Acme" }),
    ).toEqual(["the business name typed in full"]);
  });

  it("the tick's words are built from the real changes", () => {
    const text = tickWords({
      rows: byKey,
      staged: { buyer_portal: { to: false }, recurring_invoices: { to: true, end: 14 } },
      lost: [{ key: "buyer_portal", why: "grant_removed" }],
      tenantName: "Acme Supply",
      now: NOW,
    });
    expect(text).toBe(
      "I checked: Acme Supply loses Buyer portal and gets Repeat invoices free until Dec 26, 2026.",
    );
  });

  it("a refusal says what to do next and names the row", () => {
    expect(refusalSentence({ code: "END_DATE_REQUIRED", key: "recurring_invoices" }, byKey)).toBe(
      "Choose how long Repeat invoices is free before you save. Nothing was saved.",
    );
    expect(refusalSentence({ code: "EXTRA_STILL_BILLED", key: "forecasting" }, byKey)).toBe(
      "Forecasting is an extra this business pays for, so turning it off would not stop the charge. End the extra in Plan and price. Nothing was saved.",
    );
    expect(refusalSentence({ code: "SOMETHING_ELSE" }, byKey)).toBeNull();
  });

  it("a conflict names its cause, never a person", () => {
    expect(conflictSentence({ cause: "CHANGED" }, byKey)).toBe(
      "Someone saved a change since you opened Setup. Nothing was saved.",
    );
    expect(
      conflictSentence({ cause: "EXPIRED", expiredKeys: ["buyer_portal", "commissions"] }, byKey),
    ).toBe(
      "An exception ended since you opened Setup (Buyer portal, Commissions). Nothing was saved.",
    );
    expect(conflictSentence({}, byKey)).toBe(
      "This business changed since you opened Setup. Nothing was saved.",
    );
  });
});
