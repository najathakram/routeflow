/**
 * W-3994 on a real Postgres, throwaway `qa-*` tenants: the variants table takes its locks in the order a product save does
 * (every code, then the family row), and a code that changes while it starts is locked too, by a run from the beginning.
 * Run by the DB lane (`npm run local:test:db`).
 */
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { AuditService } from "../audit/audit.service";
import { AddonService } from "../billing/addon.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import * as familyPrice from "./family-price";
import * as catalogSync from "./product-catalog-sync";
import { ProductFamiliesService } from "./product-families.service";
import { ProductsService } from "./products.service";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILE = "product-families.lock-order.db.spec.ts";
const run = randomUUID().slice(0, 8);

describeDb("W-3994: the variants table and a product save, at the same moment", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let products: ProductsService;
  let families: ProductFamiliesService;
  let t: string;
  let main: { id: string };
  let mint: { id: string };
  const tenantIds: string[] = [];
  const emit = jest.fn();
  const history = jest.fn().mockResolvedValue(undefined);

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const none = () => jest.fn().mockResolvedValue(null);
    const module = await Test.createTestingModule({
      providers: [
        ProductsService,
        ProductFamiliesService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: { log: history } },
        { provide: StorageService, useValue: { presignedUrls: jest.fn().mockResolvedValue([]) } },
        { provide: AddonService, useValue: { hasAddon: jest.fn().mockResolvedValue(false) } },
        {
          provide: SystemConfigService,
          useValue: { get: none(), getAll: jest.fn().mockResolvedValue({}) },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(true) } },
        entitlementAuthorityFromEntitlements,
        { provide: FeatureOverrideService, useValue: { get: none() } },
        { provide: PlanCatalogService, useValue: { upgradeTargetForFlag: none() } },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: emit } },
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn().mockResolvedValue("on") },
        },
      ],
    }).compile();
    products = module.get(ProductsService);
    families = module.get(ProductFamiliesService);
  });

  beforeEach(async () => {
    const slug = assertTestTenant(`qa-w3994-${run}-${tenantIds.length}`, FILE);
    t = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(t);
    main = await mk("Acme Widget", { kind: "FAMILY" });
    mint = await variant("Mint");
    emit.mockClear();
    history.mockClear();
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.productUnit.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId, parentProductId: { not: null } } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch(() => {
        // Best-effort cleanup must never mask a test's own result.
      });
    }
    await prisma?.$disconnect();
  });

  const mk = (name: string, extra: object = {}) =>
    prisma.product.create({
      data: { tenantId: t, name, unit: "each", pricePerUnit: "40.00", ...extra },
    });
  const variant = (name: string) =>
    mk(name, {
      kind: "VARIANT",
      parentProductId: main.id,
      variantName: name,
      sku: `${name.toUpperCase()}-1`,
    });
  const read = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
  const table = (dto: object) =>
    tenantCtx.run(t, () => families.updateVariants(main.id, dto as never, null));
  const page = (id: string, dto: object) =>
    tenantCtx.run(t, () => products.update(id, dto as never, { packPrecondition: "internal" }));
  const LIME = { name: "Lime", sku: "LIME-1", pricePerUnit: "40.00" };
  const addedLime = () =>
    prisma.product.findMany({ where: { parentProductId: main.id, sku: "LIME-1" } });

  /** Until another connection really waits for a lock; never a guess at how long that takes. */
  const someoneWaits = async () => {
    for (let i = 0; i < 200; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const [{ n }] = await prisma.$queryRaw<[{ n: number }]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (n > 0) return;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("nobody waited: the two never met");
  };

  /** `first` stops with its first `lock` in hand until `second` waits for a lock, then both go on. */
  const meanwhile = async (
    lock: "lockProductRow" | "lockBarcodeCodes",
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) => {
    const real = catalogSync[lock] as (...args: unknown[]) => Promise<void>;
    let holds!: () => void;
    const held = new Promise<void>((resolve) => (holds = resolve));
    jest.spyOn(catalogSync, lock).mockImplementationOnce(async (...args: unknown[]) => {
      await real(...args);
      holds();
      await someoneWaits();
    });
    const one = first();
    await Promise.race([held, one]);
    return (await Promise.allSettled([one, second()])).map((r) =>
      r.status === "fulfilled" ? "saved" : (r.reason?.response ?? String(r.reason)),
    );
  };

  it("the table edits a variant whose page is saved: both are saved", async () => {
    const edit = () => table({ update: [{ id: mint.id, barcode: "0500" }] });
    const save = () => page(mint.id, { sku: "MINT-1", unitsPerBox: 12 });
    expect(await meanwhile("lockProductRow", edit, save)).toEqual(["saved", "saved"]);
    expect(await read(mint.id)).toMatchObject({ barcode: "0500", unitsPerBox: 12 });
  });

  it("a variant added while the main product's price changes takes the new price", async () => {
    const save = () => page(main.id, { pricePerUnit: "50.00" });
    const add = () => table({ add: [LIME] });
    expect(await meanwhile("lockProductRow", save, add)).toEqual(["saved", "saved"]);
    expect((await addedLime()).map((p) => Number(p.pricePerUnit))).toEqual([50]);
  });

  it("two tables saved at once, each with the other's rows: both are saved", async () => {
    const lemon = await variant("Lemon");
    const one = () =>
      table({
        update: [
          { id: mint.id, barcode: "0500" },
          { id: lemon.id, unitsPerBox: 6 },
        ],
      });
    const two = () =>
      table({
        update: [
          { id: lemon.id, barcode: "0400" },
          { id: mint.id, unitsPerBox: 12 },
        ],
      });
    expect(await meanwhile("lockProductRow", one, two)).toEqual(["saved", "saved"]);
    expect(await read(mint.id)).toMatchObject({ barcode: "0500", unitsPerBox: 12 });
    expect(await read(lemon.id)).toMatchObject({ barcode: "0400", unitsPerBox: 6 });
  });

  it("a code another product takes at that moment gives the message it gave before", async () => {
    const create = () =>
      tenantCtx.run(t, () =>
        products.create({ name: "Gadget", sku: "NEW-1", unit: "each", pricePerUnit: 1 } as never),
      );
    const edit = () => table({ update: [{ id: mint.id, sku: "NEW-1" }] });
    const [created, refused] = await meanwhile("lockBarcodeCodes", create, edit);
    expect(created).toBe("saved");
    expect(refused).toMatchObject({
      code: "FAMILY_ROWS_CONFLICT",
      rows: [expect.objectContaining({ row: 0, field: "sku" })],
    });
    expect(await read(mint.id)).toMatchObject({ sku: "MINT-1" });
  });

  it("the product page adds the same variant and waits for the family: the table runs again and names the row", async () => {
    const real = familyPrice.lockFamilyRow;
    let holds!: () => void;
    const held = new Promise<void>((resolve) => (holds = resolve));
    // the new product has the name's lock; it asks for the family only once the table, which has that, waits for the name
    jest.spyOn(familyPrice, "lockFamilyRow").mockImplementationOnce(async (...args) => {
      holds();
      await someoneWaits();
      await real(...args);
    });
    const dto = { name: "Lime", sku: "LIME-9", unit: "each", pricePerUnit: 1 };
    const create = tenantCtx.run(t, () =>
      products.create({ ...dto, parentProductId: main.id } as never, { reparentVia: "editor" }),
    );
    await Promise.race([held, create]);
    const [created, refused] = await Promise.allSettled([create, table({ add: [LIME] })]);
    expect(created).toMatchObject({ status: "fulfilled", value: { sku: "LIME-9" } });
    expect(refused).toMatchObject({
      reason: {
        response: { code: "FAMILY_ROWS_CONFLICT", rows: [expect.objectContaining({ row: 0 })] },
      },
    });
    expect(emit.mock.calls).toHaveLength(1); // the new product's own
  });

  describe("a code changes after the table read it and before it is locked", () => {
    /** Changes the variant's sku as each of the first `times` runs is about to lock; gives what every run locked. */
    const changing = (times: number, before?: (nth: number) => Promise<unknown>) => {
      const real = catalogSync.lockBarcodeCodes;
      const runs: string[][] = [];
      jest.spyOn(catalogSync, "lockBarcodeCodes").mockImplementation(async (tx, id, codes) => {
        const starts = codes.length > 1 && codes.some((c) => c?.startsWith("MINT-"));
        if (starts) {
          runs.push(codes as string[]);
          await before?.(runs.length);
          if (runs.length <= times) {
            await prisma.product.update({
              where: { id: mint.id },
              data: { sku: `MINT-${runs.length + 1}` },
            });
          }
        }
        return real(tx, id, codes);
      });
      return runs;
    };
    const both = () => table({ add: [LIME], update: [{ id: mint.id, barcode: "0500" }] });
    const assigned = () =>
      prisma.auditLog.count({
        where: { tenantId: t, action: AUDIT_ACTIONS.PRODUCT_FAMILY_ASSIGNED },
      });

    it("the save runs again from the beginning, and tells pages and history once", async () => {
      // the main product's price changes before the second run: what the first run read must not be used
      const runs = changing(1, async (nth) => {
        if (nth === 2) {
          await prisma.product.update({ where: { id: main.id }, data: { pricePerUnit: "50.00" } });
        }
      });
      await both();
      expect(runs.map((codes) => codes.includes("MINT-2"))).toEqual([false, true]);
      expect(await read(mint.id)).toMatchObject({ sku: "MINT-2", barcode: "0500" });
      expect((await addedLime()).map((p) => Number(p.pricePerUnit))).toEqual([50]);
      expect([emit.mock.calls.length, history.mock.calls.length]).toEqual([1, 1]);
      expect(await assigned()).toBe(1);
    });

    it("three times in a row: an edit is saved all the same, once", async () => {
      const runs = changing(3);
      await both();
      expect(runs).toHaveLength(3);
      expect(await read(mint.id)).toMatchObject({ sku: "MINT-4", barcode: "0500" });
      expect(await addedLime()).toHaveLength(1);
      expect([emit.mock.calls.length, history.mock.calls.length]).toEqual([1, 1]);
      expect(await assigned()).toBe(1);
    });

    it("three times in a row, for a switch-off: the message that exists, nothing saved and nobody told", async () => {
      const runs = changing(3);
      await expect(table({ add: [LIME], deactivate: [mint.id] })).rejects.toMatchObject({
        response: { code: "CODES_CHANGED" },
      });
      expect(runs).toHaveLength(3);
      expect(await read(mint.id)).toMatchObject({ sku: "MINT-4", isActive: true });
      expect(await addedLime()).toEqual([]);
      expect([emit.mock.calls.length, history.mock.calls.length]).toEqual([0, 0]);
      expect(await assigned()).toBe(0);
    });
  });
});
