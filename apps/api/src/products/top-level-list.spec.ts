import { ProductsService } from "./products.service";
import { ProductsController } from "./products.controller";
import { LOW_STOCK_DEFAULT } from "./low-stock-ids";

/**
 * W-4027: GET /products?topLevel=true, one row per main product. The service runs over a small in-memory catalog whose
 * `matches()` reads the where the way Prisma does, so each row of the table is the list a person would get.
 */
const T = "tenant-a";
type P = Record<string, any>;
const p = (id: string, name: string, more: P = {}): P => ({
  id,
  name,
  tenantId: T,
  sku: `SKU-${id}`,
  barcode: null,
  unitSku: null,
  category: null,
  trackedCategoryId: null,
  parentProductId: null,
  variantName: null,
  isActive: true,
  isTobacco: false,
  portalVisible: true,
  currentStock: 50,
  costingMethod: "AVCO",
  averageCost: "2",
  standardCost: "3",
  imageKeys: [],
  ...more,
});
const v = (id: string, parentProductId: string, name: string, more: P = {}) =>
  p(id, name, { parentProductId, variantName: name, ...more });

const CATALOG: P[] = [
  p("single", "Acme Cola", { category: "Drinks" }),
  // a family: only a heading, no stock of its own
  p("fam", "Acme Wraps", { kind: "FAMILY", category: "Tobacco", currentStock: 0 }),
  v("fam-1", "fam", "Acme Wraps - Mint", {
    sku: "W-MINT",
    barcode: "0001112223334",
    imageKeys: ["tenants/other/products/someone-else/1.jpg"], // not its own picture
  }),
  v("fam-2", "fam", "Acme Wraps - Grape", { currentStock: 2 }),
  v("fam-off", "fam", "Acme Wraps - Plum", { isActive: false }),
  // a sold product with variants
  p("sold", "Acme Pods", { category: "Vape" }),
  v("sold-1", "sold", "Acme Pods - Peach", { category: "Vape" }),
  p("hidden", "Acme Bars", { kind: "FAMILY", portalVisible: false }),
  v("hidden-1", "hidden", "Acme Bars - Lime", { trackedCategoryId: "sec" }),
  p("off", "Acme Gum", { isActive: false }),
  v("off-1", "off", "Acme Gum - Berry"),
  p("off-alone", "Acme Tape", { isActive: false }),
  // can't stand in another row: its main product is gone, is another business's, or is itself a variant
  p("orphan", "Acme Lone - Kiwi", { variantName: "Kiwi" }),
  v("foreign", "other-main", "Acme Stray"),
  v("deep", "fam-1", "Acme Wraps - Mint - XL"),
];
const ELSEWHERE = [
  p("other-main", "Zeta Main", { tenantId: "tenant-b" }),
  v("other-1", "single", "Zeta Cola", { tenantId: "tenant-b" }),
];
const ALL = [...CATALOG, ...ELSEWHERE];

function matches(row: P, where: P): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === "AND") return [want].flat().every((w: P) => matches(row, w));
    if (key === "OR") return want.some((w: P) => matches(row, w));
    if (key === "NOT") return !matches(row, want);
    if (key === "barcodes") return false; // no extra barcodes in this catalog
    if (key === "parent") {
      const parent = ALL.find((x) => x.id === row.parentProductId);
      return !!parent && matches(parent, want);
    }
    if (key === "variants")
      return ALL.some((x) => x.parentProductId === row.id && matches(x, want.some));
    const is = row[key];
    if (want === null || typeof want !== "object") return is === want;
    return Object.entries(want).every(([op, x]: [string, any]) => {
      if (op === "mode") return true;
      if (op === "contains") return !!is && is.toLowerCase().includes(x.toLowerCase());
      if (op === "equals") return !!is && is.toLowerCase() === x.toLowerCase();
      if (op === "in") return x.includes(is);
      if (op === "notIn") return !x.includes(is);
      if (op === "lte") return is <= x;
      if (op === "not") return is !== x;
      throw new Error(`where operator ${op}`);
    });
  });
}

const order = (a: P, b: P) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
function service() {
  const product = {
    findMany: jest.fn(async ({ where, skip = 0, take, include, select }: P) => {
      const rows = ALL.filter((r) => matches(r, where)).sort(order);
      return rows.slice(skip, take === undefined ? undefined : skip + take).map((r) =>
        select
          ? { id: r.id }
          : {
              ...r,
              parent: ALL.find((x) => x.id === r.parentProductId) ?? null,
              barcodes: [],
              ...(include.variants && {
                variants: ALL.filter(
                  (x) => x.parentProductId === r.id && matches(x, include.variants.where),
                ).sort(order),
              }),
            },
      );
    }),
    count: jest.fn(async ({ where }: P) => ALL.filter((r) => matches(r, where)).length),
  };
  const low = ALL.filter(
    (r) => r.tenantId === T && r.isActive && r.currentStock <= LOW_STOCK_DEFAULT,
  );
  const svc = Object.create(ProductsService.prototype) as ProductsService;
  Object.assign(svc, {
    prisma: {
      getTenantId: () => T,
      // the tenant extension: every read is of this business
      forTenant: () => ({
        product: {
          findMany: (a: P) =>
            product.findMany({ ...a, where: { AND: [{ tenantId: T }, a.where] } }),
          count: (a: P) => product.count({ where: { AND: [{ tenantId: T }, a.where] } }),
        },
      }),
      tenantTransaction: (fn: any) => fn({ $queryRaw: async () => low }),
    },
    storage: { presignedUrl: jest.fn(async (k: string) => `signed:${k}`) },
  });
  return { svc, product };
}
const list = async (query: P) => service().svc.findAll(query as never) as Promise<P>;
/** "fam[fam-1*,fam-2]": a row with its variants, `*` = the filters matched it. */
const draw = (r: P) => {
  const star = (x: P) => x.id + (x.matches ? "*" : "");
  return star(r) + (r.variants.length ? `[${r.variants.map(star).join()}]` : "");
};

const ACTIVE = { isActive: true };
const TABLE: [string, P, string][] = [
  [
    "the Active list",
    ACTIVE,
    "hidden*[hidden-1*] single* off[off-1*] orphan* sold*[sold-1*] foreign* fam*[fam-2*,fam-1*] deep*",
  ],
  ["switched off", { isActive: false }, "off*[off-1] off-alone* fam[fam-off*,fam-2,fam-1]"],
  [
    "in stock",
    { stockStatus: "IN_STOCK" },
    "hidden*[hidden-1*] single* off[off-1*] orphan* sold*[sold-1*] foreign* fam[fam-1*,fam-2] deep*",
  ],
  ["low", { stockStatus: "LOW" }, "fam*[fam-2*,fam-1]"],
  ["out", { ...ACTIVE, stockStatus: "OUT_OF_STOCK" }, "fam*[fam-2,fam-1]"],
  ["a flavor's word", { ...ACTIVE, search: "mint" }, "fam[fam-1*,fam-2] deep*"],
  ["a variant's SKU", { ...ACTIVE, search: "w-mint" }, "fam[fam-1*,fam-2]"],
  ["a variant's barcode", { ...ACTIVE, search: "0001112223334" }, "fam[fam-1*,fam-2]"],
  ["the main product's name", { ...ACTIVE, search: "acme wraps" }, "fam*[fam-2*,fam-1*] deep*"],
  ["the main product's SKU", { ...ACTIVE, search: "sku-sold" }, "sold*[sold-1*]"],
  ["a switched-off main product by its variant", { ...ACTIVE, search: "berry" }, "off[off-1*]"],
  ["an orphan", { ...ACTIVE, search: "kiwi" }, "orphan*"],
  ["no match", { ...ACTIVE, search: "zeta" }, ""],
  ["a scanned code", { ...ACTIVE, scanCode: "0001112223334" }, "fam[fam-1*,fam-2]"],
  ["category of a family", { ...ACTIVE, category: "tobacco" }, "fam*[fam-2,fam-1]"],
  ["category of both", { ...ACTIVE, category: "Vape" }, "sold*[sold-1*]"],
  ["hidden from customers", { ...ACTIVE, portalVisible: false }, "hidden*[hidden-1*]"],
  ["a regulated type", { ...ACTIVE, section: "any" }, "hidden[hidden-1*]"],
];

describe("GET /products?topLevel=true (W-4027)", () => {
  it.each(TABLE)("%s", async (_name, query, rows) => {
    const res = await list({ ...query, topLevel: true, limit: 50 });
    expect(res.data.map(draw).join(" ")).toBe(rows);
    expect(res.meta.total).toBe(res.data.length);
  });

  it.each(TABLE)("%s: nothing of the flat list is out of reach", async (_name, query) => {
    const flat = await list({ ...query, limit: 50 });
    const top = await list({ ...query, topLevel: true, limit: 50 });
    const held = top.data.flatMap((r: P) => [r, ...r.variants]);
    const marked = held.filter((r: P) => r.matches).map((r: P) => r.id);
    expect(marked.sort()).toEqual(flat.data.map((r: P) => r.id).sort());
    expect(new Set(held.map((r: P) => r.id)).size).toBe(held.length);
    expect(top.meta.products).toBe(flat.meta.total);
  });

  it.each([1, 2, 3])("pages of %i: each main product once, totals right", async (limit) => {
    const all = await list({ ...ACTIVE, topLevel: true, limit: 50 });
    const seen: string[] = [];
    for (let page = 1; page <= Math.ceil(8 / limit); page++) {
      const res = await list({ ...ACTIVE, topLevel: true, page, limit });
      expect(res.meta).toMatchObject({ total: 8, totalPages: Math.ceil(8 / limit), products: 12 });
      seen.push(...res.data.map((r: P) => r.id));
    }
    expect(seen).toEqual(all.data.map((r: P) => r.id));
  });

  it("without topLevel the answer is what it was: no marks, no second count", async () => {
    const res = await list({ ...ACTIVE, includeVariants: true, limit: 50 });
    expect(res.data).toHaveLength(12);
    expect(res.data.some((r: P) => "matches" in r)).toBe(false);
    expect(res.meta).toEqual({ total: 12, page: 1, limit: 50, totalPages: 1 });
  });

  it("the ids behind Select all matching stay every matching product", async () => {
    const res = await service().svc.findIds({ ...ACTIVE, search: "mint", topLevel: true } as never);
    expect(res.ids).toEqual(["fam-1", "deep"]);
  });

  describe.each([
    ["without the cost right", false],
    ["with the cost right", true],
  ])("staff %s", (_who, costVisible) => {
    const read = async (query: P): Promise<P[]> => {
      const { svc } = service();
      Object.assign(svc, { costVisibleFor: async () => costVisible });
      const controller = new (ProductsController as any)(svc) as ProductsController;
      const page: P = await controller.findAll({ limit: 50, ...query } as never, {} as never);
      return page.data;
    };
    // what a variant inside its main product doesn't carry; the list reads none of it there
    const LEFT_OUT = ["barcodes", ...(costVisible ? [] : ["hasStandardCost"]), "parent"];

    it.each([
      ["active", { isActive: true }, 5],
      ["switched off", { isActive: false }, 1],
      ["any", {}, 6],
    ])("%s: a variant says what its flat row says, field by field", async (_list, query, count) => {
      const flat = new Map((await read(query)).map((r) => [r.id, r]));
      const inside = (await read({ ...query, topLevel: true }))
        .flatMap((r) => r.variants)
        .filter((x: P) => x.matches);
      expect(inside).toHaveLength(count);
      for (const { matches: _matches, ...variant } of inside) {
        const row = flat.get(variant.id)!;
        expect(
          Object.keys(row)
            .filter((k) => !(k in variant))
            .sort(),
        ).toEqual(LEFT_OUT);
        for (const key of Object.keys(variant))
          expect([key, variant[key]]).toEqual([key, row[key]]);
        expect([variant.averageCost, variant.standardCost]).toEqual(
          costVisible ? ["2", "3"] : [null, null],
        );
      }
    });

    it("the main product's own row says what its flat row says", async () => {
      const flat = (await read(ACTIVE)).find((r) => r.id === "sold")!;
      const { matches, variants, ...main } = (await read({ ...ACTIVE, topLevel: true })).find(
        (r) => r.id === "sold",
      )!;
      expect([matches, variants.length]).toEqual([true, 1]);
      expect(main).toEqual(flat);
    });
  });
});
