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
  it("gives any other role the key figures only", () => {
    expect(defaultLayoutFor("builtin:CUSTOMER").widgets).toEqual(["stat-cards"]);
    expect(defaultLayoutFor("some-staff-role-id").widgets).toEqual(["stat-cards"]);
  });
});

describe("resolveLayoutDoc", () => {
  const base = defaultLayoutFor("builtin:OPERATOR");

  it("returns the role default when nothing is saved", () => {
    expect(resolveLayoutDoc(null, "builtin:OPERATOR")).toEqual(base);
    expect(resolveLayoutDoc({ widgets: "nope" }, "builtin:OPERATOR")).toEqual(base);
  });
  it("drops an id the table does not know", () => {
    const doc = resolveLayoutDoc(
      { version: 3, widgets: ["low-stock", "gone-widget", "stat-cards"], hidden: [] },
      "builtin:OPERATOR",
    );
    expect(doc.widgets).not.toContain("gone-widget");
    expect(doc.widgets.slice(0, 2)).toEqual(["low-stock", "stat-cards"]);
  });
  it("appends a default the saved doc has never seen, at the end", () => {
    const doc = resolveLayoutDoc(
      { version: 1, widgets: ["low-stock", "stat-cards"], hidden: [] },
      "builtin:OPERATOR",
    );
    expect(doc.widgets).toEqual(["low-stock", "stat-cards", "ar-aging", "overdue-invoices"]);
  });
  it("does not bring back a widget the person hid", () => {
    const doc = resolveLayoutDoc(
      {
        version: 1,
        widgets: ["stat-cards"],
        hidden: ["ar-aging", "overdue-invoices", "low-stock"],
      },
      "builtin:OPERATOR",
    );
    expect(doc.widgets).toEqual(["stat-cards"]);
    expect(doc.hidden).toEqual(["ar-aging", "overdue-invoices", "low-stock"]);
  });
  it("carries the version and drops a repeated id", () => {
    const doc = resolveLayoutDoc(
      { version: 7, widgets: ["stat-cards", "stat-cards"], hidden: [] },
      "builtin:OPERATOR",
    );
    expect(doc.version).toBe(7);
    expect(doc.widgets.filter((w) => w === "stat-cards")).toHaveLength(1);
  });
});

describe("id list parity", () => {
  it("the widget table lists exactly the shared widget ids, in order", () => {
    expect(DASHBOARD_WIDGETS.map((w) => w.id)).toEqual(ALL);
  });
});
