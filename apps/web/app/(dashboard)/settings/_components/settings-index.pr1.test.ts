import * as fs from "fs";
import * as path from "path";
import {
  activeEntryIds,
  buildIndex,
  listGroup,
  rowHref,
  searchSettings,
  splitHighlight,
} from "./settings-index";
import { GROUP_META, entryCrumb } from "./settings-groups";

/** Settings PR1 (hub + search + rail): groups, new entries, gates, resolving hrefs, search, active row. */

const TAB_KEYS = [
  "profile",
  "notifications",
  "users",
  "email",
  "invoicing",
  "costing",
  "remittance",
  "integrations",
  "gohighlevel",
  "account",
  "regulated",
  "fulfilment",
  "sidebar",
];
const ROUTES = [
  "/settings",
  "/settings/billing",
  "/settings/import",
  "/settings/migration",
  "/settings/batch-import",
  "/settings/restrictions",
  "/settings/restrictions/rules",
  "/settings/product-categories",
  "/settings/activity",
  "/orders",
  "/orders/counter-sale",
];

/** Every gate open: the superset an admin of a fleet + counter + self-serve tenant can reach. */
const ALL = { isAdmin: true, fleet: true, selfServe: true, counter: true };
const full = buildIndex(ALL);
const ids = (o: Partial<Parameters<typeof buildIndex>[0]>) =>
  buildIndex({ ...ALL, ...o }).map((e) => e.id);

describe("PR1 groups (direction 2b)", () => {
  it("has the 8 groups, in order, with the approved titles (row 376, owner-approved mockup)", () => {
    expect(GROUP_META.map((g) => [g.key, g.title])).toEqual([
      ["business", "Business & team"],
      ["fulfilment", "Orders & delivery"],
      ["counter", "Counter"],
      ["selling", "Pricing & products"],
      ["payments", "Invoicing & payments"],
      ["notifications", "Notifications & email"],
      ["compliance", "Compliance & restrictions"],
      ["integrations", "Integrations & import"],
    ]);
  });

  const rows = (key: string, o = { fleet: true, counter: true }) =>
    listGroup(full, key, o).map((e) => e.id);

  it("places each row exactly where direction 2b says (nothing dropped)", () => {
    // W-1499 S2: Sidebar (the menu editor, admin only) is the last Business row.
    expect(rows("business")).toEqual([
      "business-profile",
      "plan-billing",
      "user-management",
      "sidebar",
      "activity",
    ]);
    expect(rows("payments")).toEqual([
      "invoicing",
      "how-to-pay",
      "card-payments",
      "statement-grouping",
      "due-digest-card",
    ]);
    // Units is flag-gated (flag.units_settings_v1): its place, third, is pinned in the Units block below.
    expect(rows("selling")).toEqual(["tier-names", "costing", "product-labels"]);
    expect(rows("notifications")).toEqual(["notifications", "email-smtp"]);
    // Row 376: every rule that limits a sale sits together; Portal limits & rules is one row, not two.
    expect(rows("compliance")).toEqual([
      "regulated-sections",
      "restrictions-selling",
      "restriction-rules",
    ]);
    expect(full.filter((e) => e.label === "Portal limits & rules")).toHaveLength(1);
    expect(rows("integrations")).toEqual([
      "claude-scanner",
      "gohighlevel",
      "import-data",
      "migration",
      "batch-invoice-import",
    ]);
  });

  it("Billing is one list row, in the Business group only (SA-1151 §2)", () => {
    expect(full.find((x) => x.id === "plan-billing")).toMatchObject({
      label: "Billing",
      href: "/settings/billing",
    });
    for (const g of GROUP_META) {
      if (g.key === "business") expect(rows(g.key)).toContain("plan-billing");
      else expect(rows(g.key)).not.toContain("plan-billing");
    }
  });

  it("Orders & delivery: Route defaults leads for fleet tenants; the Counter has its own group", () => {
    expect(rows("fulfilment", { fleet: true, counter: true })).toEqual([
      "route-defaults",
      "fulfillment",
      "out-of-stock-ordering",
      "packing-slips",
    ]);
    expect(rows("counter", { fleet: true, counter: true })).toEqual([
      "counter-sales",
      "counter-quick-keys",
      "day-close",
    ]);
    const noFleet = buildIndex({ ...ALL, fleet: false });
    expect(
      listGroup(noFleet, "fulfilment", { fleet: false, counter: true }).map((e) => e.id),
    ).toEqual(["fulfillment", "out-of-stock-ordering", "packing-slips"]);
    const plain = buildIndex({ ...ALL, fleet: false, counter: false });
    expect(listGroup(plain, "counter", { fleet: false, counter: false }).map((e) => e.id)).toEqual([
      "counter-sales",
    ]);
  });

  it("Counter sales is one search answer; the info row stays as the self-serve-off fallback", () => {
    expect(
      searchSettings("counter sales", full).filter((e) => e.label === "Counter sales"),
    ).toHaveLength(1);
    const off = buildIndex({ ...ALL, selfServe: false, counter: false });
    expect(searchSettings("counter sales", off)[0]).toMatchObject({
      id: "info-counter-sales",
      kind: "info",
    });
  });

  it("old labels still find their rows (search synonyms)", () => {
    const idx = full;
    const top = (q: string) => searchSettings(q, idx)[0]?.id;
    expect(top("how you sell")).toBeDefined();
    expect(searchSettings("selling & pricing", idx).map((e) => e.id)).toEqual(
      expect.arrayContaining(["costing", "tier-names"]),
    );
    expect(searchSettings("how you sell", idx).map((e) => e.id)).toEqual(
      expect.arrayContaining(["fulfillment", "counter-sales"]),
    );
  });

  it("OK-2: Selling restrictions is listed once (Compliance & restrictions)", () => {
    expect(
      full.filter((e) => e.href === "/settings/restrictions" && e.kind === "item"),
    ).toHaveLength(1);
  });
});

describe("PR1 gates", () => {
  it("self-serve off hides Fulfillment and Counter sales (rows and cards), nothing else", () => {
    const off = ids({ selfServe: false });
    for (const id of ["fulfillment", "counter-sales", "delivery-method"])
      expect(off).not.toContain(id);
    expect(ids({ selfServe: true })).toEqual(
      expect.arrayContaining(["fulfillment", "counter-sales"]),
    );
    expect(off).toContain("out-of-stock-ordering");
  });

  it("counter capability off hides Counter quick keys and Day close", () => {
    const off = ids({ counter: false });
    for (const id of ["counter-quick-keys", "day-close", "open-counter"])
      expect(off).not.toContain(id);
    expect(ids({ counter: true })).toEqual(
      expect.arrayContaining(["counter-quick-keys", "day-close"]),
    );
  });

  it("fleet off still hides Route defaults; operators never see regulated / product labels", () => {
    expect(ids({ fleet: false })).not.toContain("route-defaults");
    const op = ids({ isAdmin: false });
    for (const id of ["regulated-sections", "product-labels"]) expect(op).not.toContain(id);
    expect(op).toEqual(expect.arrayContaining(["restrictions-selling"]));
    // Owner 10-07 OK-6: operators receive the low-stock digest, so its row (the opt-out) is theirs too.
    expect(ids({ isAdmin: false, role: "OPERATOR" })).toContain("low-stock-digest");
  });

  it("OK-2: Selling restrictions is one link, under Compliance, for every viewer", () => {
    for (const isAdmin of [true, false]) {
      const hits = buildIndex({ isAdmin, fleet: true, counter: true }).filter(
        (e) => e.label === "Selling restrictions",
      );
      expect(hits.map((e) => [e.id, e.groupKey])).toEqual([["restrictions-selling", "compliance"]]);
    }
  });

  it("defaults are dark: no self-serve / counter flag means no Fulfillment or Counter rows", () => {
    const dark = buildIndex({ isAdmin: true, fleet: true }).map((e) => e.id);
    for (const id of ["fulfillment", "counter-sales", "counter-quick-keys", "day-close"])
      expect(dark).not.toContain(id);
  });
});

describe("PR1 every href resolves", () => {
  const settingsDir = path.resolve(__dirname, "..");
  const sources = [
    path.join(settingsDir, "page.tsx"),
    ...fs
      .readdirSync(__dirname)
      .filter((f) => f.endsWith(".tsx") && !f.includes(".test."))
      .map((f) => path.join(__dirname, f)),
  ]
    .map((f) => fs.readFileSync(f, "utf8"))
    .join("\n");

  it.each(full.filter((e) => e.href).map((e) => [e.id, e.href as string]))(
    "%s -> %s",
    (_id, href) => {
      const [pathAndQuery, hash] = href.split("#");
      const [p, query] = pathAndQuery.split("?");
      expect(ROUTES).toContain(p === "" ? "/settings" : p);
      const tab = query?.match(/(?:^|&)tab=([a-z]+)/)?.[1];
      if (tab) expect(TAB_KEYS).toContain(tab);
      // a static id, or a SettingsHub loose card ({ id, node }) which the hub renders at id={c.id}
      if (hash) expect(sources).toMatch(new RegExp(`\\bid="${hash}"|\\{ id: "${hash}", node:`));
    },
  );

  it("a card whose id the page never renders is a plain tab link (no dangling hash)", () => {
    expect(full.some((e) => e.href === "/settings?tab=profile#business-info")).toBe(false);
  });
});

describe("PR1 search", () => {
  const q = (s: string, o = ALL) => searchSettings(s, buildIndex(o)).map((e) => e.id);

  it.each([
    "counter",
    "carrier",
    "backorder",
    "low stock",
    "time zone",
    "timezone",
    "receipt footer",
    "stripe",
    "pay bill",
    "past due",
    "card declined",
    "read only",
    "locked",
    "walk-in",
    "till",
    "z report",
    "end of day",
    "pos mode",
    "fedex",
    "tracking",
    "pickup",
    "sold out",
    "oversell",
    "price level",
    "permissions",
    "sales tax",
    "invoice prefix",
  ])("'%s' finds at least one setting", (word) => {
    expect(q(word).length).toBeGreaterThan(0);
  });

  it("a group title alone matches nothing", () => {
    for (const t of ["integrations import", "business team"]) expect(q(t)).toEqual([]);
  });

  it("each intent opens the most specific target first", () => {
    const first = (s: string) => full.find((e) => e.id === q(s)[0]);
    expect(first("counter")).toMatchObject({
      id: "counter-sales",
      href: "/settings?tab=fulfilment#counter-sales",
    });
    expect(first("time zone")?.href).toBe("/settings?tab=profile#settings-timezone");
    expect(first("carrier")?.href).toBe("/settings?tab=fulfilment#delivery-method");
    expect(rowHref(first("backorder")!)).toBe("/settings#out-of-stock-ordering");
    expect(first("low stock")?.href).toBe("/settings?tab=notifications#low-stock-digest");
    expect(first("stripe")?.href).toBe("/settings#card-payments");
    expect(first("pay bill")?.href).toBe("/settings/billing");
  });

  it("with self-serve off, 'carrier' and 'counter' still answer (info rows), no dead link", () => {
    const o = { ...ALL, selfServe: false, counter: false };
    expect(searchSettings("carrier", buildIndex(o))[0].kind).toBe("info");
    expect(searchSettings("counter", buildIndex(o)).some((e) => e.kind === "info")).toBe(true);
  });

  it("collapses identical href+label (one answer per destination), and an info row a linked row already answers", () => {
    const hits = searchSettings("counter", full);
    const keys = hits.map((e) => `${e.href}|${e.label}|${e.groupKey}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(hits.filter((e) => e.label === "Counter sales")).toHaveLength(1);
    // OK-2 (apple-ux U1, Lead ruling): a row in two groups is ONE search answer (browsing keeps both rows).
    expect(
      searchSettings("restrictions", full).filter((e) => e.href === "/settings/restrictions"),
    ).toHaveLength(1);
  });

  it("linked results rank before info answers", () => {
    const kinds = searchSettings("ship", full).map((e) => (e.kind === "info" ? 1 : 0));
    expect(kinds).toEqual([...kinds].sort());
  });

  it("splitHighlight marks the matched words (hyphen and case folded)", () => {
    expect(splitHighlight("Counter sales", "counter")).toEqual([
      { text: "Counter", hit: true },
      { text: " sales", hit: false },
    ]);
    expect(
      splitHighlight("Low-stock digest", "low stock")
        .filter((p) => p.hit)
        .map((p) => p.text),
    ).toEqual(["Low", "stock"]);
    expect(splitHighlight("Costing", "")).toEqual([{ text: "Costing", hit: false }]);
  });
});

describe("apple-ux U1: one search result per destination", () => {
  it("'state' lists Selling restrictions once (it lives in two groups) and Portal limits & rules once", () => {
    const labels = searchSettings("state", full).map((e) => e.label);
    expect(labels.filter((l) => l === "Selling restrictions")).toHaveLength(1);
    expect(labels.filter((l) => l === "Portal limits & rules")).toHaveLength(1);
  });
});

describe("PR1 row hrefs and the active row", () => {
  it("an in-page anchor is made absolute so a click from any settings page lands on the hub card", () => {
    expect(rowHref({ href: "#route-defaults" } as never)).toBe("/settings#route-defaults");
    expect(rowHref({ href: "/settings?tab=users" } as never)).toBe("/settings?tab=users");
    expect(rowHref({ href: "/settings/billing" } as never)).toBe("/settings/billing");
  });

  const act = (pathname: string, tab: string | null, hash = "") =>
    activeEntryIds(full, { pathname, tab, hash });

  it("?tab= marks that tab's row", () => {
    expect(act("/settings", "invoicing")).toEqual(["invoicing"]);
    expect(act("/settings", "profile")).toEqual(["business-profile"]);
  });

  it("Fulfillment vs Counter sales are told apart by the hash; Fulfillment is the default", () => {
    expect(act("/settings", "fulfilment")).toEqual(["fulfillment"]);
    expect(act("/settings", "fulfilment", "#counter-sales")).toEqual(["counter-sales"]);
  });

  it("sub-routes mark their row; the rules page does not light the restrictions rows", () => {
    expect(act("/settings/billing", null)).toEqual(["plan-billing"]);
    expect(act("/settings/import", null)).toEqual(["import-data"]);
    expect(act("/settings/restrictions/rules", null)).toEqual(["restriction-rules"]);
    // listed in two groups, but only ONE row is aria-current
    expect(act("/settings/restrictions", null)).toEqual(["restrictions-selling"]);
  });

  it("on the bare hub a card hash marks its row; no hash marks nothing", () => {
    expect(act("/settings", null, "#route-defaults")).toEqual(["route-defaults"]);
    expect(act("/settings", null, "#card-payments")).toEqual(["card-payments"]);
    expect(act("/settings", null)).toEqual([]);
  });
});

describe("U-1 Units entry (specs/u1-hub-index-entry-note.md; SA: gated on flag.units_settings_v1)", () => {
  const on = { isAdmin: false, fleet: true, selfServe: true, counter: true, unitsSettings: true };
  const off = { ...on, unitsSettings: false };

  it("flag off (or unknown): no Units row and no search hit, for anyone", () => {
    for (const o of [off, { ...off, isAdmin: true }, { isAdmin: true, fleet: true }]) {
      const idx = buildIndex(o);
      expect(idx.some((e) => e.href === "/settings/units")).toBe(false);
      expect(searchSettings("unit", idx).some((e) => e.href === "/settings/units")).toBe(false);
    }
  });

  it("flag on: Units is listed once, third in Pricing & products, and operators see it", () => {
    const idx = buildIndex(on);
    expect(idx.filter((e) => e.href === "/settings/units")).toHaveLength(1);
    const selling = listGroup(idx, "selling", { fleet: true, counter: true }).map((e) => e.id);
    expect(selling.indexOf("units")).toBe(2);
  });

  it.each(["unit", "case", "bottle", "pieces per box", "pack"])(
    "flag on: '%s' finds Units",
    (q) => {
      expect(searchSettings(q, buildIndex(on)).some((e) => e.id === "units")).toBe(true);
    },
  );
});

describe("row 376 apple-ux fixes: the mockup's labels, placement and copy", () => {
  const label = (id: string) => full.find((e) => e.id === id)?.label;

  it("the rows carry the mockup's labels; the old labels still find them", () => {
    expect(label("counter-quick-keys")).toBe("Quick keys");
    expect(label("email-smtp")).toBe("Email sending (SMTP)");
    expect(searchSettings("counter quick keys", full)[0]?.id).toBe("counter-quick-keys");
    expect(searchSettings("email (smtp)", full)[0]?.id).toBe("email-smtp");
  });

  it("Store pickup is an Orders & delivery answer, not a Counter one", () => {
    const e = full.find((x) => x.id === "info-pos-mode");
    expect(e?.groupKey).toBe("fulfilment");
    expect(entryCrumb(e!)).toBe("Orders & delivery › Store pickup");
  });

  it("the Counter sales answer follows the counter state; the support line shows only when it is off", () => {
    const answer = (counter: boolean) =>
      buildIndex({ ...ALL, counter }).find((e) => e.id === "info-counter-sales")?.answer;
    expect(answer(true)).toMatch(/Counter sales are on/);
    expect(answer(true)).not.toMatch(/support/i);
    expect(answer(false)).toMatch(/Ask RouteFlow support/);
  });

  it("a crumb never repeats its group: Open the Counter reads just Counter", () => {
    expect(entryCrumb(full.find((e) => e.id === "open-counter")!)).toBe("Counter");
    expect(entryCrumb(full.find((e) => e.id === "counter-quick-keys")!)).toBe(
      "Counter › Quick keys",
    );
  });

  it("no entry's crumb still says the old SMTP label", () => {
    expect(full.filter((e) => e.page === "Email (SMTP)")).toEqual([]);
    expect(full.filter((e) => e.page === "Email sending (SMTP)").length).toBeGreaterThanOrEqual(3);
  });

  it("an answer-only row can point somewhere: Store pickup goes to Orders", () => {
    expect(full.find((e) => e.id === "info-pos-mode")?.go).toEqual({
      label: "Go to Orders",
      href: "/orders",
    });
  });

  it("'&' and 'and' are one word: 'selling and pricing' finds what 'selling & pricing' does", () => {
    const ids = (q: string) => searchSettings(q, full).map((e) => e.id);
    expect(ids("selling and pricing")).toEqual(ids("selling & pricing"));
    expect(ids("selling and pricing").length).toBeGreaterThan(0);
    expect(ids("portal limits and rules")).toEqual(ids("portal limits & rules"));
    expect(ids("portal limits and rules")).toContain("restriction-rules");
    expect(ids("invoicing and payments")).toEqual(ids("invoicing & payments"));
  });

  it("a query that is only 'and' / '&' finds nothing", () => {
    expect(searchSettings("and", full)).toEqual([]);
    expect(searchSettings("&", full)).toEqual([]);
  });
});

/** W-2349 fix round: the Notifications toggle has its own anchor, and "past due" still finds Billing status first. */
describe("W-2349 due digest search", () => {
  it("a search for notifications never lists the hub cadence card (#due-digest)", () => {
    const hits = searchSettings("notifications", full);
    expect(hits.some((e) => e.href?.endsWith("#due-digest"))).toBe(false);
    expect(full.find((e) => e.id === "due-digest")?.href).toBe(
      "/settings?tab=notifications#due-digest-pref",
    );
  });

  it("a search for past due ranks Billing status first", () => {
    expect(searchSettings("past due", full)[0]?.id).toBe("billing-status");
  });
});
