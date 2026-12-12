import { buildRows, filterRows } from "./feature-rows";
import { SNAPSHOT } from "./setup.fixtures";

const rows = buildRows(SNAPSHOT);
const row = (key: string) => rows.find((r) => r.key === key)!;

describe("feature rows (W-1954 A2b)", () => {
  it("shows only boolean, non-internal, non-release features, grouped by the registry category", () => {
    expect(rows.map((r) => r.key).sort()).toEqual(
      ["buyer_portal", "commissions", "forecasting", "recurring_invoices", "routes"].sort(),
    );
    expect(row("recurring_invoices").group).toBe("Getting paid");
    expect(row("routes").group).toBe("Handing over");
    expect(row("buyer_portal").group).toBe("Selling");
  });

  it.each([
    ["routes", "On · needs setup: add a driver"],
    ["buyer_portal", /^On · free until Dec 15, 2026$/],
    ["commissions", "Off · turned off for this business"],
    ["recurring_invoices", "Off · part of Scale"],
    ["forecasting", "On · extra, charged"],
  ])("status of %s says the state, then the reason", (key, status) => {
    if (typeof status === "string") expect(row(key).status).toBe(status);
    else expect(row(key).status).toMatch(status);
  });

  it("an off row with an extra as its normal route prints the server's price; with none it prints Off", () => {
    const withExtra = buildRows({
      ...SNAPSHOT,
      effective: SNAPSHOT.effective.map((r) =>
        r.key === "recurring_invoices"
          ? {
              ...r,
              includedIn: [
                { kind: "extra" as const, key: "ri", name: "RI", monthlyPrice: "19.00" },
              ],
            }
          : r,
      ),
    });
    expect(withExtra.find((r) => r.key === "recurring_invoices")!.status).toBe(
      "Off · $19.00 a month",
    );
    const none = buildRows({
      ...SNAPSHOT,
      effective: SNAPSHOT.effective.map((r) =>
        r.key === "recurring_invoices" ? { ...r, includedIn: [] } : r,
      ),
    });
    expect(none.find((r) => r.key === "recurring_invoices")!.status).toBe("Off");
  });

  it("the reason an exception was made rides on the row", () => {
    expect(row("buyer_portal").note).toBe("“Free trial before moving to Growth”");
  });

  it("an exception that ended is listed with how it ended, never the word cleared", () => {
    const ended = row("recurring_invoices");
    expect(ended.note).toBe("Was free until Dec 1, 2026, now ended · “Holiday test”");
    const cleared = buildRows({
      ...SNAPSHOT,
      recentlyEnded: [{ ...SNAPSHOT.recentlyEnded[0], how: "cleared" }],
    }).find((r) => r.key === "recurring_invoices")!;
    expect(cleared.note).toBe("Was free, ended early on Dec 1, 2026 · “Holiday test”");
    expect(`${ended.note} ${cleared.note}`).not.toMatch(/cleared/i);
  });

  it("one control type per row: a switch, or a link for a charged extra, or nothing with its reason", () => {
    expect(row("buyer_portal").control).toBe("switch");
    expect(row("forecasting").control).toBe("link");
    const locked = buildRows({
      ...SNAPSHOT,
      effective: SNAPSHOT.effective.map((r) => (r.key === "routes" ? { ...r, actions: [] } : r)),
    }).find((r) => r.key === "routes")!;
    expect(locked.control).toBe("none");
  });

  it("a free extra is read-only like a charged one: a link to Plan and price, no switch", () => {
    const free = buildRows({
      ...SNAPSHOT,
      effective: SNAPSHOT.effective.map((r) =>
        r.key === "forecasting" ? { ...r, billing: { charged: false } } : r,
      ),
    }).find((r) => r.key === "forecasting")!;
    expect(free.control).toBe("link");
    expect(free.isException).toBe(true);
  });

  it("Exceptions lists current exceptions and, apart, the ones that ended; counts match the strip", () => {
    const f = filterRows(rows, "exceptions");
    expect(f.current.map((r) => r.key).sort()).toEqual(["buyer_portal", "commissions"]);
    expect(f.ended.map((r) => r.key)).toEqual(["recurring_invoices"]);
    expect(filterRows(rows, "on").current.map((r) => r.key)).toHaveLength(3);
    expect(filterRows(rows, "off").current.map((r) => r.key)).toHaveLength(2);
  });
});
