/**
 * W-930 slice 6, plan-w1504 R-1315 case 2 (real Postgres, throwaway `qa-*` tenants). Collected only by
 * `jest.db.config.js`; `requireLocalDatabaseUrl()` refuses any non-local host.
 *
 * T6 under real locks: a factor edit on a FAMILY anchored on its Case re-materializes the family's pack and, in mode on,
 * propagates it in the same transaction to every recipe without the override, with one audit row. In mode off the
 * family's own pack re-materializes and nothing else moves (the family save's "Off = nothing runs").
 *
 * The write path is injected complete (the flag every unit-anchored ladder needs); production keeps it false.
 */
import type { PriceAuthorityMode } from "@routeflow/pricing";
import { randomUUID } from "crypto";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { ProductUnitsService } from "./product-units.service";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

jest.mock("@routeflow/pricing", () => {
  const real = jest.requireActual("@routeflow/pricing");
  return {
    ...real,
    PACK_WRITE_PATH_COMPLETE: true,
    buildLadderView: (p: any, u: any, o: any = {}) =>
      real.buildLadderView(p, u, { writePathComplete: true, ...o }),
    materializePack: (v: any, r: any, o: any = {}) =>
      real.materializePack(v, r, { writePathComplete: true, ...o }),
  };
});

const FILE = "product-units.rematerialize.db.spec.ts";
const run = randomUUID().slice(0, 8);
let seq = 0;

describeDb("R-1315 case 2: a FAMILY unit edit under real locks", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let units: ProductUnitsService;
  let mode: PriceAuthorityMode = "on";
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    units = new ProductUnitsService(prisma, { getEffectiveMode: jest.fn(async () => mode) } as any);
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.recipe.deleteMany({ where: { tenantId } });
        await prisma.productTierUnit.deleteMany({ where: { tenantId } });
        await prisma.productUnit.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId, parentProductId: { not: null } } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.tenantUnit.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch(() => {
        // Best-effort cleanup must never mask a test's own result.
      });
    }
    await prisma?.$disconnect();
  });

  async function tenantOf(label: string): Promise<string> {
    seq += 1;
    const slug = assertTestTenant(`qa-unitremat-${run}-${seq}-${label}`, FILE);
    const tenant = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenant.id);
    return tenant.id;
  }

  const PRICE_COLUMNS = ["pricePerUnit", "priceTier2", "priceTier3", "priceTier4", "priceTier5"];
  const prices = async (id: string) => {
    const row: any = await prisma.product.findUniqueOrThrow({ where: { id } });
    return Object.fromEntries(PRICE_COLUMNS.map((k) => [k, Number(row[k])]));
  };

  /** A 24-piece FAMILY box whose order unit is a 6-piece Case at $12 ($48 box), with a recipe without the override, a
   * recipe with it and a variant, each at a stale $40. */
  async function familyWorld(label: string) {
    const tenantId = await tenantOf(label);
    const product = (name: string, data: Record<string, unknown>) =>
      prisma.product.create({
        data: {
          tenantId,
          name: `${name} ${run}`,
          sku: `UR-${randomUUID().slice(0, 8)}`,
          unit: "Box",
          unitsPerBox: 24,
          pricePerUnit: "40.00",
          ...data,
        } as any,
      });
    const family = await product("Family", { kind: "FAMILY", pricePerUnit: "48.00", packAuto: 31 });
    await prisma.productUnit.create({
      data: { tenantId, productId: family.id, label: "Piece", factorToBase: 1 } as any,
    });
    const caseUnit = await prisma.productUnit.create({
      data: {
        tenantId,
        productId: family.id,
        label: "Case",
        factorToBase: 6,
        price: "12.00",
      } as any,
    });
    await prisma.product.update({ where: { id: family.id }, data: { orderUnitRef: caseUnit.id } });
    const r1 = await product("Recipe plain", { kind: "RECIPE", familyPriceOverride: false });
    const r2 = await product("Recipe override", { kind: "RECIPE", familyPriceOverride: true });
    for (const r of [r1, r2]) {
      // eslint-disable-next-line no-await-in-loop
      await prisma.recipe.create({
        data: {
          tenantId,
          productId: r.id,
          familyProductId: family.id,
          version: 1,
          unitsPerPack: 2,
          status: "ACTIVE",
        } as any,
      });
    }
    const v1 = await product("Variant", { kind: "VARIANT", parentProductId: family.id });
    const edit = () =>
      tenantCtx.run(tenantId, () =>
        units.update(family.id, caseUnit.id, { factorToBase: 8 } as any),
      );
    const propagated = () =>
      prisma.auditLog.findMany({
        where: { tenantId, action: "PRODUCT_FAMILY_PRICE_PROPAGATED", entityId: family.id },
      });
    return { tenantId, family, r1, r2, v1, edit, propagated };
  }

  it("T6 (mode on): the family pack re-materializes and every non-override recipe takes it, with ONE audit row", async () => {
    mode = "on";
    const w = await familyWorld("on");
    const revBefore = (await prisma.product.findUniqueOrThrow({ where: { id: w.family.id } }))
      .priceRevision;
    const r2Before = await prices(w.r2.id);
    const v1Before = await prices(w.v1.id);
    await w.edit();
    const family = await prices(w.family.id);
    expect(family.pricePerUnit).toBe(36);
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: w.family.id } })).priceRevision,
    ).toBe(revBefore + 1);
    expect(await prices(w.r1.id)).toEqual(family);
    expect(await prices(w.r2.id)).toEqual(r2Before);
    expect(await prices(w.v1.id)).toEqual(v1Before);
    const audits = await w.propagated();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.meta).toEqual({ recipes: 1 });
  });

  it("T6-off (mode off): the family pack re-materializes; no recipe, override or variant moves; no audit row", async () => {
    mode = "off";
    const w = await familyWorld("off");
    const before = {
      r1: await prices(w.r1.id),
      r2: await prices(w.r2.id),
      v1: await prices(w.v1.id),
    };
    await w.edit();
    expect((await prices(w.family.id)).pricePerUnit).toBe(36);
    expect({
      r1: await prices(w.r1.id),
      r2: await prices(w.r2.id),
      v1: await prices(w.v1.id),
    }).toEqual(before);
    expect(await w.propagated()).toHaveLength(0);
  });
});
