import type { NavPreset } from "@routeflow/types";
import { fullNavContext, navFor, searchNavFor } from "@/test-utils/nav";
import type { NavEntry, NavGroup } from "./nav-config";
import { navLeaves, quickActions } from "./nav-index";

// W-2923: the menu of a business on "Invoices only". Every other business keeps its menu (the sibling suites).
const PRESETS: (NavPreset | undefined)[] = [
  undefined,
  "classic",
  "sales-purchasing-finance",
  "invoice-led",
];
const layout = (preset?: NavPreset) => ({ pinned: [], order: [], hidden: [], preset });
const salesOf = (nav: NavEntry[]) =>
  nav.find((e): e is NavGroup => e.kind === "group" && ["orders", "sales"].includes(e.id))!;
const DISPATCH = ["/dispatch", "/routes", "/deliveries", "/drivers", "/routes/my-runs"];

describe.each(PRESETS)("Invoices only, menu preset %s", (preset) => {
  const on = {
    navLayout: layout(preset),
    invoicesOnly: true,
    openOrders: 12,
    counterEnabled: true,
    hasSalesAgents: true,
    canActAsDriver: true,
  };

  it("has no Dispatch, and Past orders is last in Sales with its count", () => {
    const nav = navFor(on);
    expect(nav.some((e) => e.kind === "group" && e.id === "dispatch")).toBe(false);
    const sales = salesOf(nav);
    expect(sales.label).toBe("Sales");
    expect(sales.children.at(-1)).toMatchObject({
      href: "/orders",
      label: "Past orders",
      openCount: 12,
    });
  });

  it("loses only the Dispatch pages: Estimates, Returns, Counter and Shipments stay", () => {
    const hrefs = (o: object) => navLeaves(navFor({ ...on, ...o })).map((l) => l.href);
    expect(hrefs({}).sort()).toEqual(
      hrefs({ invoicesOnly: false })
        .filter((h) => !DISPATCH.includes(h))
        .sort(),
    );
  });

  it("holds no Dispatch place while add-ons load", () => {
    const nav = navFor({ ...on, addonsLoading: true });
    expect(nav.some((e) => e.kind === "skeleton" && e.holds === "dispatch")).toBe(false);
  });

  it("off or not known yet is the full menu, whatever the count says", () => {
    const base = { ...on, invoicesOnly: undefined, openOrders: undefined };
    expect(navFor({ ...base, invoicesOnly: false })).toEqual(navFor(base));
    expect(navLeaves(navFor(base)).map((l) => l.label)).toEqual(
      expect.arrayContaining(["All Orders", "Dispatch", "Routes"]),
    );
  });
});

describe("Invoices only, other viewers and actions", () => {
  it.each(["CUSTOMER", "DRIVER"])("a %s keeps their menu", (role) => {
    expect(navFor({ role, invoicesOnly: true, openOrders: 3 })).toEqual(navFor({ role }));
  });

  it("a ready-made invoicing access keeps its three pages, without Past orders", () => {
    expect(navFor({ limited: true, invoicesOnly: true })).toEqual(navFor({ limited: true }));
  });

  it("a saved layout is applied as stored: a pin on a Dispatch page shows nothing", () => {
    const navLayout = { pinned: ["/routes", "/orders"], order: ["finance"], hidden: [] };
    const nav = navFor({ navLayout, invoicesOnly: true });
    expect((nav[0] as NavGroup).children.map((c) => c.label)).toEqual(["Past orders"]);
    expect(nav[1]).toMatchObject({ id: "finance" });
  });

  it("offers New Invoice but no New Order, New Route or Plan delivery", () => {
    const nav = searchNavFor({ invoicesOnly: true });
    const ids = quickActions(nav, { staff: true, readOnly: false, invoicesOnly: true }).map(
      (a) => a.id,
    );
    expect(ids).toEqual(["act-new-invoice", "act-new-customer", "act-new-product"]);
  });
});

describe("Invoices only, search still finds the two lists that lead to a run's cash", () => {
  const hrefs = (o: object) => navLeaves(searchNavFor(o)).map((l) => l.href);

  it.each([
    ["both", {}, ["/routes", "/deliveries"]],
    ["delivery only", { routesAccess: false }, ["/deliveries"]],
    ["routes only", { deliveryAccess: false }, ["/routes"]],
    ["neither", { routesAccess: false, deliveryAccess: false }, []],
  ])("a business with %s: adds those lists alone to what the menu has", (_name, has, added) => {
    const on = { ...has, invoicesOnly: true };
    expect(hrefs(on)).toEqual([...navLeaves(navFor(on)).map((l) => l.href), ...added]);
  });

  it.each([
    ["a ready-made invoicing access", { limited: true }],
    ["a driver", { role: "DRIVER" }],
    ["a customer", { role: "CUSTOMER" }],
  ])("%s finds what they found before", (_who, who) => {
    expect(hrefs({ ...who, invoicesOnly: true })).toEqual(hrefs(who));
  });

  it("any other business searches its own menu (guard)", () => {
    expect(searchNavFor({})).toEqual(navFor({}));
  });
});
