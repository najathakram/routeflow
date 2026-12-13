import { DASHBOARD_WIDGET_ID_VALUES, defaultLayoutFor, resolveLayoutDoc } from "@routeflow/types";
import { DASHBOARD_WIDGETS } from "./registry";

/** W-1497 PR2: the saved-layout doc and its resolver are pure; the widget table and the id list agree. */
const ALL = [...DASHBOARD_WIDGET_ID_VALUES];

describe("defaultLayoutFor", () => {
  it("gives staff every widget in table order, version 0", () => {
    for (const role of ["builtin:OPERATOR", "builtin:TENANT_ADMIN"]) {
      expect(defaultLayoutFor(role)).toEqual({ version: 0, widgets: ALL, hidden: [] });
    }
  });
  it("gives a custom role the staff list, a CUSTOMER and a DRIVER what today's page shows them", () => {
    expect(defaultLayoutFor("some-staff-role-id").widgets).toEqual(ALL);
    expect(defaultLayoutFor("builtin:CUSTOMER").widgets).toEqual(["stat-cards", "recent-orders"]);
    expect(defaultLayoutFor("builtin:DRIVER").widgets).toEqual(["stat-cards"]);
  });
});

describe("resolveLayoutDoc", () => {
  const base = defaultLayoutFor("builtin:OPERATOR");

  it("returns the role default when nothing is saved", () => {
    expect(resolveLayoutDoc(null, base)).toEqual(base);
    expect(resolveLayoutDoc({ widgets: "nope" }, base)).toEqual(base);
  });
  it("drops an id the table does not know", () => {
    const doc = resolveLayoutDoc(
      { version: 3, widgets: ["low-stock", "gone-widget", "stat-cards"], hidden: [] },
      base,
    );
    expect(doc.widgets).not.toContain("gone-widget");
    expect(doc.widgets.filter((w) => w === "low-stock" || w === "stat-cards")).toEqual([
      "low-stock",
      "stat-cards",
    ]);
  });
  it("merges a default the saved doc has never seen after its nearest kept predecessor", () => {
    const doc = resolveLayoutDoc(
      { version: 1, widgets: ["low-stock", "stat-cards"], hidden: [] },
      base,
    );
    expect(doc.widgets).toEqual([
      "low-stock",
      "ops-figures",
      "recent-orders",
      "stat-cards",
      "pipeline",
      "ar-aging",
      "overdue-invoices",
      "urgent-orders",
      "route-runs",
      "driver-status",
    ]);
  });
  it("does not bring back a widget the person hid", () => {
    const doc = resolveLayoutDoc(
      {
        version: 1,
        widgets: ["stat-cards"],
        hidden: ALL.filter((id) => id !== "stat-cards"),
      },
      base,
    );
    expect(doc.widgets).toEqual(["stat-cards"]);
    expect(doc.hidden).toEqual(ALL.filter((id) => id !== "stat-cards"));
  });
  it("takes the version from the row column, not the doc JSON, and never goes below 0", () => {
    const saved = { version: 99, widgets: ["stat-cards", "stat-cards"], hidden: [] };
    const doc = resolveLayoutDoc(saved, base, 7);
    expect(doc.version).toBe(7);
    expect(doc.widgets.filter((w) => w === "stat-cards")).toHaveLength(1);
    expect(resolveLayoutDoc(saved, base, -4).version).toBe(0);
    expect(resolveLayoutDoc(null, base, 5).version).toBe(5);
    expect(resolveLayoutDoc({ widgets: "nope" }, base, 5).version).toBe(5);
  });
  it("an id in both lists resolves to hidden only", () => {
    const doc = resolveLayoutDoc(
      { version: 1, widgets: ["ar-aging", "stat-cards"], hidden: ["ar-aging"] },
      base,
    );
    expect(doc.widgets).not.toContain("ar-aging");
    expect(doc.hidden).toEqual(["ar-aging"]);
  });
});

describe("id list parity", () => {
  it("the widget table lists exactly the shared widget ids, in order", () => {
    expect(DASHBOARD_WIDGETS.map((w) => w.id)).toEqual(ALL);
  });
});

describe("W-1497 B1 role defaults and the merge rule", () => {
  const STAFF = [
    "stat-cards",
    "pipeline",
    "ar-aging",
    "overdue-invoices",
    "urgent-orders",
    "route-runs",
    "driver-status",
    "low-stock",
    "ops-figures",
    "recent-orders",
  ];
  it("a widget added to the role default appears after its nearest kept predecessor for a personalised doc", () => {
    const doc = resolveLayoutDoc(
      { version: 2, widgets: ["stat-cards", "low-stock", "ar-aging"], hidden: [] },
      defaultLayoutFor("builtin:OPERATOR"),
    );
    expect(doc.widgets).toEqual([
      "stat-cards",
      "pipeline",
      "low-stock",
      "ops-figures",
      "recent-orders",
      "ar-aging",
      "overdue-invoices",
      "urgent-orders",
      "route-runs",
      "driver-status",
    ]);
  });
  it("a hidden default id stays hidden", () => {
    const doc = resolveLayoutDoc(
      { version: 1, widgets: ["low-stock"], hidden: ["pipeline"] },
      defaultLayoutFor("builtin:OPERATOR"),
    );
    expect(doc.widgets).not.toContain("pipeline");
    expect(doc.hidden).toEqual(["pipeline"]);
    expect(doc.widgets[0]).toBe("low-stock");
  });
  it("a custom StaffRole id gets the staff default", () => {
    expect(defaultLayoutFor("some-staff-role-id").widgets).toEqual(STAFF);
  });
  it("CUSTOMER and DRIVER defaults are today's page", () => {
    expect(defaultLayoutFor("builtin:CUSTOMER").widgets).toEqual(["stat-cards", "recent-orders"]);
    expect(defaultLayoutFor("builtin:DRIVER").widgets).toEqual(["stat-cards"]);
  });
});
