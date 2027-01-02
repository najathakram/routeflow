import { Test } from "@nestjs/testing";
import { noRestrictionsProvider } from "../selling-restrictions/testing/no-restrictions-provider";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { BuyerCatalogService } from "./buyer-catalog.service";
import { RegulatedVisibilityService } from "./regulated-visibility.service";
import { ReplenishmentService } from "./replenishment.service";
import { PrismaService } from "../prisma/prisma.service";
import { ProductsService } from "../products/products.service";
import { StorageService } from "../storage/storage.service";
import { OrdersService } from "../orders/orders.service";
import { BuyerBackorderViewResolver } from "../orders/buyer-backorder-view";
import { PromotionsService } from "../promotions/promotions.service";
import { createMockPrisma } from "../testing/prisma-mock";

/**
 * W-4027: `group=family` gives the shop one row per main product. The products list here is a small in-memory one that
 * really applies the where-clause the catalog builds, so a hidden or limited variant is dropped by the catalog's own
 * filter and not by the fixture.
 */
type Row = Record<string, any>;
const T = "test-tenant";

/** Applies the part of Prisma's where language the catalog uses. */
function matches(row: Row | null | undefined, where: Row): boolean {
  if (!row) return false;
  return Object.entries(where).every(([key, want]) => {
    if (key === "AND") return (want as Row[]).every((w) => matches(row, w));
    if (key === "OR") return (want as Row[]).some((w) => matches(row, w));
    const have = row[key] ?? null;
    if (want === null || typeof want !== "object") return have === want;
    if (key === "parent") return matches(have, want);
    const fold = (v: unknown) => (want.mode === "insensitive" ? String(v).toLowerCase() : v);
    return Object.entries(want).every(([op, v]: [string, any]) => {
      if (op === "mode") return true;
      if (op === "not") return have !== v;
      if (op === "in") return v.includes(have);
      if (op === "notIn") return have !== null && !v.includes(have);
      if (op === "equals") return have !== null && fold(have) === fold(v);
      if (op === "contains") return have !== null && String(fold(have)).includes(String(fold(v)));
      throw new Error(`where operator not covered: ${op}`);
    });
  });
}

const row = (id: string, name: string, over: Row = {}): Row => ({
  id,
  name,
  tenantId: T,
  isActive: true,
  kind: "STANDARD",
  portalVisible: true,
  parentProductId: null,
  parent: null,
  variantName: null,
  nameIsWhole: false,
  sku: `SKU-${id}`,
  barcode: null,
  unitSku: null,
  unit: "ea",
  category: "Snacks",
  pricePerUnit: 10,
  currentStock: 50,
  lowStockThreshold: 5,
  trackedCategoryId: null,
  imageKeys: [1, 2, 3].map((n) => `products/${id}/${n}.jpg`),
  ...over,
});
const under = (parent: Row, id: string, label: string, over: Row = {}) =>
  row(id, label, {
    parentProductId: parent.id,
    parent,
    variantName: label,
    category: null,
    ...over,
  });

const chips = row("chips", "Acme Chips", { kind: "FAMILY" });
const wraps = row("wraps", "Acme Wraps", { category: "Tobacco" }); // a main product that is itself sold
const ghost = row("ghost", "Acme Ghost", { kind: "FAMILY", portalVisible: false });
const solo = row("solo", "Acme Solo", { kind: "FAMILY" });
const CATALOG: Row[] = [
  chips,
  under(chips, "chips-mint", "Mint", { pricePerUnit: 9, isNew: true, isDeal: true }),
  under(chips, "chips-zest", "Zest", { pricePerUnit: 30, isDeal: true }),
  under(chips, "chips-out", "Out of stock", { currentStock: 0 }),
  under(chips, "chips-free", "Blank price", { pricePerUnit: 0 }),
  under(chips, "chips-whole", "Acme Chips - Lime - 5ct", { nameIsWhole: true, variantName: null }),
  under(chips, "chips-hidden", "Hidden", { portalVisible: false, isNew: true }),
  under(chips, "chips-limited", "Limited", { isDeal: true }),
  wraps,
  under(wraps, "wraps-mango", "Mango", { pricePerUnit: 13 }),
  under(wraps, "wraps-grape", "Grape", { pricePerUnit: 11, currentStock: -2, isNew: true }),
  under(ghost, "ghost-a", "Ghost A"),
  under(ghost, "ghost-b", "Ghost B"),
  under(solo, "solo-a", "Only one"),
  under(solo, "solo-off", "Off", { isActive: false }),
  row("bread", "Bread", { pricePerUnit: 5 }),
  row("mints", "Mint Candy", { pricePerUnit: 12, isNew: true }),
  row("zero", "Zero Price", { pricePerUnit: 0 }),
  row("cola", "Cola", { pricePerUnit: 20, category: "", isDeal: true }),
];
const NEVER = ["chips", "chips-hidden", "chips-limited", "ghost-a", "ghost-b", "solo-off"];
const familyOf = (id: string) => CATALOG.find((p) => p.id === id)!.parentProductId ?? id;

/** Every picture key that was signed, in order. */
const signed: string[] = [];

async function build(catalog: Row[], limited: string[] = [], canBackorder = false) {
  const prisma = createMockPrisma();
  prisma.trackedCategory.findMany.mockResolvedValue([]);
  prisma.customerPrice.findMany.mockResolvedValue([]);
  prisma.buyerFavorite.findMany.mockResolvedValue(
    ["chips-mint", "chips-zest", "chips-hidden", "wraps", "cola"].map((productId) => ({
      productId,
    })),
  );
  const findAll = jest.fn(async (q: { page: number; limit: number }, opts: { andWhere: Row[] }) => {
    const hits = catalog
      .filter((p) => matches(p, { AND: opts.andWhere }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
    const all = q.limit === 0;
    return {
      data: all ? hits : hits.slice((q.page - 1) * q.limit, q.page * q.limit),
      meta: {
        total: hits.length,
        page: q.page,
        limit: all ? hits.length : q.limit,
        totalPages: all ? 1 : Math.ceil(hits.length / q.limit),
      },
    };
  });
  const estimates = [
    { productId: "chips-zest", orderCount: 5, estDaysLeft: 3 },
    { productId: "wraps-grape", orderCount: 2, estDaysLeft: 9 },
    { productId: "chips-out", orderCount: 2, estDaysLeft: 1 },
    { productId: "bread", orderCount: 3, estDaysLeft: 4 },
  ];
  const mod = await Test.createTestingModule({
    providers: [
      BuyerCatalogService,
      RegulatedVisibilityService,
      { provide: PrismaService, useValue: prisma },
      { provide: ProductsService, useValue: { findAll } },
      {
        provide: StorageService,
        useValue: {
          presignedUrls: async (keys: string[]) => {
            signed.push(...keys);
            return keys.map((k) => `https://s/${k}`);
          },
        },
      },
      {
        provide: OrdersService,
        useValue: { getCustomerPriceHistory: jest.fn().mockResolvedValue({}) },
      },
      { provide: ReplenishmentService, useValue: { estimates: async () => estimates } },
      { provide: PromotionsService, useValue: { activeForCatalog: async () => [] } },
      {
        provide: BuyerBackorderViewResolver,
        useValue: { resolve: async () => ({ canBackorder, visibility: "show" }) },
      },
      noRestrictionsProvider,
    ],
  }).compile();
  const restrictions = mod.get(SellingRestrictionsService) as unknown as Record<string, jest.Mock>;
  restrictions.restrictedProductIdsFor.mockResolvedValue(new Set(limited));
  const service = mod.get(BuyerCatalogService);
  return (query: Row) => service.getCatalog(query as any, "c1", "ba1") as Promise<any>;
}

describe("only the page's pictures are signed", () => {
  const many = Array.from({ length: 30 }, (_, i) => row(`p${i}`, `Acme ${i}`));
  const signs = async (query: Row, catalog = many) => {
    const get = await build(catalog);
    signed.length = 0;
    return { res: await get(query), signed: [...signed] };
  };

  it.each(["best", "price_asc", "price_desc", "name_desc", "name_asc"])(
    "%s: 5 of 30 products on page 2 sign their 15 pictures, the first one is the thumbnail",
    async (sort) => {
      const { res, signed } = await signs({ sort, page: 2, limit: 5 });
      expect([res.data.length, res.meta.total]).toEqual([5, 30]);
      const shown = res.data.flatMap((p: any) => p.imageKeys);
      expect([...signed].sort()).toEqual([...shown].sort());
      for (const p of res.data) {
        expect(p.imageUrls).toEqual(p.imageKeys.map((k: string) => `https://s/${k}`));
        expect(p.thumbnailUrl).toBe(p.imageUrls[0]);
      }
    },
  );

  it("a family's first member signs all its pictures, the others one each", async () => {
    const fam = row("fam", "Acme Family", { kind: "FAMILY" });
    const catalog = [fam, ...["a", "b", "c"].map((id) => under(fam, id, id)), ...many];
    const { res, signed } = await signs({ group: "family", sort: "name_desc", limit: 31 }, catalog);
    const counts = res.data.filter((p: any) => p.family).map((p: any) => p.imageUrls.length);
    expect(counts).toEqual([3, 1, 1]);
    expect(signed).toHaveLength(30 * 3 + 5);
  });
});

describe("group=family: one row per main product (W-4027)", () => {
  const copied = ["\u2212", "\u2011"].map((dash) => `Acme Chips ${dash} Mint`); // minus sign, non-breaking hyphen
  it.each(["mint chips", "Acme Chips - Mint", ...copied])(
    "%j, a flavor stored by its short name, finds it as an ordinary tile (W-4055)",
    async (search) => {
      // no dash in any stored field: only the name the shop shows has one
      const fam = row("fam", "Acme Chips", { kind: "FAMILY", sku: "C1" });
      const mint = under(fam, "mint", "Mint", { sku: "M1" });
      const catalog = [fam, mint, under(fam, "zest", "Zest", { sku: "Z1" })];
      const res = await (await build(catalog))({ group: "family", search });
      expect(res.data.map((p: any) => p.id)).toEqual(["mint"]);
      expect(res.meta.total).toBe(1);
    },
  );

  it.each([
    ["A & W", "A&W Root Beer", ["Raw Almond", "Water", "Wafer"]],
    ["M & M", "M&M Peanut", ["Acme Mint", "Lemon", "Gum", "Mango", "Salmon", "Cream"]],
    ["1 / 2", "Pipe 1/2", ["Cup 12", "Cup 21", "Cup 120", "Cup 212"]],
    ["M & M", null, ["Acme Mint", "Lemon", "Gum", "Mango", "Salmon", "Cream"]],
    ["1 / 2", null, ["Cup 12", "Cup 21"]],
    ["12 - pipe", "Pipe - 12in", ["Pipe 12"]],
    ["- -", null, ["Acme Mint", "Cup 12"]],
    ["& &", null, ["Acme Mint", "Cup 12"]],
  ])("%j finds what holds its signs, not all that lacks them", async (search, want, others) => {
    const names = [...(want ? [want] : []), ...others];
    const catalog = names.map((name, i) => row(`n${i}`, name, { sku: `S${"x".repeat(i)}` }));
    const res = await (await build(catalog))({ group: "family", search });
    expect(res.data.map((p: any) => p.name)).toEqual(want ? [want] : []);
  });

  const big = row("big", "Acme 50K", { kind: "FAMILY" });
  const flavors = Array.from({ length: 25 }, (_, i) => under(big, `f${i}`, `Flavor ${i}`));
  const twentySix = [big, ...flavors, row("one", "Zebra")];

  it("25 flavors and one product: 2 rows, each family whole on one page, total 2", async () => {
    const get = await build(twentySix);
    const plain = await get({ limit: 20, sort: "best" });
    expect([plain.data.length, plain.meta.total, plain.meta.totalPages]).toEqual([20, 26, 2]);

    const res = await get({ limit: 20, sort: "best", group: "family" });
    expect(res.data).toHaveLength(26);
    expect(res.meta).toEqual({ total: 2, products: 26, page: 1, limit: 20, totalPages: 1 });
    expect(res.data[0].family).toEqual({ id: "big", name: "Acme 50K" });
    expect(res.data[25].family).toBeUndefined(); // alone: an ordinary tile
  });

  it("only the first variant carries more than one picture", async () => {
    const res = await (await build(twentySix))({ group: "family" });
    expect(res.data.map((p: Row) => p.imageUrls.length)).toEqual([3, ...Array(24).fill(1), 3]);
  });

  it("a hidden and a limited variant are in neither the row nor the count", async () => {
    const res = await (
      await build(CATALOG, ["chips-limited"])
    )({ search: "chips", group: "family" });
    expect(res.data.map((p: Row) => p.id).sort()).toEqual(
      ["chips-free", "chips-mint", "chips-out", "chips-whole", "chips-zest"].sort(),
    );
    expect([res.meta.total, res.meta.products]).toEqual([1, 5]);
  });

  it("the same search for two customers: the limited flavor shows only to the one who may buy it", async () => {
    const ask = { collection: "deals", search: "chips", group: "family" };
    const free = await (await build(CATALOG))(ask);
    const limited = await (await build(CATALOG, ["chips-limited"]))(ask);
    const shown = (r: Row) => r.data.map((p: Row) => p.id).sort();
    expect(shown(free)).toEqual(["chips-limited", "chips-mint", "chips-zest"]);
    expect(shown(limited)).toEqual(["chips-mint", "chips-zest"]);
    expect([free.meta.products, limited.meta.products]).toEqual([3, 2]);
  });

  it("a search for one flavor shows that flavor alone, not its family", async () => {
    const res = await (await build(CATALOG))({ search: "zest", group: "family" });
    expect(res.data.map((p: Row) => [p.id, p.family])).toEqual([["chips-zest", undefined]]);
  });

  it("a main product that is itself sold stands in its own row, with its own name", async () => {
    const res = await (await build(CATALOG))({ category: "Tobacco", group: "family" });
    expect(res.data.map((p: Row) => [p.name, p.family])).toEqual([
      ["Acme Wraps", { id: "wraps", name: "Acme Wraps" }],
      ["Acme Wraps - Grape", { id: "wraps", name: "Acme Wraps" }],
      ["Acme Wraps - Mango", { id: "wraps", name: "Acme Wraps" }],
    ]);
  });

  it("one shown variant is an ordinary product: no family, whole name", async () => {
    const res = await (await build(CATALOG))({ search: "solo", group: "family" });
    expect(res.data.map((p: Row) => [p.name, p.family])).toEqual([
      ["Acme Solo - Only one", undefined],
    ]);
  });

  it("A to Z goes by the name on the row, not by the flavor's short name", async () => {
    const res = await (
      await build(CATALOG, ["chips-limited"])
    )({ sort: "name_asc", group: "family" });
    const rows = [...new Set(res.data.map((p: Row) => p.family?.name ?? p.name))];
    expect(rows).toEqual([
      "Acme Chips",
      "Acme Solo - Only one",
      "Acme Wraps",
      "Bread",
      "Cola",
      "Mint Candy",
      "Zero Price",
    ]);
  });

  it("an ids read (the cart) stays one line per product, every one, even with group", async () => {
    const get = await build(CATALOG);
    const ids = ["chips-mint", "chips-zest", "bread"];
    expect(await get({ ids, group: "family" })).toEqual(await get({ ids }));
  });
});

describe("group=family table: entry x sort x page size x back-orders", () => {
  const ENTRIES: Array<[string, Row]> = [
    ["all", {}],
    ["search family name", { search: "acme chips" }],
    ["search one flavor", { search: "mint" }],
    ["search nothing found", { search: "nowhere" }],
    ["category of the family", { category: "Snacks" }],
    ["category of a sold main product", { category: "tobacco" }],
    ["usuals", { collection: "usuals" }],
    ["favorites", { collection: "favorites" }],
    ["deals", { collection: "deals" }],
    ["new", { collection: "new" }],
  ];
  const SORTS = [undefined, "best", "name_asc", "name_desc", "price_asc", "price_desc"];
  const mixes = ENTRIES.flatMap(([name, q]) =>
    SORTS.flatMap((sort) =>
      [1, 2, 3, 20].flatMap((limit) =>
        [false, true].map((backorder) => ({ name, q, sort, limit, backorder })),
      ),
    ),
  );
  const pages = async (get: (q: Row) => Promise<any>, q: Row) => {
    const out = [await get({ ...q, page: 1 })];
    for (let p = 2; p <= out[0].meta.totalPages; p++) out.push(await get({ ...q, page: p }));
    return out;
  };

  it(`${mixes.length} mixes: the same products as ungrouped, none missing or twice, no family on two pages`, async () => {
    const shops = new Map<boolean, (q: Row) => Promise<any>>();
    for (const b of [false, true]) shops.set(b, await build(CATALOG, ["chips-limited"], b));
    const wrong: string[] = [];
    for (const { name, q, sort, limit, backorder } of mixes) {
      const get = shops.get(backorder)!;
      const before = (await pages(get, { ...q, sort, limit })).flatMap((r) => r.data as Row[]);
      const after = await pages(get, { ...q, sort, limit, group: "family" });
      const rowsOf = (data: Row[]) => [...new Set(data.map((p) => familyOf(p.id)))];
      const all = after.flatMap((r) => r.data as Row[]);
      const rows = after.flatMap((r) => rowsOf(r.data));
      const size = (id: string) => all.filter((p) => familyOf(p.id) === familyOf(id)).length;
      const bare = (p: Row) => ({ ...p, family: undefined, imageUrls: p.imageUrls[0] });
      const byId = (a: Row, b: Row) => (a.id < b.id ? -1 : 1);
      const runs = all.filter((p, i) => i === 0 || familyOf(p.id) !== familyOf(all[i - 1].id));
      const checks: Record<string, boolean> = {
        "same products, prices and stock":
          JSON.stringify(all.map(bare).sort(byId)) === JSON.stringify(before.map(bare).sort(byId)),
        "a family on one page, in one piece":
          new Set(rows).size === rows.length && runs.length === rows.length,
        "pages full": after.every(
          (r, i) =>
            rowsOf(r.data).length === (i < after.length - 1 ? limit : r.meta.total - i * limit),
        ),
        totals: after.every(
          (r) =>
            r.meta.total === rows.length &&
            r.meta.products === before.length &&
            r.meta.totalPages === Math.ceil(rows.length / limit),
        ),
        "family only on two or more": all.every((p) => !!p.family === size(p.id) > 1),
        "nothing hidden": !all.some((p) => NEVER.includes(p.id)),
        "ungrouped carries nothing new": before.every((p) => !("family" in p)),
      };
      for (const [check, ok] of Object.entries(checks))
        if (!ok) wrong.push(`${name} / ${sort} / ${limit} / back-orders ${backorder}: ${check}`);
    }
    expect(wrong).toEqual([]);
  });
});
