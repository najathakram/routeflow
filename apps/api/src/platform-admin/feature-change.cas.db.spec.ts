/**
 * W-1954 A1 (red-team 8.2), real Postgres: the compare-and-set hash covers saved config modes, not only overrides.
 *
 * Two admins open the same business, both preview at hash H. A saves a mode (a `TenantFeatureConfig` row); B then
 * saves at the stale H. B's save must be refused STALE (409 FEATURE_INPUTS_CHANGED) and write nothing. Before, the
 * hash read plan, version, add-ons and overrides only, so B's save passed and silently won over A's mode.
 *
 * Oracles are worked by hand: a fresh STARTER business has no override rows and no mode rows.
 * Collected only by `jest.db.config.js`. SAFETY: throwaway `qa-fcas-<run>-*` tenants approved by `assertTestTenant`;
 * afterAll deletes exactly what this run created.
 */
import { randomUUID } from "crypto";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { dropPublishedCatalog, ensurePublishedCatalog } from "../testing/ensure-published-catalog";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { EntitlementsModeService } from "../billing/entitlements-mode.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureDiffService } from "../billing/feature-diff.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { FeatureResolverService } from "../billing/feature-resolver.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { FeatureChangeService } from "./feature-change.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "feature-change.cas.db.spec.ts";
const OVERRIDE_KEY = "ocr"; // overridable, no requires
const MODE_KEY = "orders_inline_returns"; // a config feature

describeDb("W-1954 A1: the change-set hash covers config modes (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let svc: FeatureChangeService;
  let versionId: string;
  let createdVersionId: string | undefined;
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const actor = randomUUID();
  let seq = 0;

  async function tenant(): Promise<string> {
    const slug = assertTestTenant(`qa-fcas-${run}-${++seq}`, SPEC);
    const row = await prisma.tenant.create({
      data: {
        slug,
        name: `Acme Cas Fixture ${seq} ${run}`,
        class: TenantClass.PRODUCTION,
        status: TenantStatus.ACTIVE,
        planVersionId: versionId,
      } as never,
    });
    tenantIds.push(row.id);
    await prisma.tenantSubscription.create({
      data: {
        tenantId: row.id,
        planKey: "STARTER",
        planVersionId: versionId,
        discount: 0,
      } as never,
    });
    return row.id;
  }

  const save = (t: string, expected: string) =>
    svc.apply(t, actor, {
      expected,
      reason: `${SPEC} fixture`,
      changes: [{ key: OVERRIDE_KEY, action: "GRANT", expiresAt: null }],
    } as never);
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
      return "ok";
    } catch (e) {
      const body = (e as { getResponse?: () => unknown }).getResponse?.() as { code?: string };
      return body?.code ?? String((e as Error).message);
    }
  };
  const bodyOf = async (p: Promise<unknown>) => {
    try {
      await p;
      return null;
    } catch (e) {
      return (e as { getResponse: () => Record<string, unknown> }).getResponse();
    }
  };
  const writeMode = (t: string, mode: string, settings?: object) =>
    prisma.tenantFeatureConfig.upsert({
      where: { tenantId_featureKey: { tenantId: t, featureKey: MODE_KEY } },
      create: {
        tenantId: t,
        featureKey: MODE_KEY,
        mode,
        reason: `${SPEC} fixture`,
        settings,
      } as never,
      update: { mode, settings } as never,
    });

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    createdVersionId = await ensurePublishedCatalog(
      prisma,
      { plans: [{ planKey: "STARTER", name: "Starter", monthlyPrice: 99 }], addons: [] },
      SPEC,
    );
    versionId = (await prisma.planVersion.findFirstOrThrow({ where: { status: "PUBLISHED" } })).id;
    const catalog = new PlanCatalogService(prisma as never);
    const overrides = new FeatureOverrideService(prisma as never);
    const entitlements = new EntitlementsService(prisma as never, catalog, overrides);
    const resolver = new FeatureResolverService(entitlements, overrides, catalog, prisma as never);
    const authority = new EntitlementAuthority(
      entitlements,
      overrides,
      resolver,
      new EntitlementsModeService(prisma as never),
      new FeatureDiffService(prisma as never),
      prisma as never,
    );
    svc = new FeatureChangeService(prisma as never, overrides, authority);
  });

  afterAll(async () => {
    if (tenantIds.length) {
      await prisma.auditLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenantFeatureOverride.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenantFeatureConfig.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenantSubscription.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    }
    if (createdVersionId) await dropPublishedCatalog(prisma, createdVersionId);
    await prisma.$disconnect();
    await pool.end();
  });

  it("A and B preview at H; A saves a mode change; B's override change set at H is refused STALE", async () => {
    const t = await tenant();
    const h = await svc.inputsHash(t); // both admins preview here
    await writeMode(t, "standard"); // A's mode save lands
    expect(await svc.inputsHash(t)).not.toBe(h);
    expect(await codeOf(save(t, h))).toBe(API_ERROR_CODES.FEATURE_INPUTS_CHANGED);
    expect(await prisma.tenantFeatureOverride.count({ where: { tenantId: t } })).toBe(0);
  });

  it("a 409 caused by an expiry names the expiry, not a person", async () => {
    const t = await tenant();
    const dated = await svc.apply(t, actor, {
      expected: await svc.inputsHash(t),
      reason: `${SPEC} fixture`,
      changes: [
        {
          key: OVERRIDE_KEY,
          action: "GRANT",
          expiresAt: new Date(Date.now() + 1200).toISOString(),
        },
      ],
    } as never);
    const h = dated.hashAfter; // the page reads here, the grant is live
    await new Promise((r) => setTimeout(r, 1600)); // its end date passes while the page is open; no row is written
    const body = await bodyOf(save(t, h));
    expect(body).toMatchObject({
      code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED,
      cause: "EXPIRED",
      expiredKeys: [OVERRIDE_KEY],
    });
  });

  // R-3198: ended rows older than the page's read are never part of the answer, however many there are.
  const oldEnded = (t: string, n: number) =>
    prisma.tenantFeatureOverride.createMany({
      data: Array.from({ length: n }, (_, i) => {
        const end = new Date(Date.now() - (10 + i) * 86_400_000);
        return {
          tenantId: t,
          featureKey: OVERRIDE_KEY,
          effect: "GRANT",
          kind: "COMP",
          reason: `${SPEC} fixture`,
          expiresAt: end,
          revokedAt: end, // closed by the expiry job at its date
        };
      }) as never,
    });

  it("a 409 caused by an expiry names it even when the business has 12 old ended rows", async () => {
    const t = await tenant();
    await oldEnded(t, 12);
    const dated = await svc.apply(t, actor, {
      expected: await svc.inputsHash(t),
      reason: `${SPEC} fixture`,
      changes: [
        {
          key: OVERRIDE_KEY,
          action: "GRANT",
          expiresAt: new Date(Date.now() + 1200).toISOString(),
        },
      ],
    } as never);
    await new Promise((r) => setTimeout(r, 1600));
    expect(await bodyOf(save(t, dated.hashAfter))).toMatchObject({
      cause: "EXPIRED",
      expiredKeys: [OVERRIDE_KEY],
    });
  });

  it("an expiry the job closes late (after the page read, before the save) still reports EXPIRED", async () => {
    const t = await tenant();
    await oldEnded(t, 3);
    const dated = await svc.apply(t, actor, {
      expected: await svc.inputsHash(t),
      reason: `${SPEC} fixture`,
      changes: [
        {
          key: OVERRIDE_KEY,
          action: "GRANT",
          expiresAt: new Date(Date.now() + 1200).toISOString(),
        },
      ],
    } as never);
    await new Promise((r) => setTimeout(r, 1600));
    // the expiry job's close: revokedAt after the end date, expiresAt untouched
    await prisma.tenantFeatureOverride.updateMany({
      where: { tenantId: t, featureKey: OVERRIDE_KEY, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    expect(await bodyOf(save(t, dated.hashAfter))).toMatchObject({
      cause: "EXPIRED",
      expiredKeys: [OVERRIDE_KEY],
    });
  });

  it("a 409 caused by another save does not claim an expiry", async () => {
    const t = await tenant();
    const h = await svc.inputsHash(t);
    await writeMode(t, "standard");
    const body = await bodyOf(save(t, h));
    expect(body).toMatchObject({ code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED, cause: "CHANGED" });
    expect(body).not.toHaveProperty("expiredKeys");
  });

  it("A and B preview at H; A saves a mode change; B's mode save with a stale hash is refused STALE", async () => {
    const t = await tenant();
    const h = await svc.inputsHash(t);
    await writeMode(t, "standard"); // A's mode save lands
    expect(await codeOf(svc.assertFresh(t, h))).toBe(API_ERROR_CODES.FEATURE_INPUTS_CHANGED);
    expect(await codeOf(svc.assertFresh(t, await svc.inputsHash(t)))).toBe("ok");
    expect(await codeOf(svc.assertFresh(t, undefined))).toBe("ok"); // no expected: unchanged
  });

  it("a mode's settings change moves the hash, and a plain read does not", async () => {
    const t = await tenant();
    await writeMode(t, "standard", { soldWindowDays: "30" });
    const h = await svc.inputsHash(t);
    expect(await svc.inputsHash(t)).toBe(h);
    await writeMode(t, "standard", { soldWindowDays: "60" });
    expect(await svc.inputsHash(t)).not.toBe(h);
  });

  it("guard: a save at the current hash still passes when a mode row exists", async () => {
    const t = await tenant();
    await writeMode(t, "standard");
    const h = await svc.inputsHash(t);
    expect(await codeOf(save(t, h))).toBe("ok");
  });
});
