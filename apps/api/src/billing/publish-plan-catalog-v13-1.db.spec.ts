/**
 * DB-lane spec for prisma/publish-plan-catalog-v13-1.ts's `publishV13_1(prisma, { apply })` (W-2255).
 * Pure data is covered without a DB by plan-catalog-v13-1.spec.ts.
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`), run via `npm run local:test:db`;
 * `requireLocalDatabaseUrl()` refuses any non-local host. Each test demotes whatever is PUBLISHED,
 * installs its own v13 fixture as the PUBLISHED version, and restores the original in a `finally`.
 * Every row a test creates is deleted in `afterAll`.
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { publishV13_1 } from "../../prisma/publish-plan-catalog-v13-1";
import { V13_1_STARTER_ADDED_FLAGS } from "../../prisma/plan-catalog-v13-1.definitions";
import { buildV13Rows } from "../../prisma/plan-catalog-v13.definitions";
import { V11_DEFINITIONS } from "../../prisma/plan-catalog-v11.definitions";
import { EntitlementsService } from "./entitlements.service";
import { FeatureOverrideService } from "./feature-override.service";
import { PlanCatalogService } from "./plan-catalog.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const WITH_CATALOG = {
  definitions: { orderBy: { sortOrder: "asc" } },
  addonSkus: { orderBy: { sortOrder: "asc" } },
} satisfies Prisma.PlanVersionInclude;

describeDb("publish-plan-catalog-v13-1 publishV13_1() (db)", () => {
  const prisma = new PrismaClient({
    adapter: new PrismaPg(new Pool({ connectionString: requireLocalDatabaseUrl() })),
  });
  const run = randomUUID().slice(0, 8);
  const versionIds: string[] = [];
  const tenantIds: string[] = [];
  let seq = 0;

  afterAll(async () => {
    if (tenantIds.length) {
      await prisma.tenantSubscription.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    }
    for (const id of versionIds) {
      await prisma.addonSku.deleteMany({ where: { planVersionId: id } });
      await prisma.planDefinition.deleteMany({ where: { planVersionId: id } });
      await prisma.planVersion.delete({ where: { id } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  /** Row-count snapshot of everything the publisher could write. */
  const counts = async () => ({
    versions: await prisma.planVersion.count(),
    defs: await prisma.planDefinition.count(),
    skus: await prisma.addonSku.count(),
    published: await prisma.planVersion.findMany({
      where: { status: "PUBLISHED" },
      select: { id: true },
    }),
  });

  /** Demote whatever is PUBLISHED, install a v13 fixture as PUBLISHED, run `fn`, restore. */
  async function withPublishedV13<T>(fn: (v13Id: string) => Promise<T>): Promise<T> {
    const toRestore = await prisma.planVersion.findMany({
      where: { status: "PUBLISHED" },
      select: { id: true, publishedAt: true, effectiveAt: true },
    });
    await prisma.planVersion.updateMany({
      where: { id: { in: toRestore.map((v) => v.id) } },
      data: { status: "SUPERSEDED" },
    });
    try {
      const { definitionRows, addonSkuRows } = buildV13Rows(null);
      const maxVer = await prisma.planVersion.aggregate({ _max: { version: true } });
      const v13 = await prisma.planVersion.create({
        data: {
          version: (maxVer._max.version ?? 0) + 1,
          status: "PUBLISHED",
          publishedAt: new Date(),
          effectiveAt: new Date(),
          notes: `v13 fixture, publish-plan-catalog-v13-1.db.spec.ts ${run}`,
          definitions: { create: definitionRows },
          addonSkus: { create: addonSkuRows },
        },
      });
      versionIds.push(v13.id);
      return await fn(v13.id);
    } finally {
      // Demote anything the test published, then restore the originals exactly.
      await prisma.planVersion.updateMany({
        where: { status: "PUBLISHED" },
        data: { status: "SUPERSEDED" },
      });
      for (const v of toRestore) {
        await prisma.planVersion.update({
          where: { id: v.id },
          data: { status: "PUBLISHED", publishedAt: v.publishedAt, effectiveAt: v.effectiveAt },
        });
      }
    }
  }

  /** Track every version a publish created so afterAll deletes it. */
  async function track(version: number) {
    const row = await prisma.planVersion.findUniqueOrThrow({ where: { version } });
    versionIds.push(row.id);
    return row.id;
  }

  /** A STARTER tenant pinned to a spec-owned v11-shaped version. */
  async function starterTenantOnV11(): Promise<string> {
    seq += 1;
    const starter = V11_DEFINITIONS.find((d) => d.planKey === "STARTER")!;
    const maxVer = await prisma.planVersion.aggregate({ _max: { version: true } });
    const v11 = await prisma.planVersion.create({
      data: {
        version: (maxVer._max.version ?? 0) + 1,
        status: "SUPERSEDED",
        notes: `v11 pin fixture, publish-plan-catalog-v13-1.db.spec.ts ${run}`,
        definitions: {
          create: [
            {
              planKey: "STARTER",
              name: starter.name,
              monthlyPrice: starter.monthlyPrice,
              isCustom: false,
              featureFlags: starter.featureFlags,
            },
          ],
        },
      },
    });
    versionIds.push(v11.id);
    const slug = assertTestTenant(
      `qa-w2255-${run}-${seq}`,
      "publish-plan-catalog-v13-1.db.spec.ts",
    );
    const t = await prisma.tenant.create({
      data: {
        slug,
        name: slug,
        class: TenantClass.PRODUCTION,
        status: TenantStatus.ACTIVE,
        planVersionId: v11.id,
      } as never,
    });
    tenantIds.push(t.id);
    await prisma.tenantSubscription.create({
      data: {
        tenantId: t.id,
        planKey: "STARTER",
        planVersionId: v11.id,
        stripeSubId: `sub_w2255_${run}_${seq}`,
        discount: 0,
      } as never,
    });
    return t.id;
  }

  it("without --apply nothing is written", async () => {
    await withPublishedV13(async (v13Id) => {
      const before = await counts();
      const result = await publishV13_1(prisma, { apply: false });
      expect(result.action).toBe("dry-run");
      expect(await counts()).toEqual(before);
      expect(before.published.map((p) => p.id)).toEqual([v13Id]);
      expect(await prisma.planVersion.count({ where: { status: "DRAFT" } })).toBe(0);
    });
  });

  it("publishes over v13: v13 SUPERSEDED, no tenant row changed", async () => {
    const tenantId = await starterTenantOnV11();
    const tenantBefore = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const subBefore = await prisma.tenantSubscription.findFirstOrThrow({ where: { tenantId } });
    await withPublishedV13(async (v13Id) => {
      const tenantsBefore = await prisma.tenant.findMany({
        select: { id: true, planVersionId: true },
        orderBy: { id: "asc" },
      });
      const result = await publishV13_1(prisma, { apply: true });
      expect(result.action).toBe("published");
      const newId = await track(result.version);
      expect((await prisma.planVersion.findUniqueOrThrow({ where: { id: v13Id } })).status).toBe(
        "SUPERSEDED",
      );
      const row = await prisma.planVersion.findUniqueOrThrow({
        where: { id: newId },
        include: WITH_CATALOG,
      });
      expect(row.status).toBe("PUBLISHED");
      const starter = row.definitions.find((d) => d.planKey === "STARTER")!;
      expect(starter.featureFlags).toEqual(expect.arrayContaining([...V13_1_STARTER_ADDED_FLAGS]));
      expect(row.definitions.find((d) => d.planKey === "GROWTH")!.featureFlags).toContain(
        "flag.import_integrations",
      );
      expect(
        await prisma.tenant.findMany({
          select: { id: true, planVersionId: true },
          orderBy: { id: "asc" },
        }),
      ).toEqual(tenantsBefore);
    });
    expect(await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } })).toEqual(
      tenantBefore,
    );
    expect(await prisma.tenantSubscription.findFirstOrThrow({ where: { tenantId } })).toEqual(
      subBefore,
    );
  });

  it("a STARTER tenant pinned to v11 resolves flag.analytics through EntitlementsService after publish", async () => {
    const tenantId = await starterTenantOnV11();
    await withPublishedV13(async () => {
      const mk = () =>
        new EntitlementsService(
          prisma as never,
          new PlanCatalogService(prisma as never),
          new FeatureOverrideService(prisma as never),
        );
      expect(await mk().hasFlag(tenantId, "flag.analytics")).toBe(false);
      const result = await publishV13_1(prisma, { apply: true });
      await track(result.version);
      const ent = await mk().resolve(tenantId);
      for (const f of V13_1_STARTER_ADDED_FLAGS) expect(ent.flags).toContain(f);
    });
  });

  it("re-run after publish is a noop", async () => {
    await withPublishedV13(async () => {
      const first = await publishV13_1(prisma, { apply: true });
      await track(first.version);
      const before = await counts();
      const second = await publishV13_1(prisma, { apply: true });
      expect(second).toEqual({ action: "noop", version: first.version });
      expect(await counts()).toEqual(before);
    });
  });

  it("refuses when the published version differs from v13 beyond STARTER/GROWTH flags", async () => {
    await withPublishedV13(async (v13Id) => {
      await prisma.planDefinition.updateMany({
        where: { planVersionId: v13Id, planKey: "SCALE" },
        data: { monthlyPrice: 1 },
      });
      const before = await counts();
      await expect(publishV13_1(prisma, { apply: true })).rejects.toThrow(
        /is not v13.*SCALE\.monthlyPrice/s,
      );
      expect(await counts()).toEqual(before);
    });
  });

  it("refuses, writing nothing, when the published STARTER flags were edited after v13", async () => {
    await withPublishedV13(async (v13Id) => {
      await prisma.planDefinition.updateMany({
        where: { planVersionId: v13Id, planKey: "STARTER" },
        data: { featureFlags: ["flag.edited_in_plans_editor"] },
      });
      const before = await counts();
      await expect(publishV13_1(prisma, { apply: true })).rejects.toThrow(
        /is not v13.*STARTER\.featureFlags/s,
      );
      expect(await counts()).toEqual(before);
    });
  });
});
