import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { StripeService } from "./stripe.service";
import { ensurePlanProduct, stripeProductId } from "./stripe-product";
import { PlanCatalogService, type PlanVersionWithCatalog } from "./plan-catalog.service";
import {
  PlanNotInCatalogError,
  findPlanDefinition,
  normalizePlanKey,
} from "./plan-catalog.constants";
import { targetVersionFor } from "./addon-inclusion";
import { snapToBoundary } from "./rf-invoice/calendar-windows";
import { toCents } from "@routeflow/pricing";
import { onArrival, overrideColumns, overrideOn, type ProposedOverride } from "./price-override";
import {
  PLAN_PRICE_INVALID_MESSAGE,
  PLAN_PRICE_NOT_SET_MESSAGE,
  resolvePlanPrice,
} from "./plan-price";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { inclusionCatalogFor, resolvePlanVersionId } from "./plan-version-pin";

export type PricingSource = "override" | "catalog";

export interface ResolvedTenantPricing {
  planKey: string;
  planName: string;
  /** Dollars (not cents). */
  monthly: number;
  /** Dollars (not cents). */
  annual: number;
  source: PricingSource;
  currency: "usd";
}

export interface CheckoutPriceData {
  currency: "usd";
  /** The shared `rf_plan_<code>` product (W-810): active, so the same line can be pushed later. */
  product: string;
  /** Integer cents — Stripe requires unit_amount as an integer. */
  unit_amount: number;
  recurring: { interval: "month" | "year" };
}

/**
 * Resolves what a tenant should actually be charged: a per-tenant custom fee
 * (`TenantSubscription.priceOverride{Monthly,Annual}`) beats the catalog on the plan it was set for (W-3058); absent an
 * override, the tenant's PINNED PlanVersion's PlanDefinition for its current planKey
 * is the source of truth. Catalog numbers are plans-as-data — Stripe is never asked
 * for a price, it is TOLD one (inline `price_data`) at checkout/sync time.
 *
 * Annual prepay = 2 months free: `annualPrice ?? monthlyPrice * 10`, computed here so
 * every caller (checkout, admin resolver endpoint, subscription sync) agrees.
 */
@Injectable()
export class PlatformPricingService {
  private readonly logger = new Logger(PlatformPricingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly planCatalog: PlanCatalogService,
    private readonly stripe: StripeService,
  ) {}

  /**
   * Resolve the monthly/annual price (in dollars) a tenant should be charged, and
   * where it came from. Throws BadRequestException when neither an override nor a
   * catalog price exists (e.g. an ENTERPRISE / `isCustom` plan with no custom fee
   * set yet — the admin must set one via the price-override endpoint first).
   */
  async resolveTenantPricing(tenantId: string): Promise<ResolvedTenantPricing> {
    return this.resolve(tenantId, false);
  }

  /**
   * The price the tenant would resolve to from its PINNED catalog version ALONE,
   * ignoring any custom fee. Callers use it to check — BEFORE writing — that
   * clearing (or partially clearing) an override leaves a billable tenant behind;
   * it throws the same BadRequestException when the plan has no catalog price.
   */
  async resolveCatalogPricing(tenantId: string): Promise<ResolvedTenantPricing> {
    return this.resolve(tenantId, true);
  }

  /**
   * D8 / Stripe-first: the price the tenant WOULD resolve to if its override columns held
   * `proposed` (null = cleared) — read before the override is written, so Stripe can be updated first.
   */
  async resolveTenantPricingWith(
    tenantId: string,
    proposed: ProposedOverride,
  ): Promise<ResolvedTenantPricing> {
    return this.resolve(tenantId, false, proposed);
  }

  /**
   * W-2978: the price a scheduled move will leave the tenant on, by the nightly job's own rule (target's version,
   * special price kept when it counts there). Null with nothing scheduled, or when `from` is before the move (snapped as windows are).
   * `proposed`: the special price a save would leave, not written yet.
   */
  async resolveScheduledMove(
    tenantId: string,
    from?: Date,
    proposed?: ProposedOverride,
  ): Promise<(ResolvedTenantPricing & { effectiveAt: Date }) | null> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        planVersionId: true,
        subscription: {
          select: {
            planVersionId: true,
            priceOverrideMonthly: true,
            priceOverrideAnnual: true,
            priceOverridePlanKey: true,
            downgradeToPlanKey: true,
            downgradeEffectiveAt: true,
          },
        },
      },
    });
    const sub = tenant?.subscription;
    const target = sub?.downgradeToPlanKey;
    const effectiveAt = sub?.downgradeEffectiveAt;
    if (!target || !effectiveAt) return null;
    if (from && snapToBoundary(from) < snapToBoundary(effectiveAt)) return null;

    const pinned = await inclusionCatalogFor(this.planCatalog, sub, tenant);
    const found = await targetVersionFor(this.planCatalog, pinned, target).catch((e) => {
      if (e instanceof PlanNotInCatalogError) return null; // in no list = no price
      throw e;
    });
    const planKey = normalizePlanKey(target) ?? target;
    const special = proposed ? overrideColumns(proposed) : sub;
    const override = overrideOn(onArrival(special, found?.def), planKey);
    return { ...this.priced(tenantId, planKey, found?.def, override), effectiveAt };
  }

  /** W-3024: {@link resolveScheduledMove}, but a target nobody has priced is null (logged): today's price stays. */
  async scheduledPrice(tenantId: string, by: Date, proposed?: ProposedOverride) {
    try {
      return await this.resolveScheduledMove(tenantId, by, proposed);
    } catch (e) {
      if (!(e instanceof BadRequestException)) throw e;
      this.logger.warn(`Tenant ${tenantId}: the scheduled move has no price, today's price stays`);
      return null;
    }
  }

  /** W-3024: the price of a month, or of a card first charged, on `at`. */
  async priceAt(tenantId: string, at: Date): Promise<ResolvedTenantPricing> {
    return (await this.scheduledPrice(tenantId, at)) ?? this.resolveTenantPricing(tenantId);
  }

  private async resolve(
    tenantId: string,
    ignoreOverrides: boolean,
    proposed?: ProposedOverride,
  ): Promise<ResolvedTenantPricing> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        plan: true,
        planVersionId: true,
        subscription: {
          select: {
            planKey: true,
            planVersionId: true,
            priceOverrideMonthly: true,
            priceOverrideAnnual: true,
            priceOverridePlanKey: true,
          },
        },
      },
    });
    if (!tenant) throw new NotFoundException(`Tenant ${tenantId} not found`);

    const planKey = normalizePlanKey(tenant.subscription?.planKey ?? tenant.plan) ?? "STARTER";

    // Read the tenant's own PINNED version, never latest — grandfathered tenants
    // (older PlanVersion) must resolve against their own PlanDefinition rows.
    // SA-815a: the ONE resolver (sub pin, else tenant pin, else published).
    const version = await this.planCatalog.getVersionForTenant(
      resolvePlanVersionId(tenant.subscription, tenant),
    );
    return this.priced(
      tenantId,
      planKey,
      findPlanDefinition(version.definitions, planKey),
      ignoreOverrides
        ? null
        : overrideOn(proposed ? overrideColumns(proposed) : tenant.subscription, planKey),
    );
  }

  private priced(
    tenantId: string,
    planKey: string,
    definition: PlanVersionWithCatalog["definitions"][number] | undefined,
    override: Parameters<typeof resolvePlanPrice>[1],
  ): ResolvedTenantPricing {
    const resolved = resolvePlanPrice(definition, override);
    if (!resolved.ok && resolved.reason === "non_finite_price") {
      throw new BadRequestException({
        code: API_ERROR_CODES.PLAN_PRICE_INVALID,
        message: PLAN_PRICE_INVALID_MESSAGE,
      });
    }
    if (!resolved.ok) {
      // W-1341: the business reads plain words; the tenant id, plan key and reason stay in the log, where an
      // operator sets the missing custom fee (monthly too, when only an annual fee is set).
      const detail =
        resolved.reason === "annual_override_without_monthly"
          ? "monthly missing, yearly set"
          : "no catalog price and no custom fee";
      this.logger.warn(
        `No price is resolvable for tenant ${tenantId} on plan ${planKey} (${resolved.reason}: ${detail}): ` +
          `no catalog price (custom/Enterprise) — set a custom monthly fee first.`,
      );
      throw new BadRequestException(PLAN_PRICE_NOT_SET_MESSAGE);
    }
    return {
      planKey,
      planName: definition?.name ?? planKey,
      monthly: resolved.monthly,
      annual: resolved.annual,
      source: resolved.source,
      currency: "usd",
    };
  }

  /**
   * Build the Stripe Checkout `price_data` line item for a tenant + billing interval.
   * Integer cents via the shared `toCents` (rounded to cents first, so float drift never moves a cent).
   */
  async checkoutPriceData(
    tenantId: string,
    interval: "month" | "year",
    proposed?: ProposedOverride,
    /** `readOnly`: a plan/dry-run/tenant read - name the product by its deterministic id, touch Stripe never. */
    opts: {
      readOnly?: boolean;
      /** SA-1547 PR-5: a plan the business is only PICKING (its published price): no tenant read, the paid completion applies this price. */
      plan?: { planKey: string; planName: string; monthly: number };
    } = {},
  ): Promise<CheckoutPriceData> {
    if (opts.plan) {
      return {
        currency: "usd",
        product: opts.readOnly
          ? stripeProductId("plan", opts.plan.planKey)
          : await ensurePlanProduct(this.stripe.client, opts.plan.planKey, opts.plan.planName),
        unit_amount: toCents(opts.plan.monthly),
        recurring: { interval },
      };
    }
    const pricing = proposed
      ? await this.resolveTenantPricingWith(tenantId, proposed)
      : await this.resolveTenantPricing(tenantId);
    const amount = interval === "year" ? pricing.annual : pricing.monthly;
    return {
      currency: pricing.currency,
      product: opts.readOnly
        ? stripeProductId("plan", pricing.planKey)
        : await ensurePlanProduct(this.stripe.client, pricing.planKey, pricing.planName),
      unit_amount: toCents(amount),
      recurring: { interval },
    };
  }
}
