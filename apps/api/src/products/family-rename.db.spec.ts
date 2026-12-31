/**
 * W-3743 (N4) on a real Postgres, throwaway `qa-*` tenants: the names of a family's flavors after its rename, and the Undo.
 * Run by the DB lane (`npm run local:test:db`).
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { ProductsService } from "./products.service";
import { ProductFamilyLinksService } from "./product-family-links.service";
import { ProductFamiliesService } from "./product-families.service";
import { AuditService } from "../audit/audit.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
const freshTenantSlug = (label: string): string => {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-w3743r-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "family-rename.db.spec.ts",
  );
};

describeDb("W-3743: a family rename takes its flavors along, with Undo (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let products: ProductsService;
  let links: ProductFamilyLinksService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        ProductFamiliesService,
        ProductFamilyLinksService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StorageService,
          useValue: {
            presignedUrl: jest.fn().mockResolvedValue("http://mock-url"),
            presignedUrls: jest
              .fn()
              .mockImplementation((keys: string[]) =>
                Promise.resolve(keys.map(() => "http://mock-url")),
              ),
            upload: jest.fn().mockResolvedValue(undefined),
            delete: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: AddonService, useValue: { hasAddon: jest.fn().mockResolvedValue(false) } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: EntitlementsService,
          useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
        },
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        entitlementAuthorityFromEntitlements,
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
      ],
    }).compile();
    products = module.get(ProductsService);
    links = module.get(ProductFamilyLinksService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => {
        // Best-effort: a failed cleanup must never mask a test's own pass/fail result.
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
    await prisma.stockLot.deleteMany({ where: { tenantId } });
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.productCategoryLabel.deleteMany({ where: { tenantId } });
    await prisma.productCategory.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId, parentProductId: { not: null } } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedTenant(label: string): Promise<string> {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `w3743 ${slug}` } });
    createdTenantIds.push(tenant.id);
    return tenant.id;
  }

  const FROM = "Acme Bar 15K";
  const TO = "Acme Bar 20K";
  const actor = { actorId: null, actorName: null };
  const mk = (tenantId: string, name: string, extra: Record<string, unknown> = {}) =>
    prisma.product.create({
      data: { tenantId, name, unit: "each", pricePerUnit: "40.00", ...extra },
    });
  const family = (tenantId: string, name = FROM) => mk(tenantId, name, { kind: "FAMILY" });
  const flavor = (tenantId: string, parentProductId: string, name: string, extra: object = {}) =>
    mk(tenantId, name, {
      parentProductId,
      variantName: name.split(" - ").pop(),
      nameIsWhole: true,
      kind: "VARIANT",
      ...extra,
    });
  const rename = (tenantId: string, id: string, name: string) =>
    tenantCtx.run(tenantId, () =>
      products.update(id, { name } as never, { packPrecondition: "internal" }),
    );
  const undo = (tenantId: string, linkId: string | null | undefined, after?: string) =>
    tenantCtx.run(tenantId, () => links.undo({ linkId: linkId as string, after }, actor));
  const names = async (...rows: { id: string }[]) =>
    Promise.all(
      rows.map(async ({ id }) => (await prisma.product.findUniqueOrThrow({ where: { id } })).name),
    );

  it("12 flavors get the new beginning; Undo puts 11 and the family back and lists the one a person renamed", async () => {
    const t = await seedTenant("twelve");
    const fam = await family(t);
    const twelve = await Promise.all(
      Array.from({ length: 12 }, (_, i) => flavor(t, fam.id, `${FROM} - F${i}`)),
    );
    const out = await rename(t, fam.id, TO);
    expect(await names(fam, ...twelve)).toEqual([TO, ...twelve.map((_, i) => `${TO} - F${i}`)]);
    expect(out.familyRename).toEqual({ linkId: expect.any(String), changed: 12, kept: [] });
    // the settings card's "last press" is about links only
    expect(await tenantCtx.run(t, () => links.last())).toEqual({ last: null });

    await rename(t, twelve[3].id, `${TO} Special - F3`);
    const back = await undo(t, out.familyRename?.linkId);
    expect(back.done).toHaveLength(12); // 11 flavors and the family
    expect(back.kept).toEqual([
      expect.objectContaining({ id: twelve[3].id, name: `${TO} Special - F3` }),
    ]);
    expect(await names(fam, ...twelve)).toEqual([
      FROM,
      ...twelve.map((p, i) => (i === 3 ? `${TO} Special - F3` : p.name)),
    ]);
    // pressed again: the same answer, nothing moves
    expect((await undo(t, out.familyRename?.linkId)).done).toHaveLength(12);
  });

  it("what can't follow stays and is listed, and the family is renamed; Undo leaves what the rename didn't touch", async () => {
    const t = await seedTenant("mixed");
    const fam = await family(t);
    const rows = [
      await flavor(t, fam.id, `${FROM} China - Mint`),
      await flavor(t, fam.id, `${FROM} - Lime`),
      await flavor(t, fam.id, `${TO} - lime`),
      await flavor(t, fam.id, "Kiwi", { nameIsWhole: false }),
      await flavor(t, fam.id, `${FROM} - Plum`, { isActive: false }),
    ];
    const outside = await mk(t, `${FROM} - Grape`); // carries the name, is in no family
    const { familyRename } = await rename(t, fam.id, TO);
    expect(await names(fam, ...rows, outside)).toEqual([
      TO,
      `${TO} China - Mint`,
      `${FROM} - Lime`,
      `${TO} - lime`,
      "Kiwi",
      `${TO} - Plum`,
      `${FROM} - Grape`,
    ]);
    expect(familyRename?.changed).toBe(2);
    expect(familyRename?.kept.map((k) => k.name).sort()).toEqual(
      [`${FROM} - Lime`, `${TO} - lime`].sort(),
    );
    expect((await undo(t, familyRename?.linkId)).kept).toEqual([]);
    expect(await names(fam, ...rows)).toEqual([FROM, ...rows.map((r) => r.name)]);
  });

  it("no flavor can follow: the family is renamed, nothing to undo; a product with no flavors answers as before", async () => {
    const t = await seedTenant("none");
    const fam = await family(t);
    const own = await flavor(t, fam.id, "Acme Barrel - Mint");
    const { familyRename } = await rename(t, fam.id, TO);
    expect(familyRename).toEqual({
      linkId: null,
      changed: 0,
      kept: [{ id: own.id, name: own.name }],
    });
    expect(await names(fam)).toEqual([TO]);
    const alone = await mk(t, "Acme Cup");
    expect(await rename(t, alone.id, "Acme Mug")).not.toHaveProperty("familyRename");
    // a flavor's own rename stays its own
    expect(await rename(t, own.id, "Acme Tub - Mint")).not.toHaveProperty("familyRename");
    expect(await names(fam, own)).toEqual([TO, "Acme Tub - Mint"]);
  });

  it("two renames at once: the flavor ends with the name the family ends with", async () => {
    const t = await seedTenant("race");
    const fam = await family(t);
    const mint = await flavor(t, fam.id, `${FROM} - Mint`);
    await Promise.all([rename(t, fam.id, TO), rename(t, fam.id, "Acme Bar 30K")]);
    const [now, flavorNow] = await names(fam, mint);
    expect(flavorNow).toBe(`${now} - Mint`);
  });

  it("a parent that became a recipe after the rename stays one after the Undo", async () => {
    const t = await seedTenant("kind");
    const parent = await mk(t, FROM);
    await flavor(t, parent.id, `${FROM} - Mint`);
    const { familyRename } = await rename(t, parent.id, TO);
    await prisma.product.update({ where: { id: parent.id }, data: { kind: "RECIPE" } });
    await undo(t, familyRename?.linkId);
    expect(await prisma.product.findUniqueOrThrow({ where: { id: parent.id } })).toMatchObject({
      name: FROM,
      kind: "RECIPE",
    });
  });

  it("201 flavors in one rename; the Undo goes on through `next`", async () => {
    const t = await seedTenant("many");
    const fam = await family(t);
    await prisma.product.createMany({
      data: Array.from({ length: 201 }, (_, i) => ({
        tenantId: t,
        name: `${FROM} - F${i}`,
        variantName: `F${i}`,
        nameIsWhole: true,
        kind: "VARIANT" as const,
        parentProductId: fam.id,
        unit: "each",
        pricePerUnit: "40.00",
      })),
    });
    const { familyRename } = await rename(t, fam.id, TO);
    expect(familyRename).toMatchObject({ changed: 201, kept: [] });
    const first = await undo(t, familyRename?.linkId);
    expect([first.done.length, first.left]).toEqual([200, 2]);
    expect((await undo(t, familyRename?.linkId, first.next as string)).done).toHaveLength(2);
    expect(await prisma.product.count({ where: { tenantId: t, name: { startsWith: FROM } } })).toBe(
      202,
    );
  }, 120_000);
});
