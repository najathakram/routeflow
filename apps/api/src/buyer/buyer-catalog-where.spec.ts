import { BuyerCatalogService } from "./buyer-catalog.service";
import { buyerSearchWhere, buyerWordsWhere } from "./buyer-catalog-where";
import { createMockPrisma } from "../testing/prisma-mock";
import { NO_BACKORDER_VIEW } from "../orders/buyer-backorder-view";
import { buildProductListWhere } from "../products/product-list-where";

type Row = Record<string, unknown>;
/** Reads a clause the way the database does: AND, OR, a relation, one value, contains and equals without case. */
const matches = (row: Row | null | undefined, where: Row): boolean =>
  !!row &&
  Object.entries(where).every(([key, want]) => {
    if (key === "AND") return (want as Row[]).every((w) => matches(row, w));
    if (key === "OR") return (want as Row[]).some((w) => matches(row, w));
    if (want === null || typeof want !== "object") return (row[key] ?? null) === want;
    const { contains, equals, not, notIn } = want as Row & { contains?: string; notIn?: unknown[] };
    if (not !== undefined) return row[key] !== not;
    if (notIn) return row[key] != null && !notIn.includes(row[key]);
    if (equals !== undefined)
      return String(row[key] ?? "").toLowerCase() === String(equals).toLowerCase();
    if (contains === undefined) return matches(row[key] as Row, want as Row);
    return String(row[key] ?? "")
      .toLowerCase()
      .includes(contains.toLowerCase());
  });

const rows: Record<string, Row> = {
  mint: { name: "Acme 50K - Mint - 5ct", sku: "AC 50-M", barcode: "012345678905" },
  grape: { name: "Acme 50K - Grape - 5ct", sku: "AC 50-G", unitSku: "ONE-7" },
  classic: { name: "Classic", variantName: "Classic", parent: { name: "Acme Chips", sku: "CH-1" } },
  other: { name: "Zed Mint  Tea", sku: null, parent: null },
};
const found = (search: string) =>
  Object.keys(rows).filter((k) => matches(rows[k], buyerWordsWhere(search)));

describe("buyerWordsWhere: every word somewhere (W-4027)", () => {
  it.each([
    ["acme mint", ["mint"]],
    ["mint acme", ["mint"]],
    ["  ACME \t  mint  ", ["mint"]],
    ["chips classic", ["classic"]],
    ["ch-1 classic", ["classic"]],
    ["acme 50-g", ["grape"]],
    ["mint", ["mint", "other"]],
    ["acme", ["mint", "grape", "classic"]],
    ["acme lime", []],
    ["AC 50-M", ["mint"]],
    ["012345678905", ["mint"]],
    ["one-7", ["grape"]],
    ["acme - mint", ["mint"]],
    ["acme – mint / 5ct", ["mint"]],
    ["- /", []],
    ["", ["mint", "grape", "classic", "other"]],
  ])("%j finds %j", (search, want) => {
    expect(found(search)).toEqual(want);
  });

  it("finds all a phrase found", () => {
    const texts = Object.values(rows).flatMap((r) =>
      [r, r.parent as Row].flatMap((o) =>
        Object.values(o ?? {}).filter((v) => typeof v === "string"),
      ),
    ) as string[];
    let tried = 0;
    for (const text of texts)
      for (let from = 0; from < text.length; from++)
        for (let to = from + 1; to <= text.length; to++) {
          const phrase = text.slice(from, to).trim();
          const before = Object.keys(rows).filter((k) =>
            matches(rows[k], buyerSearchWhere(phrase)),
          );
          expect(found(phrase)).toEqual(expect.arrayContaining(before));
          tried++;
        }
    expect(tried).toBeGreaterThan(500);
  });

  it("a very long search asks the database for 20 words at most", () => {
    expect(buyerWordsWhere("a ".repeat(5000)).AND).toHaveLength(20);
  });
});

describe("the shop's search: the phrase first, its words only when that finds nothing (W-4027)", () => {
  const item = (id: string, name: string, more: Row = {}): Row => ({
    id,
    name,
    unit: "each",
    pricePerUnit: 10,
    isActive: true,
    kind: "STANDARD",
    portalVisible: true,
    parentProductId: null,
    trackedCategoryId: null,
    category: "Vape",
    ...more,
  });
  const bar = (size: string, pack = "5ct") => `Acme Bar ${size} - Mint - ${pack}`;
  const sisters = [
    item("5", bar("5K")),
    item("15", bar("15K")),
    item("25", bar("25K")),
    item("5-15", bar("5K", "15ct")),
  ];
  const off = { portalVisible: false };

  const search = async (
    catalog: Row[],
    query: Parameters<BuyerCatalogService["getCatalog"]>[0],
    { restricted = [] as string[], locked = [] as string[] } = {},
  ) => {
    // the real list clause over rows in memory, a page at a time, as ProductsService.findAll answers
    const findAll = jest.fn(async (q: { page: number; limit: number }, opts: object) => {
      const where = buildProductListWhere(q as never, opts as never);
      const all = catalog.filter((p) => matches(p, where));
      const limit = q.limit || 10_000;
      return {
        data: all.slice((q.page - 1) * limit, q.page * limit),
        meta: { total: all.length, page: q.page, limit },
      };
    });
    const prisma = createMockPrisma();
    prisma.customerPrice.findMany.mockResolvedValue([]);
    const service = new BuyerCatalogService(
      ...([
        prisma,
        { findAll },
        { presignedUrls: jest.fn() },
        { computeGate: async () => ({ hiddenIds: new Set(locked), locked: [] }) },
        { getCustomerPriceHistory: async () => ({}) },
        { estimates: async () => [] },
        { activeForCatalog: async () => [] },
        { resolve: async () => NO_BACKORDER_VIEW },
        { restrictedProductIdsFor: async () => new Set(restricted) },
      ] as unknown as ConstructorParameters<typeof BuyerCatalogService>),
    );
    const { data, meta } = await service.getCatalog(query, "c1");
    return { ids: data.map((p) => p.id), total: meta.total, reads: findAll.mock.calls.length };
  };

  it.each<[string, string, string[], number]>([
    ["a whole name finds only itself", bar("5K"), ["5"], 1],
    ["a whole name, other capitals and outer spaces", `  ${bar("5K").toUpperCase()} `, ["5"], 1],
    ["part of a name", "bar 5k", ["5", "5-15"], 1],
    ["one word as before", "5k", ["5", "15", "25", "5-15"], 1],
    ["one word that finds nothing reads once", "lime", [], 1],
    ["words in another order", "mint acme", ["5", "15", "25", "5-15"], 2],
    ["words with something between them", "acme 25k mint", ["25"], 2],
    ["a word nobody has", "acme lime", [], 2],
    ["blank", "  ", ["5", "15", "25", "5-15"], 1],
  ])("%s: %j", async (_c, text, ids, reads) => {
    expect(await search(sisters, { search: text })).toEqual({ ids, total: ids.length, reads });
  });

  it("every page and the total follow the same choice", async () => {
    const at = (text: string, page: number) =>
      search(sisters, { search: text, page, limit: 1 }).then((r) => [r.ids, r.total]);
    // a page past the end still has its total: it never falls to the words
    expect(await at(bar("5K"), 2)).toEqual([[], 1]);
    expect(await at("mint acme", 1)).toEqual([["5"], 4]);
    expect(await at("mint acme", 2)).toEqual([["15"], 4]);
    for (const sort of ["price_asc", "best"])
      // eslint-disable-next-line no-await-in-loop
      expect(await search(sisters, { search: bar("5K"), sort })).toMatchObject({ ids: ["5"] });
  });

  it.each<[string, Row, object]>([
    ["hidden in the shop", off, {}],
    ["switched off", { isActive: false }, {}],
    ["a limit for this customer", {}, { restricted: ["x"] }],
    ["a licence the customer lacks", { trackedCategoryId: "t" }, { locked: ["t"] }],
    ["in another category", { category: "Tea" }, {}],
  ])(
    "a phrase only a product out of reach has, %s: the words, never that product",
    async (_c, more, over) => {
      const catalog = [item("x", "Acme Mint", more), item("seen", "Mint by Acme")];
      const got = await search(catalog, { search: "acme mint", category: "Vape" }, over);
      expect(got).toEqual({ ids: ["seen"], total: 1, reads: 2 });
    },
  );
});
