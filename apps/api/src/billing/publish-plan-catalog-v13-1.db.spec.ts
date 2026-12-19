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
import {
  V13_1_DEFINITIONS,
  V13_1_STARTER_ADDED_FLAGS,
  buildV11Rows,
  buildV13_1Rows,
} from "../../prisma/plan-catalog-v13-1.definitions";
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

  /** Demote whatever is PUBLISHED, install `rows` as PUBLISHED, run `fn`, restore. */
  async function withPublished<T>(
    rows: Pick<ReturnType<typeof buildV13Rows>, "definitionRows" | "addonSkuRows">,
    label: string,
    fn: (v13Id: string) => Promise<T>,
  ): Promise<T> {
    const toRestore = await prisma.planVersion.findMany({
      where: { status: "PUBLISHED" },
      select: { id: true, publishedAt: true, effectiveAt: true },
    });
    await prisma.planVersion.updateMany({
      where: { id: { in: toRestore.map((v) => v.id) } },
      data: { status: "SUPERSEDED" },
    });
    try {
      const { definitionRows, addonSkuRows } = rows;
      const maxVer = await prisma.planVersion.aggregate({ _max: { version: true } });
      const v13 = await prisma.planVersion.create({
        data: {
          version: (maxVer._max.version ?? 0) + 1,
          status: "PUBLISHED",
          publishedAt: new Date(),
          effectiveAt: new Date(),
          notes: `${label} fixture, publish-plan-catalog-v13-1.db.spec.ts ${run}`,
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

  const withPublishedV13 = <T>(fn: (id: string) => Promise<T>) =>
    withPublished(buildV13Rows(null), "v13", fn);
  /** What prod serves: v11 exactly (no LITE), rows as publish-plan-catalog-v11.ts wrote them. */
  const withPublishedV11 = <T>(fn: (id: string) => Promise<T>) =>
    withPublished(buildV11Rows(), "v11", fn);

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

  describe("over an exact v11 base (what prod serves, W-2357)", () => {
    /** Run `fn` with console.log captured; returns the logged lines. */
    async function logged(fn: () => Promise<unknown>): Promise<string[]> {
      const spy = jest.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        await fn();
        return spy.mock.calls.map((c) => String(c[0]));
      } finally {
        spy.mockRestore();
      }
    }

    it("over an exact v11 base: dry run accepts and writes nothing", async () => {
      await withPublishedV11(async (v11Id) => {
        const before = await counts();
        const lines = await logged(async () => {
          expect((await publishV13_1(prisma, { apply: false })).action).toBe("dry-run");
        });
        expect(await counts()).toEqual(before);
        expect(before.published.map((p) => p.id)).toEqual([v11Id]);
        expect(lines.join("\n")).toMatch(/over PUBLISHED v\d+ \(base v11, marked SUPERSEDED\)/);
        expect(await prisma.planVersion.count({ where: { status: "DRAFT" } })).toBe(0);
      });
    });

    it("over an exact v11 base with --apply: published rows equal V13_1 rows, v11 SUPERSEDED, no tenant row changed", async () => {
      const tenantId = await starterTenantOnV11();
      const tenantBefore = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
      const subBefore = await prisma.tenantSubscription.findFirstOrThrow({ where: { tenantId } });
      await withPublishedV11(async (v11Id) => {
        const tenantsBefore = await prisma.tenant.findMany({
          select: { id: true, planVersionId: true },
          orderBy: { id: "asc" },
        });
        const result = await publishV13_1(prisma, { apply: true });
        expect(result.action).toBe("published");
        const newId = await track(result.version);
        expect((await prisma.planVersion.findUniqueOrThrow({ where: { id: v11Id } })).status).toBe(
          "SUPERSEDED",
        );
        const row = await prisma.planVersion.findUniqueOrThrow({
          where: { id: newId },
          include: WITH_CATALOG,
        });
        expect(row.status).toBe("PUBLISHED");
        const want = buildV13_1Rows(null);
        expect(row.definitions.map((d) => d.planKey).sort()).toEqual(
          V13_1_DEFINITIONS.map((d) => d.planKey).sort(),
        );
        for (const w of want.definitionRows) {
          const got = row.definitions.find((d) => d.planKey === w.planKey)!;
          expect(got.name).toBe(w.name);
          expect(got.monthlyPrice == null ? null : Number(got.monthlyPrice)).toBe(w.monthlyPrice);
          expect(got.annualPrice == null ? null : Number(got.annualPrice)).toBe(w.annualPrice);
          expect(got.customersIncluded).toBe(w.customersIncluded);
          expect(got.sortOrder).toBe(w.sortOrder);
          expect([...got.featureFlags].sort()).toEqual([...(w.featureFlags as string[])].sort());
        }
        expect(row.addonSkus.map((s) => s.sku).sort()).toEqual(
          want.addonSkuRows.map((s) => s.sku as string).sort(),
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

    it("rerun after the v11-base publish is a noop", async () => {
      await withPublishedV11(async () => {
        const first = await publishV13_1(prisma, { apply: true });
        await track(first.version);
        const before = await counts();
        const lines = await logged(async () => {
          expect(await publishV13_1(prisma, { apply: false })).toEqual({
            action: "noop",
            version: first.version,
          });
        });
        expect(lines.join("\n")).toMatch(/already published/);
        expect(await counts()).toEqual(before);
      });
    });

    it("v11 base with STARTER.customersIncluded edited to 150: dry run AND --apply refuse, PlanVersion count unchanged", async () => {
      await withPublishedV11(async (v11Id) => {
        await prisma.planDefinition.updateMany({
          where: { planVersionId: v11Id, planKey: "STARTER" },
          data: { customersIncluded: 150 },
        });
        const before = await counts();
        for (const apply of [false, true]) {
          await expect(publishV13_1(prisma, { apply })).rejects.toThrow(
            /not v13 and not v11.*against v11:.*STARTER\.customersIncluded/s,
          );
        }
        expect(await counts()).toEqual(before);
      });
    });

    it("v11 base with STARTER.annualPrice differing: refuses", async () => {
      await withPublishedV11(async (v11Id) => {
        await prisma.planDefinition.updateMany({
          where: { planVersionId: v11Id, planKey: "STARTER" },
          data: { annualPrice: 1 },
        });
        const before = await counts();
        await expect(publishV13_1(prisma, { apply: true })).rejects.toThrow(/STARTER\.annualPrice/);
        expect(await counts()).toEqual(before);
      });
    });

    it("v11 base carrying an extra flag on GROWTH (equal-set rule): refuses", async () => {
      await withPublishedV11(async (v11Id) => {
        const growth = await prisma.planDefinition.findFirstOrThrow({
          where: { planVersionId: v11Id, planKey: "GROWTH" },
        });
        await prisma.planDefinition.update({
          where: { id: growth.id },
          data: { featureFlags: [...growth.featureFlags, "flag.extra_in_plans_editor"] },
        });
        const before = await counts();
        await expect(publishV13_1(prisma, { apply: true })).rejects.toThrow(/GROWTH\.featureFlags/);
        expect(await counts()).toEqual(before);
      });
    });

    it("dry run prints LITE census counts split test/other and no slug", async () => {
      const census = async () => {
        const out = (await logged(() => publishV13_1(prisma, { apply: false }))).join("\n");
        const n = (label: string) => Number(new RegExp(`${label}: (\\d+)`).exec(out)![1]);
        return {
          out,
          test: n("LITE tenants \\(test\\)"),
          other: n("LITE tenants \\(other\\)"),
          paying: n("paying on LITE \\(other\\)"),
        };
      };
      await withPublishedV11(async () => {
        const base = await census();
        const testSlug = assertTestTenant(
          `qa-w2357-${run}`,
          "publish-plan-catalog-v13-1.db.spec.ts",
        );
        const otherSlug = `acme-w2357-${run}`;
        const mk = (slug: string, status: TenantStatus, plan: "LITE" | "STARTER") =>
          prisma.tenant.create({
            data: { slug, name: slug, class: TenantClass.PRODUCTION, status, plan } as never,
          });
        const tTest = await mk(testSlug, TenantStatus.ACTIVE, "LITE");
        const tPaying = await mk(otherSlug, TenantStatus.ACTIVE, "LITE");
        const tTrial = await mk(`${otherSlug}-b`, TenantStatus.TRIAL, "STARTER");
        // LITE only through the subscription's planKey (Tenant.plan is the legacy shadow).
        await prisma.tenantSubscription.create({
          data: { tenantId: tTrial.id, planKey: "LITE", discount: 0 } as never,
        });
        tenantIds.push(tTest.id, tPaying.id, tTrial.id);
        const after = await census();
        expect(after.test).toBe(base.test + 1);
        expect(after.other).toBe(base.other + 2);
        expect(after.paying).toBe(base.paying + 1);
        expect(after.out).not.toContain(testSlug);
        expect(after.out).not.toContain(otherSlug);
      });
    });
  });
});
