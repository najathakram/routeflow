/**
 * FG-1 WP1 / T10 (R10) — the read-only entitlement sweep, real Postgres, real collaborators.
 *
 * `GET /platform-admin/entitlements/sweep` returns, per tenant, a hashed id, the class, an
 * `inputsHash` and per gated registry key the bits old / effective / strict / clientAddon /
 * clientFlag. The expected bits below are worked by hand from the plan fixtures (the oracle), not
 * read back from the code under test:
 *   - STARTER, no rows: the plan carries no flag. `ocr` and `flag.reports` are DARK gates, so the
 *     old path allows them as a courtesy and so does the resolver (WP2): effective true, strict
 *     false (the owner's rule with no courtesy), courtesy true; `tobacco_dealer` is enforced, all
 *     false. `flag.credit_limits` runs the real credit check for everyone while the switch is not
 *     "on" (SA-1099 §2): old true, effective true, strict false, courtesy true.
 *   - GROWTH carrying flag.reports + flag.credit_limits, plus an active tobacco_dealer row: all true.
 *   - LITE (always enforced) with a GRANT override on tobacco_dealer: that key true everywhere,
 *     `ocr` and `flag.reports` false (no courtesy for an always-enforced plan).
 *   - GROWTH with an active `ocr` row and a DENY override on it: old false, effective false.
 * SA-1100 §3: every row carries `courtesy` (the served answer came from the courtesy allow): true for
 * the STARTER gaps above, false when the plan, an add-on row or an override is the source.
 * Output safety: the body names no tenant name, slug or raw id. Only super admin may call it.
 *
 * Collected only by `jest.db.config.js`. SAFETY: throwaway `qa-sweep-<run>-*` tenants approved by
 * `assertTestTenant`; afterAll deletes exactly what this run created.
 */
import { randomUUID } from "crypto";
import request from "supertest";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { dropPublishedCatalog, ensurePublishedCatalog } from "../testing/ensure-published-catalog";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { EntitlementSweepController } from "./entitlement-sweep.controller";
import { EntitlementSweepService, hashTenantId } from "../billing/entitlement-sweep.service";
import { AddonAccessService } from "../billing/addon-access";
import { AddonService } from "../billing/addon.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { EntitlementsModeService } from "../billing/entitlements-mode.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureDiffService } from "../billing/feature-diff.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { FeatureResolverService } from "../billing/feature-resolver.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "entitlement-sweep.controller.db.spec.ts";
const SWITCH = "PLAN_FLAG_ENFORCEMENT";
/** The sweep's page cap (entitlement-sweep.service.ts MAX_LIMIT). */
const SWEEP_PAGE_MAX = 100;

type Bits = Record<string, boolean | null>;

describeDb("FG-1 WP1: entitlement sweep endpoint (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let app: INestApplication;
  let createdVersionId: string | undefined;
  let growthVersionId: string;
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const names: string[] = [];
  const slugs: string[] = [];
  const t = {} as Record<"starter" | "growth" | "lite" | "deny", string>;
  const savedSwitch = process.env[SWITCH];

  async function tenant(
    label: string,
    planKey: string,
    versionId: string,
    id?: string,
  ): Promise<string> {
    const slug = assertTestTenant(`qa-sweep-${run}-${label}`, SPEC);
    const name = `Acme Sweep Fixture ${label} ${run}`;
    const row = await prisma.tenant.create({
      data: {
        ...(id ? { id } : {}),
        slug,
        name,
        class: TenantClass.PRODUCTION,
        status: TenantStatus.ACTIVE,
        planVersionId: versionId,
      } as never,
    });
    tenantIds.push(row.id);
    names.push(name);
    slugs.push(slug);
    await prisma.tenantSubscription.create({
      data: { tenantId: row.id, planKey, planVersionId: versionId, discount: 0 } as never,
    });
    return row.id;
  }

  const bitsFor = (body: any, tenantId: string, key: string): Bits | undefined =>
    body.tenants.find((x: any) => x.id === hashTenantId(tenantId))?.keys?.[key];
  const sweepPage = async (qs = "", role = "SUPER_ADMIN") =>
    request(app.getHttpServer())
      .get(`/platform-admin/entitlements/sweep${qs}`)
      .set("x-test-role", role);
  /**
   * Every page, through the cursor: the first page's header (mode, planFlagEnforcement) with all pages' tenants merged.
   * A fixture can sit on any page (see the fillers in beforeAll), so a bits check never reads one page alone.
   */
  const sweepAllPages = async () => {
    const first = await sweepPage(`?limit=${SWEEP_PAGE_MAX}`);
    expect(first.status).toBe(200);
    const tenants = [...first.body.tenants];
    let cursor: string | null = first.body.nextCursor;
    while (cursor) {
      const res: request.Response = await sweepPage(
        `?limit=${SWEEP_PAGE_MAX}&cursor=${encodeURIComponent(cursor)}`,
      );
      expect(res.status).toBe(200);
      tenants.push(...res.body.tenants);
      cursor = res.body.nextCursor;
    }
    return { ...first.body, tenants };
  };

  let sweepSvc: EntitlementSweepService;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);

    createdVersionId = await ensurePublishedCatalog(
      prisma,
      {
        plans: [
          { planKey: "LITE", name: "Lite", monthlyPrice: 0 },
          { planKey: "STARTER", name: "Starter", monthlyPrice: 99 },
          { planKey: "GROWTH", name: "Growth", monthlyPrice: 249 },
        ],
        addons: [],
      },
      SPEC,
    );
    // A catalog seeded elsewhere would forward-merge its own flags into our pinned plans.
    const published = await prisma.planVersion.findFirstOrThrow({
      where: { status: "PUBLISHED" },
      include: { definitions: true },
    });
    for (const d of published.definitions.filter((x) => ["LITE", "STARTER"].includes(x.planKey))) {
      expect(d.featureFlags).not.toEqual(
        expect.arrayContaining(["flag.reports", "flag.credit_limits"]),
      );
    }
    const version = 1_900_000_000 + Math.floor(Math.random() * 99_999_999);
    growthVersionId = (
      await prisma.planVersion.create({
        data: {
          version,
          notes: `${SPEC} (spec-owned, deleted in afterAll)`,
          definitions: {
            create: [
              {
                planKey: "GROWTH",
                name: "Growth",
                monthlyPrice: 249,
                isCustom: false,
                featureFlags: ["flag.reports", "flag.credit_limits"],
              },
            ],
          },
        },
      })
    ).id;

    // The sweep pages tenants by id (MAX_LIMIT 100), and a shared database holds other specs' tenants, so a fixture
    // can sit on any page. Seed a full page of fillers whose ids sort first: the fixtures are then never on page 1,
    // every run, and a test that reads one page instead of walking them goes red here, not as a CI flake.
    for (let i = 0; i < SWEEP_PAGE_MAX; i++) {
      const id = `00000000-0000-4000-8000-${run}${i.toString(16).padStart(4, "0")}`;
      await tenant(`fill${i}`, "STARTER", published.id, id);
    }
    t.starter = await tenant("starter", "STARTER", published.id);
    t.growth = await tenant("growth", "GROWTH", growthVersionId);
    t.lite = await tenant("lite", "LITE", published.id);
    t.deny = await tenant("deny", "GROWTH", growthVersionId);

    await prisma.tenantAddon.create({
      data: { tenantId: t.growth, addonKey: "tobacco_dealer", quantity: 1, active: true },
    });
    await prisma.tenantAddon.create({
      data: { tenantId: t.deny, addonKey: "ocr", quantity: 1, active: true },
    });
    const override = (tenantId: string, featureKey: string, effect: "GRANT" | "DENY") =>
      prisma.tenantFeatureOverride.create({
        data: { tenantId, featureKey, effect, reason: `${SPEC} fixture` } as never,
      });
    await override(t.lite, "tobacco_dealer", "GRANT");
    await override(t.deny, "ocr", "DENY");

    const catalog = new PlanCatalogService(prisma as never);
    const overrides = new FeatureOverrideService(prisma as never);
    const entitlements = new EntitlementsService(prisma as never, catalog, overrides);
    const resolver = new FeatureResolverService(entitlements, overrides, catalog, prisma as never);
    const mode = new EntitlementsModeService(prisma as never);
    const authority = new EntitlementAuthority(
      entitlements,
      overrides,
      resolver,
      mode,
      new FeatureDiffService(prisma as never),
      prisma as never,
    );
    const addons = new AddonService(
      prisma as never,
      {} as never,
      entitlements,
      catalog,
      resolver,
      authority,
      { emit: jest.fn() } as never,
      overrides,
    );
    const sweep = new EntitlementSweepService(
      prisma as never,
      entitlements,
      overrides,
      resolver,
      authority,
      mode,
      addons,
      new AddonAccessService(addons, entitlements, overrides),
    );

    sweepSvc = sweep;
    const moduleRef = await Test.createTestingModule({
      controllers: [EntitlementSweepController],
      providers: [{ provide: EntitlementSweepService, useValue: sweep }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          const role = req.headers["x-test-role"];
          if (!role) return false; // unauthenticated
          req.user = { tenantId: null, role };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    await listenOnLoopback(app);
  }, 60_000);

  beforeEach(() => {
    delete process.env[SWITCH];
  });

  afterAll(async () => {
    if (savedSwitch === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = savedSwitch;
    await app?.close();
    if (tenantIds.length) {
      await prisma.tenantFeatureOverride.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenantAddon.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenantSubscription.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    }
    if (growthVersionId) {
      await prisma.planDefinition.deleteMany({ where: { planVersionId: growthVersionId } });
      await prisma.planVersion.deleteMany({ where: { id: growthVersionId } });
    }
    await dropPublishedCatalog(prisma, createdVersionId);
    await prisma?.$disconnect();
    await pool?.end();
  });

  it("super admin: the bits are right for a few keys per plan, switch unset", async () => {
    const body = await sweepAllPages();
    const expectBits = (tenantId: string, key: string, want: Partial<Bits>) =>
      expect({ key, ...bitsFor(body, tenantId, key) }).toMatchObject({ key, ...want });

    // STARTER, no rows
    expectBits(t.starter, "tobacco_dealer", {
      old: false,
      effective: false,
      clientAddon: false,
      courtesy: false,
    });
    // WP2 courtesy rule (feature-resolver.service.ts resolveOneKey): a dark gate the plan lacks is served by courtesy,
    // so `effective` is true while the owner's rule (`strict`) is false. The sweep reports both.
    expectBits(t.starter, "ocr", {
      old: true,
      effective: true,
      strict: false,
      clientAddon: false,
      courtesy: true,
    });
    expectBits(t.starter, "flag.reports", {
      old: true,
      effective: true,
      strict: false,
      courtesy: true,
    });
    // SA-1099 §2: the credit check runs for a Starter while the switch is not on (courtesy, same WP2 rule)
    expectBits(t.starter, "flag.credit_limits", {
      old: true,
      effective: true,
      strict: false,
      courtesy: true,
    });
    // GROWTH carrying the flags, tobacco_dealer row active
    // strict TRUE is asserted where the owner's rule itself holds (a constant false would pass every strict:false row)
    expectBits(t.growth, "tobacco_dealer", {
      old: true,
      effective: true,
      strict: true,
      clientAddon: true,
      courtesy: false,
    });
    expectBits(t.growth, "flag.reports", {
      old: true,
      effective: true,
      strict: true,
      courtesy: false,
    });
    // courtesy follows the switch, not the plan: the check runs for everyone while it is not "on"
    expectBits(t.growth, "flag.credit_limits", { old: true, effective: true, courtesy: true });
    // LITE (always enforced) + GRANT on tobacco_dealer
    expectBits(t.lite, "tobacco_dealer", {
      old: true,
      effective: true,
      strict: true,
      clientAddon: true,
    });
    expectBits(t.lite, "ocr", {
      old: false,
      effective: false,
      clientAddon: false,
      courtesy: false,
    });
    expectBits(t.lite, "flag.reports", { old: false, effective: false, courtesy: false });
    // GROWTH, ocr row active but DENY override
    expectBits(t.deny, "ocr", {
      old: false,
      effective: false,
      clientAddon: false,
      courtesy: false,
    });
    // strict is a bit on every gated key (WP2 makes it differ from effective)
    expect(typeof bitsFor(body, t.growth, "ocr")?.strict).toBe("boolean");

    const row = body.tenants.find((x: any) => x.id === hashTenantId(t.lite));
    expect(row.class).toBe("PRODUCTION");
    expect(row.inputsHash).toMatch(/^[0-9a-f]{16,}$/);
    // one row per distinct multi-key @RequireAddon set
    expect(Object.keys(row.sets).sort()).toEqual([
      "order_delivery|developer_mode",
      "recurring_routes|order_delivery|developer_mode",
    ]);
  }, 60_000);

  it("switch 'on': a Starter without the flag is no longer checked, and the page says so", async () => {
    process.env[SWITCH] = "on";
    const body = await sweepAllPages();
    expect(body.planFlagEnforcement).toBe("on");
    expect(bitsFor(body, t.starter, "flag.credit_limits")?.old).toBe(false);
    expect(bitsFor(body, t.growth, "flag.credit_limits")?.old).toBe(true);
    // switch on: the credit row is no longer courtesy (the flag decides)
    expect(bitsFor(body, t.starter, "flag.credit_limits")?.courtesy).toBe(false);
    expect(bitsFor(body, t.growth, "flag.credit_limits")?.courtesy).toBe(false);
  }, 60_000);

  it("the first page carries mode + planFlagEnforcement and no other env; later pages omit them", async () => {
    const first = await sweepPage("?limit=1");
    expect(first.status).toBe(200);
    expect(Object.keys(first.body).sort()).toEqual([
      "mode",
      "nextCursor",
      "planFlagEnforcement",
      "tenants",
    ]);
    expect(first.body.mode).toBe("shadow");
    expect(first.body.planFlagEnforcement).toBe("off");
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await sweepPage(`?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    expect(second.status).toBe(200);
    expect(second.body.mode).toBeUndefined();
    expect(second.body.planFlagEnforcement).toBeUndefined();
    expect(Object.keys(second.body).sort()).toEqual(["nextCursor", "tenants"]);
  }, 60_000);

  it("no business name, slug or raw id anywhere in the body (including the cursor)", async () => {
    const all: string[] = [];
    let cursor: string | null = null;
    do {
      const res: request.Response = await sweepPage(
        `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      expect(res.status).toBe(200);
      all.push(res.text);
      cursor = res.body.nextCursor;
    } while (cursor);
    const text = all.join("\n");
    for (const needle of [...names, ...slugs, ...tenantIds]) expect(text).not.toContain(needle);
    for (const id of tenantIds) expect(text).toContain(hashTenantId(id));
    for (const id of tenantIds) expect(hashTenantId(id)).not.toBe(id);
  }, 60_000);

  it("cursor paging walks every tenant exactly once", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: request.Response = await sweepPage(
        `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      expect(res.status).toBe(200);
      expect(res.body.tenants.length).toBeLessThanOrEqual(2);
      seen.push(...res.body.tenants.map((x: any) => x.id));
      cursor = res.body.nextCursor;
      pages += 1;
    } while (cursor && pages < 500);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(await prisma.tenant.count());
    for (const id of tenantIds) expect(seen).toContain(hashTenantId(id));
  }, 120_000);

  it("FG-1 WP3: liveDoor() reads the real sweep: its verdict equals the counts from walking the pages itself", async () => {
    let gaps = 0;
    let unexplained = 0;
    let tenants = 0;
    let cursor: string | undefined;
    do {
      const page = await sweepSvc.sweep({ cursor, limit: 100 });
      for (const row of page.tenants) {
        tenants += 1;
        if (row.error) unexplained += 1;
        for (const b of [...Object.values(row.keys), ...Object.values(row.sets)]) {
          if (b.old && !b.effective) gaps += 1;
          else if (!b.old && b.effective) unexplained += 1;
        }
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    const verdict = await sweepSvc.liveDoor();
    expect(verdict.tenants).toBe(tenants);
    expect(tenants).toBeGreaterThanOrEqual(4); // this run's four tenants at least
    if (gaps === 0 && unexplained === 0) {
      expect(verdict).toEqual({ clear: true, tenants });
    } else {
      expect(verdict).toMatchObject({
        clear: false,
        reason: "gaps",
        courtesyGaps: gaps,
        unexplained,
        tenants,
      });
    }
  });

  it("FG-1 WP3: liveDoor() REFUSES on Postgres when one tenant has a courtesy gap (the old path allows what the resolver does not)", async () => {
    const authority = (
      sweepSvc as unknown as {
        authority: { computeOldPathAll: (id: string) => Promise<Map<string, boolean>> };
      }
    ).authority;
    const real = authority.computeOldPathAll.bind(authority);
    const spy = jest
      .spyOn(authority, "computeOldPathAll")
      .mockImplementation(async (id: string) => {
        const m = await real(id);
        if (id === t.lite) m.set("flag.reports", true); // the resolver says false for a Lite plan (see above)
        return m;
      });
    try {
      const verdict = await sweepSvc.liveDoor();
      expect(verdict).toMatchObject({ clear: false, reason: "gaps" });
      expect((verdict as { courtesyGaps: number }).courtesyGaps).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("an OPERATOR gets 403 and an unauthenticated caller is refused", async () => {
    const operator = await sweepPage("", "OPERATOR");
    expect(operator.status).toBe(403);
    expect(operator.text).not.toContain("tenants");
    const anon = await request(app.getHttpServer()).get("/platform-admin/entitlements/sweep");
    expect([401, 403]).toContain(anon.status);
  }, 60_000);
});
