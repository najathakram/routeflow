/**
 * B1608 DB-lane proof (real Postgres, a throwaway `qa-*` tenant; `npm run local:test:db`).
 * A family variant whose own category is blank ('') sits under its family's category in the buyer portal, the same as
 * one whose category is null: the category filter finds it, the category list names the family's category, and the
 * rail counts count it there. Categories are stored as typed, so '' is a real stored value (the staff form can save it).
 *
 * Driven through the real predicate (`buyerCategoryWhere`, the clause getCatalog pushes) inside the real buyer
 * visibility builder, and the real BuyerCatalogService.getCategories / getCatalogCounts. Services those two reads never
 * touch are empty stubs.
 */
import { randomUUID } from "crypto";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { BuyerCatalogService } from "./buyer-catalog.service";
import { buyerCategoryWhere } from "./buyer-catalog-where";
import { buyerVisibleProductWhere } from "./buyer-product-visibility";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);

describeDb("B1608 buyer portal: a blank own category takes the family's: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let service: BuyerCatalogService;
  let tenantId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const none = {} as never;
    service = new BuyerCatalogService(
      prisma,
      none,
      none,
      { computeGate: async () => ({ hiddenIds: new Set<string>(), locked: [] }) } as never,
      none,
      { estimates: async () => [] } as never,
      { activeForCatalog: async () => [] } as never,
      none,
      { restrictedProductIdsFor: async () => new Set<string>() } as never,
    );

    const slug = assertTestTenant(
      `qa-b1608-${RUN_SUFFIX}`,
      "buyer-blank-category-b1608.db.spec.ts",
    );
    tenantId = (await prisma.tenant.create({ data: { slug, name: `b1608 ${slug}` } })).id;
    const family = (name: string, category: string) =>
      prisma.product.create({
        data: { tenantId, name, category, unit: "each", pricePerUnit: "1.00", kind: "FAMILY" },
      });
    const variant = (parentProductId: string, name: string, category: string | null) =>
      prisma.product.create({
        data: {
          tenantId,
          parentProductId,
          name,
          variantName: name,
          category,
          unit: "each",
          pricePerUnit: "1.00",
        },
      });
    const snacks = await family("Chips", "Snacks");
    const drinks = await family("Soda", "Drinks");
    ids.blank = (await variant(snacks.id, "Chips Classic", "")).id;
    ids.nullCat = (await variant(drinks.id, "Soda Cola", null)).id;
    // A variant with its OWN non-blank category keeps it: it never moves under its family's.
    ids.own = (await variant(snacks.id, "Chips Sweet", "Candy")).id;
  });

  afterAll(async () => {
    if (tenantId) {
      await prisma.product
        .deleteMany({ where: { tenantId, parentProductId: { not: null } } })
        .catch(() => undefined);
      await prisma.product.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  const inTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  // Tenant-scoped like getCatalog (prisma.forTenant()), so another tenant's "Snacks" never answers.
  const filtered = (category: string) =>
    inTenant(() =>
      prisma.forTenant().product.findMany({
        where: buyerVisibleProductWhere(
          { tenantId, restrictedIds: new Set<string>() },
          buyerCategoryWhere(category) as never,
        ),
        select: { id: true },
      }),
    );

  it("the category filter finds the blank variant under its family's category (and the null one still)", async () => {
    expect((await filtered("Snacks")).map((r) => r.id)).toEqual([ids.blank]);
    expect((await filtered("snacks")).map((r) => r.id)).toEqual([ids.blank]);
    expect((await filtered("Drinks")).map((r) => r.id)).toEqual([ids.nullCat]);
  });

  it("a variant's own non-blank category still wins over its family's", async () => {
    expect((await filtered("Candy")).map((r) => r.id)).toEqual([ids.own]);
    expect((await filtered("Snacks")).map((r) => r.id)).not.toContain(ids.own);
  });

  it("the category list names the blank variant's family category", async () => {
    expect(await inTenant(() => service.getCategories("cust-none"))).toEqual([
      "Candy",
      "Drinks",
      "Snacks",
    ]);
  });

  it("the rail counts count the blank variant under its family's category, never under ''", async () => {
    const counts = await inTenant(() => service.getCatalogCounts("cust-none", "acct-none"));
    expect(counts.total).toBe(2); // two families; Chips stands under Snacks and under Candy
    expect(counts.categories).toEqual([
      { name: "Candy", count: 1 },
      { name: "Drinks", count: 1 },
      { name: "Snacks", count: 1 },
    ]);
  });
});
