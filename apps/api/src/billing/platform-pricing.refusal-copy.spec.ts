import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException, Logger } from "@nestjs/common";
import { PlatformPricingService } from "./platform-pricing.service";
import { PrismaService } from "../prisma/prisma.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { StripeService } from "./stripe.service";

/**
 * W-1341 (P-45 KNOWN_OPEN): a custom-plan checkout the price resolver cannot price used to refuse with
 * operator text: "No price is resolvable for tenant <uuid> on plan ENTERPRISE. This plan has no catalog
 * price (custom/Enterprise) - set a custom fee first." The business reading that on screen saw its own
 * tenant id and the raw plan key, in words written for an operator.
 *
 * The refusal now speaks plainly to the business and carries neither id. The tenant id, the plan key
 * and the reason go to the server log, where an operator finds them.
 */

const TENANT_ID = "tenant-acme-7f3a9c21";
const PLAN_KEY = "ENTERPRISE";

/** SA-C words check: byte for byte, the sentence a business reads for either refusal. */
const PINNED_SENTENCE =
  "Your plan's price isn't set up yet, so checkout can't start. Contact us and we'll finish setting it up.";

function customPlanTenant(overrideAnnual: number | null) {
  return {
    id: TENANT_ID,
    plan: PLAN_KEY,
    planVersionId: "ver-latest",
    subscription: {
      planKey: PLAN_KEY,
      priceOverrideMonthly: null,
      priceOverrideAnnual: overrideAnnual,
    },
  };
}

const CUSTOM_VERSION = {
  id: "ver-latest",
  addonSkus: [],
  definitions: [
    {
      planKey: PLAN_KEY,
      name: "Enterprise",
      monthlyPrice: null,
      annualPrice: null,
      isCustom: true,
    },
  ],
};

describe("PlatformPricingService: an unpriceable custom plan refuses in plain words (W-1341)", () => {
  let service: PlatformPricingService;
  let prisma: { tenant: { findUnique: jest.Mock } };
  let catalog: { getVersionForTenant: jest.Mock };
  let warn: jest.SpyInstance;

  beforeEach(async () => {
    prisma = { tenant: { findUnique: jest.fn() } };
    catalog = { getVersionForTenant: jest.fn().mockResolvedValue(CUSTOM_VERSION) };
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlatformPricingService,
        { provide: PrismaService, useValue: prisma },
        { provide: PlanCatalogService, useValue: catalog },
        { provide: StripeService, useValue: { client: {} } },
      ],
    }).compile();
    service = module.get(PlatformPricingService);
  });

  afterEach(() => jest.restoreAllMocks());

  async function refusalOf(overrideAnnual: number | null): Promise<BadRequestException> {
    prisma.tenant.findUnique.mockResolvedValue(customPlanTenant(overrideAnnual));
    const err = await service.resolveTenantPricing(TENANT_ID).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    return err as BadRequestException;
  }

  it.each([
    ["no catalog price and no custom fee", null],
    ["only an annual custom fee (no monthly fee)", 1200],
  ])("%s: the text carries neither the tenant id nor the plan key", async (_n, annual) => {
    const message = (await refusalOf(annual)).message;
    expect(message).not.toContain(TENANT_ID);
    expect(message).not.toContain(PLAN_KEY);
    expect(message).not.toMatch(/tenant/i);
    expect(message).not.toMatch(/\bplan [A-Z_]{3,}\b/);
  });

  it.each([
    ["no catalog price and no custom fee", null],
    ["only an annual custom fee (no monthly fee)", 1200],
  ])("%s: the business reads the one pinned sentence (SA-C words)", async (_n, annual) => {
    expect((await refusalOf(annual)).message).toBe(PINNED_SENTENCE);
  });

  it("both refusals return that one sentence and nothing else", async () => {
    expect((await refusalOf(1200)).message).toBe((await refusalOf(null)).message);
  });

  it.each([
    ["no_catalog_price", null],
    ["annual_override_without_monthly", 1200],
  ])("%s: the tenant id, plan key and reason go to the server log", async (reason, annual) => {
    await refusalOf(annual);
    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain(TENANT_ID);
    expect(logged).toContain(PLAN_KEY);
    expect(logged).toContain(reason);
  });

  it("the log names which price is missing when only the yearly price is set", async () => {
    await refusalOf(1200);
    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("monthly missing, yearly set");
  });
});
