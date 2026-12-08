import type { NavLayout } from "@routeflow/types";
import {
  buildOperatorNav,
  buildOperatorNavIndex,
  type OperatorNavContext,
} from "./build-operator-nav";
import { invoiceLedNav, SALES_FIRST_NAV, type NavEntry, type NavGroup } from "./nav-config";

/**
 * W-1500 slice 1 (item 35): the Sales / Purchasing / Finance grouping as a second base menu, chosen by the stored
 * `preset`. A missing preset is classic, so nobody's menu changes until an admin applies one. The grouping moves pages
 * between groups only: the SET of pages is identical to classic for the same viewer ("never lose a feature").
 */
const ctx = (over: Partial<OperatorNavContext> = {}): OperatorNavContext => ({
  role: "TENANT_ADMIN",
  canActAsDriver: false,
  routesAccess: true,
  deliveryAccess: true,
  addonsLoading: false,
  hasSalesAgents: false,
  counterEnabled: false,
  regulatedLoading: false,
  regulatedSections: [],
  insightsAccess: false,
  plan: { flags: undefined, resolved: true, failed: false },
  modes: undefined,
  ...over,
});
const SPF: NavLayout = { pinned: [], order: [], hidden: [], preset: "sales-purchasing-finance" };
const withPreset = (over: Partial<OperatorNavContext> = {}, extra: Partial<NavLayout> = {}) =>
  ctx({ ...over, navLayout: { ...SPF, ...extra } });

const leaves = (nav: NavEntry[]) =>
  nav
    .flatMap((e) =>
      e.kind === "leaf" ? [e.href] : e.kind === "group" ? e.children.map((c) => c.href) : [],
    )
    .sort();
const group = (nav: NavEntry[], id: string) =>
  nav.find((e): e is NavGroup => e.kind === "group" && e.id === id);
const childHrefs = (nav: NavEntry[], id: string) => group(nav, id)?.children.map((c) => c.href);
const topIds = (nav: NavEntry[]) =>
  nav.map((e) => (e.kind === "leaf" ? e.href : e.kind === "group" ? e.id : `skeleton:${e.holds}`));

const VIEWERS: Array<[string, Partial<OperatorNavContext>]> = [
  ["plain", {}],
  ["counter + sales agents", { counterEnabled: true, hasSalesAgents: true }],
  ["no dispatch (Shipments falls back)", { routesAccess: false, deliveryAccess: false }],
  ["driver-capable operator", { role: "OPERATOR", canActAsDriver: true }],
  [
    "regulated + insights",
    { regulatedSections: [{ id: "r1", name: "Tobacco" }], insightsAccess: true },
  ],
  ["lite plan (reports gated)", { plan: { flags: [], resolved: true, failed: false } }],
];

describe("the Sales / Purchasing / Finance preset", () => {
  it.each(VIEWERS)("%s: the same pages as classic, none lost or added", (_name, over) => {
    expect(leaves(buildOperatorNav(withPreset(over)))).toEqual(leaves(buildOperatorNav(ctx(over))));
  });

  it("groups pages as the brief says: Sales, Purchasing, Warehouse, Finance", () => {
    const nav = buildOperatorNav(withPreset({ counterEnabled: true, hasSalesAgents: true }));
    expect(topIds(nav)).toEqual([
      "/dashboard",
      "sales",
      "dispatch",
      "purchasing",
      "warehouse",
      "finance",
      "reports",
      "/settings",
    ]);
    expect(childHrefs(nav, "sales")).toEqual([
      "/orders/counter-sale",
      "/orders",
      "/estimates",
      "/returns",
      "/customers",
      "/sales-agents",
    ]);
    expect(childHrefs(nav, "purchasing")).toEqual([
      "/purchase-orders",
      "/suppliers",
      "/vendor-bills",
      "/finance/statements",
    ]);
    expect(childHrefs(nav, "warehouse")).toEqual(["/inventory", "/products", "/promotions"]);
    expect(childHrefs(nav, "finance")).toEqual([
      "/invoices",
      "/statements",
      "/finance/payments",
      "/finance/payment-requests",
      "/credit-notes",
      "/finance/dashboard",
      "/finance/commissions",
    ]);
  });

  it("the invoice-led preset keeps the top-level grouping of Sales / Purchasing / Finance", () => {
    const nav = buildOperatorNav(ctx({ navLayout: { ...SPF, preset: "invoice-led" } }));
    expect(topIds(nav)).toEqual(topIds(buildOperatorNav(withPreset())));
  });

  it("invoice-led puts Invoices and Statements in Sales right after All Orders and Counter Sale (IF-7a)", () => {
    const over = { counterEnabled: true, hasSalesAgents: true };
    const nav = buildOperatorNav(ctx({ ...over, navLayout: { ...SPF, preset: "invoice-led" } }));
    expect(childHrefs(nav, "sales")).toEqual([
      "/orders/counter-sale",
      "/orders",
      "/invoices",
      "/statements",
      "/estimates",
      "/returns",
      "/customers",
      "/sales-agents",
    ]);
    expect(childHrefs(nav, "finance")).toEqual([
      "/finance/payments",
      "/finance/payment-requests",
      "/credit-notes",
      "/finance/dashboard",
      "/finance/commissions",
    ]);
  });

  it.each(VIEWERS)("invoice-led, %s: the same pages as classic, none lost or added", (_n, over) => {
    const led = ctx({ ...over, navLayout: { ...SPF, preset: "invoice-led" } });
    expect(leaves(buildOperatorNav(led))).toEqual(leaves(buildOperatorNav(ctx(over))));
  });

  it("invoiceLedNav fails loud when the Sales group has no /orders anchor", () => {
    const sales = SALES_FIRST_NAV.find((e) => e.kind === "group" && e.id === "sales") as NavGroup;
    const saved = sales.children.slice();
    sales.children.splice(0, sales.children.length, ...saved.filter((c) => c.href !== "/orders"));
    try {
      expect(() => invoiceLedNav()).toThrow(/no \/orders/);
    } finally {
      sales.children.splice(0, sales.children.length, ...saved);
    }
  });

  it("sales-purchasing-finance is unchanged: Invoices and Statements stay in Finance", () => {
    const nav = buildOperatorNav(withPreset());
    expect(childHrefs(nav, "sales")).not.toContain("/invoices");
    expect(childHrefs(nav, "finance")?.slice(0, 2)).toEqual(["/invoices", "/statements"]);
  });

  it("with no dispatch, Shipments sits at the end of Sales", () => {
    const nav = buildOperatorNav(withPreset({ routesAccess: false, deliveryAccess: false }));
    expect(childHrefs(nav, "sales")?.at(-1)).toBe("/shipments");
  });

  it("a saved order naming the old `orders` group still ranks Sales (an alias, never dropped)", () => {
    const nav = buildOperatorNav(withPreset({}, { order: ["orders", "finance"] }));
    expect(topIds(nav).slice(0, 2)).toEqual(["sales", "finance"]);
  });

  it("and a saved `sales` ranks Orders when the business goes back to classic", () => {
    const nav = buildOperatorNav(
      ctx({
        navLayout: { pinned: [], order: ["sales", "finance"], hidden: [], preset: "classic" },
      }),
    );
    expect(topIds(nav).slice(0, 2)).toEqual(["orders", "finance"]);
  });

  it("while add-ons load, the Dispatch skeleton holds Dispatch's place, not the end of the rail", () => {
    const nav = buildOperatorNav(
      withPreset({ addonsLoading: true, routesAccess: false, deliveryAccess: false }),
    );
    expect(topIds(nav)[2]).toBe("skeleton:dispatch");
  });

  it("no preset and preset classic are today's menu, entry for entry", () => {
    const classic = { pinned: [], order: [], hidden: [], preset: "classic" as const };
    for (const [, over] of VIEWERS) {
      expect(topIds(buildOperatorNav(ctx({ ...over, navLayout: classic })))).toEqual(
        topIds(buildOperatorNav(ctx(over))),
      );
    }
  });

  it("the palette index follows the grouping but ignores pins, order and hidden", () => {
    const index = buildOperatorNavIndex(
      withPreset({}, { pinned: ["/invoices"], order: ["finance"], hidden: ["/estimates"] }),
    );
    expect(topIds(index)[1]).toBe("sales");
    expect(leaves(index)).toContain("/estimates");
    expect(group(index, "pinned")).toBeUndefined();
  });

  it("drivers and customers never get a preset", () => {
    for (const role of ["DRIVER", "CUSTOMER"]) {
      expect(topIds(buildOperatorNav(withPreset({ role })))).toEqual(
        topIds(buildOperatorNav(ctx({ role }))),
      );
    }
  });
});
