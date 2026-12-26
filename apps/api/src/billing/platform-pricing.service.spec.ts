import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import { PlatformPricingService } from "./platform-pricing.service";
import { PrismaService } from "../prisma/prisma.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { StripeService } from "./stripe.service";
import { fakeStripeProducts } from "../testing/fake-stripe-products";

/**
 * Unit tests for PlatformPricingService (Platform billing — catalog-driven Stripe
 * prices batch, WP2). Per-tenant custom fee override beats the catalog; when no
 * override is set the tenant's PINNED PlanVersion's PlanDefinition is the source
 * of truth; annual defaults to 10x monthly (2 months free) whenever an explicit
 * annual figure isn't set; an unresolvable price (e.g. ENTERPRISE / isCustom with
 * no override) is a clear BadRequest, never a silent 0/NaN. checkoutPriceData
 * turns the resolution into an inline Stripe `price_data` object in integer cents.
 *
 * Collaborators are mocked at the module boundary (Test.createTestingModule),
 * mirroring payment-requests.service.spec.ts. `resolveTenantPricing` reads the
 * subscription through ONE `tenant.findUnique` with a nested `subscription`
 * select (not a separate `tenantSubscription.findUnique`) — the mock shape here
 * mirrors that.
 */

function makeTenant(overrides: Partial<Record<string, any>> = {}) {
  return {
    id: "tenant-1",
    plan: "STARTER",
    planVersionId: "ver-latest",
    subscription: {
      planKey: null as string | null,
      priceOverrideMonthly: null as number | null,
      priceOverrideAnnual: null as number | null,
    },
    ...overrides,
  };
}

function makeDefinition(overrides: Partial<Record<string, any>> = {}) {
  return {
    planKey: "STARTER",
    name: "Starter",
    monthlyPrice: 99,
    annualPrice: null as number | null,
    isCustom: false,
    ...overrides,
  };
}

function makeVersion(definitions: ReturnType<typeof makeDefinition>[], id = "ver-latest") {
  return { id, definitions, addonSkus: [] };
}

describe("PlatformPricingService", () => {
  let service: PlatformPricingService;
  let prisma: { tenant: { findUnique: jest.Mock } };
  let catalog: { getVersionForTenant: jest.Mock };
  let products: ReturnType<typeof fakeStripeProducts>;

  beforeEach(async () => {
    prisma = { tenant: { findUnique: jest.fn() } };
    catalog = { getVersionForTenant: jest.fn() };
    products = fakeStripeProducts();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlatformPricingService,
        { provide: PrismaService, useValue: prisma },
        { provide: PlanCatalogService, useValue: catalog },
        { provide: StripeService, useValue: { client: { products: products.products } } },
      ],
    }).compile();

    service = module.get<PlatformPricingService>(PlatformPricingService);
  });

  // ─── resolveTenantPricing ───────────────────────────────────────────────────

  describe("resolveTenantPricing", () => {
    it("resolves from the catalog when no override is set, with annual falling back to 10x monthly", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: {
            planKey: "STARTER",
            priceOverrideMonthly: null,
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "STARTER", name: "Starter", monthlyPrice: 99 })]),
      );

      const result = await service.resolveTenantPricing("tenant-1");

      expect(result).toMatchObject({
        planKey: "STARTER",
        monthly: 99,
        annual: 990, // 99 * 10 — annualPrice unset in the catalog
        source: "catalog",
        currency: "usd",
      });
      // The tenant's PINNED version, not just "the latest" — proves grandfathered
      // tenants aren't silently upgraded to a newer version's numbers.
      expect(catalog.getVersionForTenant).toHaveBeenCalledWith("ver-latest");
    });

    it("an unparseable price is refused as 400 PLAN_PRICE_INVALID, never a 'set a custom fee' error (review-b N1)", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: {
            planKey: "STARTER",
            priceOverrideMonthly: "abc",
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "STARTER", name: "Starter", monthlyPrice: 99 })]),
      );
      const err: any = await service.resolveTenantPricing("tenant-1").catch((e) => e);
      expect(err.getStatus()).toBe(400);
      expect(err.getResponse().code).toBe("PLAN_PRICE_INVALID");
      expect(String(err.getResponse().message)).toMatch(/not a valid number/i);
    });

    it("uses the catalog's explicit annualPrice instead of the 10x fallback when set", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: {
            planKey: "GROWTH",
            priceOverrideMonthly: null,
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([
          makeDefinition({
            planKey: "GROWTH",
            name: "Growth",
            monthlyPrice: 249,
            annualPrice: 2000,
          }),
        ]),
      );

      const result = await service.resolveTenantPricing("tenant-1");

      expect(result.monthly).toBe(249);
      expect(result.annual).toBe(2000);
      expect(result.source).toBe("catalog");
    });

    it("a per-tenant custom fee override beats the catalog price entirely", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: { planKey: "GROWTH", priceOverrideMonthly: 150, priceOverrideAnnual: null },
        }),
      );
      // Catalog says 249 — must be ignored once an override is present.
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "GROWTH", name: "Growth", monthlyPrice: 249 })]),
      );

      const result = await service.resolveTenantPricing("tenant-1");

      expect(result.monthly).toBe(150);
      expect(result.annual).toBe(1500); // override annual unset → 10x the override monthly
      expect(result.source).toBe("override");
    });

    it("an explicit annual override wins over the 10x-monthly fallback", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: { planKey: "GROWTH", priceOverrideMonthly: 150, priceOverrideAnnual: 1400 },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "GROWTH", name: "Growth", monthlyPrice: 249 })]),
      );

      const result = await service.resolveTenantPricing("tenant-1");

      expect(result.monthly).toBe(150);
      expect(result.annual).toBe(1400); // NOT 1500 — explicit override annual wins
      expect(result.source).toBe("override");
    });

    it("throws BadRequest for an unresolvable price — isCustom plan, no override set", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          plan: "ENTERPRISE",
          subscription: {
            planKey: "ENTERPRISE",
            priceOverrideMonthly: null,
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([
          makeDefinition({
            planKey: "ENTERPRISE",
            name: "Enterprise",
            monthlyPrice: null,
            annualPrice: null,
            isCustom: true,
          }),
        ]),
      );

      await expect(service.resolveTenantPricing("tenant-1")).rejects.toThrow(BadRequestException);
    });

    it("honours an ANNUAL-ONLY override (monthly still from the catalog) instead of silently ignoring it", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: {
            planKey: "GROWTH",
            priceOverrideMonthly: null,
            priceOverrideAnnual: 1800,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "GROWTH", name: "Growth", monthlyPrice: 249 })]),
      );

      const result = await service.resolveTenantPricing("tenant-1");

      // Was: annual silently resolved to 249 * 10 = 2490 — a 1.4x overcharge on a
      // negotiated annual prepay the admin had already saved.
      expect(result.annual).toBe(1800);
      expect(result.monthly).toBe(249);
      expect(result.source).toBe("override");
    });

    it("throws BadRequest when only an annual override is set on a plan with no catalog monthly price", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          plan: "ENTERPRISE",
          subscription: {
            planKey: "ENTERPRISE",
            priceOverrideMonthly: null,
            priceOverrideAnnual: 1800,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([
          makeDefinition({ planKey: "ENTERPRISE", monthlyPrice: null, isCustom: true }),
        ]),
      );

      await expect(service.resolveTenantPricing("tenant-1")).rejects.toThrow(BadRequestException);
    });

    it("treats a catalog annualPrice of 0 as a real (promotional) price, not as 'unset'", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: {
            planKey: "STARTER",
            priceOverrideMonthly: null,
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "STARTER", monthlyPrice: 99, annualPrice: 0 })]),
      );

      const result = await service.resolveTenantPricing("tenant-1");

      // `Number(0) || monthly * 10` would charge 990 for a free-first-year promo.
      expect(result.annual).toBe(0);
    });

    it("falls back to the tenant's legacy `plan` enum when it has no TenantSubscription row yet", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({ plan: "BUSINESS", subscription: null }), // legacy alias → SCALE
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "SCALE", name: "Scale", monthlyPrice: 499 })]),
      );

      const result = await service.resolveTenantPricing("tenant-1");

      expect(result.planKey).toBe("SCALE");
      expect(result.monthly).toBe(499);
    });
  });

  // ─── resolveCatalogPricing ──────────────────────────────────────────────────

  describe("resolveCatalogPricing", () => {
    it("ignores the override and prices from the catalog (the 'can this tenant be cleared?' check)", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: { planKey: "GROWTH", priceOverrideMonthly: 150, priceOverrideAnnual: 1400 },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "GROWTH", name: "Growth", monthlyPrice: 249 })]),
      );

      const result = await service.resolveCatalogPricing("tenant-1");

      expect(result.monthly).toBe(249);
      expect(result.source).toBe("catalog");
    });

    it("throws BadRequest for an isCustom plan — so clearing its custom fee is rejected BEFORE the write", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          plan: "ENTERPRISE",
          subscription: {
            planKey: "ENTERPRISE",
            priceOverrideMonthly: 1200,
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([
          makeDefinition({ planKey: "ENTERPRISE", monthlyPrice: null, isCustom: true }),
        ]),
      );

      await expect(service.resolveCatalogPricing("tenant-1")).rejects.toThrow(BadRequestException);
    });
  });

  // ─── resolveTenantPricingWith / checkoutPriceData(proposed) — SA-733 D8 Stripe-first ──────────

  describe("a PROPOSED override (priced before the row is written)", () => {
    const arrange = (row: { monthly: number | null; annual: number | null }) => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: {
            planKey: "GROWTH",
            priceOverrideMonthly: row.monthly,
            priceOverrideAnnual: row.annual,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "GROWTH", name: "Growth", monthlyPrice: 249 })]),
      );
    };

    it("prices from the proposal, not the stored override", async () => {
      arrange({ monthly: 150, annual: null });
      const result = await service.resolveTenantPricingWith("tenant-1", {
        monthly: 120,
        annual: null,
        planKey: null,
      });
      expect(result).toMatchObject({ monthly: 120, annual: 1200, source: "override" });
    });

    it("a proposal that clears both columns falls back to the catalog", async () => {
      arrange({ monthly: 150, annual: 1400 });
      const result = await service.resolveTenantPricingWith("tenant-1", {
        monthly: null,
        annual: null,
        planKey: null,
      });
      expect(result).toMatchObject({ monthly: 249, source: "catalog" });
    });

    it("checkoutPriceData(proposed) emits whole cents of the proposed fee (19.99 -> 1999)", async () => {
      arrange({ monthly: 150, annual: null });
      const priceData = await service.checkoutPriceData("tenant-1", "month", {
        monthly: 19.99,
        annual: null,
        planKey: null,
      });
      expect(priceData.unit_amount).toBe(1999);
    });

    it("checkoutPriceData without a proposal still reads the stored override", async () => {
      arrange({ monthly: 150, annual: null });
      const priceData = await service.checkoutPriceData("tenant-1", "month");
      expect(priceData.unit_amount).toBe(15000);
    });
  });

  // ─── checkoutPriceData ──────────────────────────────────────────────────────

  describe("checkoutPriceData", () => {
    it("builds a monthly price_data object with integer cents (99 → 9900) and recurring.interval", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: {
            planKey: "STARTER",
            priceOverrideMonthly: null,
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "STARTER", name: "Starter", monthlyPrice: 99 })]),
      );

      const priceData = await service.checkoutPriceData("tenant-1", "month");

      expect(priceData).toMatchObject({
        currency: "usd",
        unit_amount: 9900,
        recurring: { interval: "month" },
      });
      expect(priceData.product).toBe("rf_plan_starter");
      expect(products.table.get("rf_plan_starter")?.name).toContain("Starter");
    });

    it("builds an annual price_data object using the 10x-monthly fallback in integer cents (249 → 249000)", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: {
            planKey: "GROWTH",
            priceOverrideMonthly: null,
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "GROWTH", name: "Growth", monthlyPrice: 249 })]),
      );

      const priceData = await service.checkoutPriceData("tenant-1", "year");

      expect(priceData).toMatchObject({
        currency: "usd",
        unit_amount: 249000, // (249 * 10) * 100
        recurring: { interval: "year" },
      });
    });

    it("propagates the unresolvable-price BadRequest instead of building a $0 checkout", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          plan: "ENTERPRISE",
          subscription: {
            planKey: "ENTERPRISE",
            priceOverrideMonthly: null,
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([
          makeDefinition({
            planKey: "ENTERPRISE",
            name: "Enterprise",
            monthlyPrice: null,
            annualPrice: null,
            isCustom: true,
          }),
        ]),
      );

      await expect(service.checkoutPriceData("tenant-1", "month")).rejects.toThrow(
        BadRequestException,
      );
    });

    // WP3c: LITE and STARTER are both $99/month in the catalog — a definition lookup
    // that matched by PRICE (or picked the first definition) rather than by planKey
    // would silently checkout a LITE tenant into "RouteFlow Starter". Both rows are
    // present in the catalog version so a key-mismatch bug has something to fall
    // through TO.
    it("resolves LITE by planKey — never falls through to STARTER even though both are $99", async () => {
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          plan: "LITE",
          subscription: {
            planKey: "LITE",
            priceOverrideMonthly: null,
            priceOverrideAnnual: null,
          },
        }),
      );
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([
          makeDefinition({ planKey: "STARTER", name: "Starter", monthlyPrice: 99 }),
          makeDefinition({ planKey: "LITE", name: "Lite", monthlyPrice: 99 }),
        ]),
      );

      const monthly = await service.checkoutPriceData("tenant-1", "month");
      expect(monthly.unit_amount).toBe(9900);
      expect(monthly.product).toBe("rf_plan_lite");
      expect(products.table.get("rf_plan_lite")?.name).toBe("Lite");

      const annual = await service.checkoutPriceData("tenant-1", "year");
      expect(annual.unit_amount).toBe(99000); // 99 * 10 * 100 — the 10x-monthly fallback
      expect(annual.product).toBe(monthly.product); // one product for both intervals
    });
  });

  describe("resolveScheduledMove (W-2978)", () => {
    const at = new Date("2027-02-01T23:00:00.000Z");
    const armed = (over: Record<string, unknown> = {}) =>
      prisma.tenant.findUnique.mockResolvedValue(
        makeTenant({
          subscription: {
            planKey: "GROWTH",
            priceOverrideMonthly: null,
            priceOverrideAnnual: null,
            downgradeToPlanKey: "STARTER",
            downgradeEffectiveAt: at,
            ...over,
          },
        }),
      );
    const growth = makeDefinition({ planKey: "GROWTH", name: "Growth", monthlyPrice: 249 });
    const publish = (definitions: ReturnType<typeof makeDefinition>[]) => {
      (catalog as any).getPublishedVersion = jest
        .fn()
        .mockResolvedValue(makeVersion(definitions, "ver-new"));
    };
    beforeEach(() => publish([makeDefinition({ monthlyPrice: 129 })]));

    it("the target's price from the pinned list, and the date", async () => {
      armed();
      catalog.getVersionForTenant.mockResolvedValue(makeVersion([makeDefinition(), growth], "old"));

      await expect(service.resolveScheduledMove("tenant-1")).resolves.toEqual({
        planKey: "STARTER",
        planName: "Starter",
        monthly: 99,
        annual: 990,
        source: "catalog",
        currency: "usd",
        effectiveAt: at,
      });
    });

    it("the published list when the pinned one lacks the target", async () => {
      armed();
      catalog.getVersionForTenant.mockResolvedValue(makeVersion([growth], "old"));

      await expect(service.resolveScheduledMove("tenant-1")).resolves.toMatchObject({
        monthly: 129,
      });
    });

    it("a special price is kept", async () => {
      armed({ priceOverrideMonthly: 100, priceOverrideAnnual: 900 });
      catalog.getVersionForTenant.mockResolvedValue(makeVersion([makeDefinition(), growth]));

      await expect(service.resolveScheduledMove("tenant-1")).resolves.toMatchObject({
        planKey: "STARTER",
        monthly: 100,
        annual: 900,
        source: "override",
      });
    });

    it("W-3058: a move the business scheduled leaves the price on the plan it was set for", async () => {
      armed({ priceOverrideMonthly: 100, priceOverridePlanKey: "GROWTH" });
      catalog.getVersionForTenant.mockResolvedValue(makeVersion([makeDefinition(), growth]));

      await expect(service.resolveScheduledMove("tenant-1")).resolves.toMatchObject({
        planKey: "STARTER",
        monthly: 99,
        source: "catalog",
      });
    });

    it("a special price on a target with no list price", async () => {
      armed({ downgradeToPlanKey: "ENTERPRISE", priceOverrideMonthly: 180 });
      catalog.getVersionForTenant.mockResolvedValue(
        makeVersion([makeDefinition({ planKey: "ENTERPRISE", monthlyPrice: null })]),
      );

      await expect(service.resolveScheduledMove("tenant-1")).resolves.toMatchObject({
        planKey: "ENTERPRISE",
        monthly: 180,
      });
    });

    it("reads the subscription's own list, not the business's", async () => {
      armed({ planVersionId: "ver-sub" });
      catalog.getVersionForTenant.mockResolvedValue(makeVersion([makeDefinition()]));
      await service.resolveScheduledMove("tenant-1");
      expect(catalog.getVersionForTenant).toHaveBeenCalledWith("ver-sub");
    });

    it('an outage is not "no price"', async () => {
      armed();
      catalog.getVersionForTenant.mockResolvedValue(makeVersion([growth], "old"));
      (catalog as any).getPublishedVersion.mockRejectedValue(new Error("db down"));
      await expect(service.resolveScheduledMove("tenant-1")).rejects.toThrow("db down");
    });

    it.each([
      ["no target", { downgradeToPlanKey: null }],
      ["no date", { downgradeEffectiveAt: null }],
    ])("%s: null", async (_n, over) => {
      armed(over);
      await expect(service.resolveScheduledMove("tenant-1")).resolves.toBeNull();
    });

    it("a window before the date: null, and the target is never priced", async () => {
      armed();
      await expect(
        service.resolveScheduledMove("tenant-1", new Date("2027-01-01T12:00:00.000Z")),
      ).resolves.toBeNull();
      expect(catalog.getVersionForTenant).not.toHaveBeenCalled();
    });

    it.each([
      ["no price", [makeDefinition({ monthlyPrice: null })]],
      ["in no list", [growth]],
    ])("an unresolvable target (%s) is a BadRequest", async (_n, defs) => {
      armed();
      publish(defs);
      catalog.getVersionForTenant.mockResolvedValue(makeVersion(defs, "old"));

      await expect(service.resolveScheduledMove("tenant-1")).rejects.toThrow(BadRequestException);
    });
  });
});
