/**
 * W-1954 A1b, real Postgres: `recentlyEnded` reads one business's ended overrides and no other's, and its filter agrees
 * with the rows' real columns. Oracles by hand: two businesses each with one override that ended 2 days ago and one
 * that ended 31 days ago; only the first of the asked business is listed.
 * Collected only by `jest.db.config.js`. SAFETY: throwaway `qa-rend-<run>-*` tenants approved by `assertTestTenant`;
 * afterAll deletes exactly what this run created.
 */
import { randomUUID } from "crypto";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { FeatureOverrideService } from "./feature-override.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "feature-override.recently-ended.db.spec.ts";
const DAY = 86_400_000;

describeDb("W-1954 A1b: recentlyEnded (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let svc: FeatureOverrideService;
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let seq = 0;

  async function tenant(): Promise<string> {
    const slug = assertTestTenant(`qa-rend-${run}-${++seq}`, SPEC);
    const row = await prisma.tenant.create({
      data: {
        slug,
        name: `Acme Ended Fixture ${seq} ${run}`,
        class: TenantClass.PRODUCTION,
        status: TenantStatus.ACTIVE,
      } as never,
    });
    tenantIds.push(row.id);
    return row.id;
  }

  const override = (
    tenantId: string,
    featureKey: string,
    ago: { expires?: number; revoked?: number },
    now: Date,
  ) =>
    prisma.tenantFeatureOverride.create({
      data: {
        tenantId,
        featureKey,
        effect: "GRANT",
        reason: `${SPEC} fixture`,
        expiresAt: ago.expires === undefined ? null : new Date(now.getTime() - ago.expires * DAY),
        revokedAt: ago.revoked === undefined ? null : new Date(now.getTime() - ago.revoked * DAY),
      } as never,
    });

  beforeAll(() => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    svc = new FeatureOverrideService(prisma as never);
  });

  afterAll(async () => {
    if (tenantIds.length) {
      await prisma.tenantFeatureOverride.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    }
    await prisma.$disconnect();
    await pool.end();
  });

  it("lists this business's override ended 2 days ago, not one ended 31 days ago, and nothing of another business", async () => {
    const now = new Date();
    const mine = await tenant();
    const other = await tenant();
    await override(mine, "ocr", { expires: 2, revoked: 2 }, now);
    await override(mine, "flag.reports", { expires: 31, revoked: 31 }, now);
    await override(other, "flag.estimates", { expires: 2, revoked: 2 }, now);

    const out = await svc.recentlyEnded(mine, now);
    expect(out.map((r) => [r.featureKey, r.how])).toEqual([["ocr", "expired"]]);
    expect((await svc.recentlyEnded(other, now)).map((r) => r.featureKey)).toEqual([
      "flag.estimates",
    ]);
  });

  it("a row cleared by a person 3 days ago is listed as cleared; a live row is not listed", async () => {
    const now = new Date();
    const t = await tenant();
    await override(t, "ocr", { revoked: 3 }, now);
    await override(t, "flag.reports", {}, now); // live, no end date
    const out = await svc.recentlyEnded(t, now);
    expect(out.map((r) => [r.featureKey, r.how])).toEqual([["ocr", "cleared"]]);
  });
});
