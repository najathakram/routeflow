import { UserRole } from "@prisma/client";
import * as shared from "@routeflow/types";
import { ResolutionController } from "../import/resolution.controller";
import { InventoryController } from "../inventory/inventory.controller";
import { CounterSaleController } from "../orders/counter-sale/counter-sale.controller";
import { noteNamesCost, redactMovementsPage, redactProductCost } from "./cost-fields";
import { principal, prismaDenying, readBody } from "./testing/cost-read-harness";

/**
 * W-3821: stock counts, variant splits, reorder settings, the setup queue and the quick keys follow the cost rule. Each
 * handler runs through the real interceptor; a caller without the right gets null amounts and everything else unchanged.
 */
const costs = { averageCost: "4.1000", standardCost: "3.9000" };
const noCosts = { averageCost: null, standardCost: null };
// The withheld row itself also says whether a standard cost is stored; parents and variants do not.
const hiddenRow = { ...noCosts, hasStandardCost: true };
const product = (c: object) => ({
  id: "p1",
  name: "Acme Cola",
  price: "9.99",
  currentStock: 7,
  ...c,
});
const family = (c: object, own = c) => ({
  ...product(own),
  parent: product(c),
  variants: [product(c)],
});
const line = (o: { cost: string | null; avg: string | null }, extra: object = {}) => ({
  id: "l1",
  countedQty: "7",
  expectedQty: "10",
  updatedAt: "2026-12-30T10:00:00Z",
  unitCostOverride: o.cost,
  product: { id: "p1", name: "Acme Cola", averageCost: o.avg },
  ...extra,
});
const page = (net: number | null, extra: object = {}) => ({
  data: [{ id: "s1", name: "Shelf", _count: { lines: 1 }, netVarianceMoney: net }],
  meta: { total: 1 },
  ...extra,
});
const split = (unitCost: number | null) => ({
  reference: "VARIANT_ASSIGN-1",
  assignments: [{ productId: "v1", qty: 5, unitCost, created: false }],
});

const table: [string, never, string, object, object][] = [
  [
    "count list",
    InventoryController as never,
    "listStockCountSessions",
    page(-12.3),
    page(null, { costVisible: false }),
  ],
  [
    "count, one line with a typed cost and one without",
    InventoryController as never,
    "getStockCountSession",
    { id: "s1", lines: [line({ cost: "5.0000", avg: "4.1" }), line({ cost: null, avg: null })] },
    {
      id: "s1",
      lines: [
        line({ cost: null, avg: null }, { unitCostSet: true }),
        line({ cost: null, avg: null }, { unitCostSet: false }),
      ],
      costVisible: false,
    },
  ],
  [
    "saved count line",
    InventoryController as never,
    "upsertStockCountLine",
    line({ cost: "5.0000", avg: "4.1" }),
    line({ cost: null, avg: null }, { unitCostSet: true }),
  ],
  ["variant split", InventoryController as never, "assignToVariants", split(4.1), split(null)],
  [
    "reorder settings",
    InventoryController as never,
    "setReorderPoint",
    product(costs),
    product(hiddenRow),
  ],
  ...["createVariant", "createBrandNew", "complete"].map(
    (m) =>
      [
        `setup ${m}`,
        ResolutionController,
        m,
        family(costs),
        family(noCosts, hiddenRow),
      ] as unknown as [string, never, string, object, object],
  ),
  [
    "setup queue",
    ResolutionController as never,
    "listIncomplete",
    [product({ standardCost: "3.9" })],
    [product({ standardCost: null, hasStandardCost: true })],
  ],
  [
    "quick keys",
    CounterSaleController as never,
    "quickKeysGrid",
    {
      register: "main",
      keys: [{ productId: "p1", pinned: true, product: family(costs) }],
      cap: 12,
    },
    {
      register: "main",
      keys: [{ productId: "p1", pinned: true, product: family(noCosts, hiddenRow) }],
      cap: 12,
    },
  ],
];

describe.each(table)("%s", (_name, controller, method, body, hidden) => {
  const read = (role: UserRole, prisma: unknown) =>
    readBody(controller, method, principal(role), prisma, body).run();

  it("staff without Pricing: amounts null, the rest unchanged", async () => {
    await expect(read(UserRole.OPERATOR, prismaDenying(["PRICING"]))).resolves.toEqual(hidden);
  });
  it("rights that cannot be read count as without", async () => {
    const prisma = { user: { findFirst: jest.fn().mockRejectedValue(new Error("down")) } };
    await expect(read(UserRole.OPERATOR, prisma)).resolves.toEqual(hidden);
  });
  it("an admin and staff with Pricing: the body as it was", async () => {
    await expect(read(UserRole.TENANT_ADMIN, prismaDenying([]))).resolves.toEqual(body);
    await expect(read(UserRole.OPERATOR, prismaDenying([]))).resolves.toEqual(body);
  });
});

it.each([
  ["stored", "3.9000", true],
  ["zero", "0.0000", false],
  ["none", null, false],
])("a withheld row, standard cost %s (%s): hasStandardCost %s", (_w, standardCost, has) => {
  expect(redactProductCost({ id: "p1", standardCost }, false)).toEqual({
    id: "p1",
    standardCost: null,
    hasStandardCost: has,
  });
});

it("says nothing about a standard cost that was never read, or to a person who sees costs", () => {
  expect(redactProductCost({ id: "p1" }, false)).toEqual({ id: "p1" });
  expect(redactProductCost({ standardCost: "3.9" }, true)).toEqual({ standardCost: "3.9" });
});

// W-3902: Set cost tells a person who may not see the figure whether one is saved; 0 is a saved cost.
describe.each([
  ["AVCO", null, "3.9000", false],
  ["AVCO", "0.0000", null, true],
  ["FIFO", "6.0000", null, true],
  ["STANDARD", null, null, false],
  ["STANDARD", null, "0.0000", true],
  ["STANDARD", "6.0000", null, true], // valued at the average until a standard cost is typed
])(
  "hasCost, %s with average %s and standard %s: %s",
  (costingMethod, averageCost, standardCost, has) => {
    const stored = { id: "p1", costingMethod, averageCost, standardCost };
    it("is on the withheld row and its variants, without a figure", () => {
      const body = redactProductCost({ ...stored, variants: [{ ...stored, id: "v1" }] }, false);
      expect(body).toEqual({
        ...stored,
        ...hiddenRow,
        hasStandardCost: Number(standardCost) > 0,
        hasCost: has,
        variants: [{ ...stored, ...noCosts, id: "v1", hasCost: has }],
      });
      expect(JSON.stringify(body)).not.toMatch(/6\.0|3\.9|0\.0/);
    });
    it("is not said to a person who sees the cost itself", () => {
      expect(redactProductCost(stored, true)).toEqual(stored);
    });
  },
);
it.each(["costingMethod", "averageCost", "standardCost"])(
  "hasCost is left out where %s was not read",
  (missing) => {
    const row: Record<string, unknown> = { costingMethod: "AVCO", ...costs };
    delete row[missing];
    expect(redactProductCost(row, false)).not.toHaveProperty("hasCost");
  },
);

const COUNT_NOTE = "Stock count STOCK_COUNT-3f2b8c1e-5d47-4a90-9c6e-7b1d2e8f4a05";
describe.each([
  ["COST_BASIS", "5.23 → 4.1", true],
  ["COST_BASIS", "5.23 -> 4.1", true],
  ["COST_BASIS", "as-of-now snapshot none → 4.1", true],
  ["COST_BASIS", "Stock count 5.20", true],
  ["COST_BASIS", COUNT_NOTE, false],
  ["COST_BASIS", "supplier told us", false],
  ["COST_BASIS", "", false],
  ["COST_BASIS", null, false],
  ["PURCHASE", "3 on the dock", false],
])("a %s note %p", (type, notes, names) => {
  const list = (visible: boolean) =>
    redactMovementsPage({ data: [{ id: "m1", type, quantity: "0", notes }] }, visible).data[0];

  it(names ? "reads Cost hidden without the right" : "stays word for word", () => {
    expect(list(false)).toEqual({
      id: "m1",
      type,
      quantity: "0",
      notes: names ? "Cost hidden" : notes,
    });
    expect(list(true).notes).toBe(notes);
  });
  it("the API's copy of the test and the shared one agree", () => {
    expect(noteNamesCost(type, notes)).toBe(names);
    expect(shared.noteNamesCost(type, notes)).toBe(names);
  });
});
