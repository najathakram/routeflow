/**
 * W-4027 on a real Postgres, throwaway `qa-*` tenants: a variant added under a main product never makes a Save of the page
 * refused, whether that page was open before it or is saved at the same moment.
 * Run by the DB lane (`npm run local:test:db`).
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { ProductsService } from "./products.service";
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
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { UpdateProductDto } from "./dto/update-product.dto";
import * as familyPrice from "./family-price";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
const freshTenantSlug = (label: string): string => {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-w4027a-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "add-variant-page-save.db.spec.ts",
  );
};

describeDb(
  "W-4027: a variant is added, then or meanwhile the page is saved (real Postgres)",
  () => {
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let products: ProductsService;
    let families: ProductFamiliesService;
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
      families = module.get(ProductFamiliesService);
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
      const tenant = await prisma.tenant.create({ data: { slug, name: `w4027 ${slug}` } });
      createdTenantIds.push(tenant.id);
      return tenant.id;
    }

    const mk = (tenantId: string, name: string, extra: Record<string, unknown> = {}) =>
      prisma.product.create({
        data: { tenantId, name, unit: "each", pricePerUnit: "40.00", ...extra },
      });
    const variant = (tenantId: string, parentProductId: string, extra: object = {}) =>
      mk(tenantId, "Mint", { parentProductId, variantName: "Mint", sku: "MINT-1", ...extra });
    type Row = Awaited<ReturnType<typeof mk>>;

    /** What the product page's Save sends for a form opened on `p` with nothing else typed, through main.ts's pipe. */
    const pageSave = async (tenantId: string, p: Row, typed: Record<string, unknown>) => {
      const body = await buildGlobalValidationPipe().transform(
        {
          sku: p.sku,
          barcode: p.barcode,
          unitSku: p.unitSku,
          category: p.category,
          description: p.description,
          trackedCategoryId: null,
          trackedSubcategoryId: null,
          regItemType: null,
          regUomCase: null,
          regUomUnit: null,
          expectedUnit: p.unit,
          expectedUnitsPerBox: p.unitsPerBox,
          variantName: p.variantName,
          ...typed,
        },
        { type: "body", metatype: UpdateProductDto },
      );
      return tenantCtx.run(tenantId, () =>
        products.update(p.id, body, {
          packPrecondition: "client",
          reparentVia: "editor",
          costVia: "STAFF",
        }),
      );
    };
    const addLime = (tenantId: string, familyId: string) =>
      tenantCtx.run(tenantId, () =>
        families.updateVariants(
          familyId,
          { add: [{ name: "Lime", sku: "LIME-1", barcode: "0400", pricePerUnit: "40.00" }] },
          null,
        ),
      );
    const createLime = (tenantId: string, parentProductId: string) =>
      tenantCtx.run(tenantId, () =>
        products.create(
          {
            name: "Lime",
            variantName: "Lime",
            parentProductId,
            sku: "LIME-1",
            barcode: "0400",
            unit: "each",
            pricePerUnit: "40.00",
          } as never,
          { reparentVia: "editor" },
        ),
      );
    const KINDS = [
      { kind: "FAMILY", add: addLime },
      { kind: "STANDARD", add: createLime },
    ] as const;
    const read = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
    const limes = (parentProductId: string) =>
      prisma.product.findMany({ where: { parentProductId, variantName: "Lime" } });

    /** Runs `first`, keeps it still for a moment while it holds the main product's row, and runs `second` meanwhile. */
    const meanwhile = async (first: () => Promise<unknown>, second: () => Promise<unknown>) => {
      const real = familyPrice.lockFamilyRow;
      let holds: () => void;
      const held = new Promise<void>((resolve) => (holds = resolve));
      const spy = jest
        .spyOn(familyPrice, "lockFamilyRow")
        .mockImplementationOnce(async (...args) => {
          await real(...args);
          holds();
          await new Promise((resolve) => setTimeout(resolve, 600));
        });
      try {
        const one = first();
        await held;
        return (await Promise.allSettled([one, second()])).map((r) =>
          r.status === "fulfilled" ? "saved" : String((r.reason as Error).message),
        );
      } finally {
        spy.mockRestore();
      }
    };

    it.each(KINDS)(
      "$kind: a page opened before the add is saved after it",
      async ({ kind, add }) => {
        const t = await seedTenant(`after-${kind.toLowerCase()}`);
        const main = await mk(t, "Acme Widget", { kind });
        const mint = await variant(t, main.id);
        await add(t, main.id);
        await pageSave(t, main, { description: "typed before the add", pricePerUnit: "41.00" });
        await pageSave(t, mint, { parentProductId: main.id, unitsPerBox: 12 });
        expect(await read(main.id)).toMatchObject({ description: "typed before the add" });
        expect(await read(mint.id)).toMatchObject({ unitsPerBox: 12, sku: "MINT-1" });
        expect(await limes(main.id)).toEqual([
          expect.objectContaining({ sku: "LIME-1", barcode: "0400" }),
        ]);
      },
    );

    it.each(KINDS)(
      "$kind: the page is saved while the add is running: both are saved",
      async ({ kind, add }) => {
        const t = await seedTenant(`same-${kind.toLowerCase()}`);
        const main = await mk(t, "Acme Widget", { kind, sku: "MAIN-1" });
        const mint = await variant(t, main.id);
        const saves = () =>
          Promise.all([
            pageSave(t, main, { name: "Acme Gadget", unitsPerBox: 6 }),
            pageSave(t, mint, { parentProductId: main.id, unitsPerBox: 12 }),
          ]);
        expect(await meanwhile(() => add(t, main.id), saves)).toEqual(["saved", "saved"]);
        expect(await read(main.id)).toMatchObject({ name: "Acme Gadget", unitsPerBox: 6 });
        expect(await read(mint.id)).toMatchObject({ unitsPerBox: 12 });
        expect(await limes(main.id)).toHaveLength(1);
      },
    );
  },
);
