import { HttpException, Injectable, Logger, Optional } from "@nestjs/common";
import { MeterKey } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { EntitlementsService } from "./entitlements.service";
import { MeterService } from "./meter.service";
import {
  addonSkuCode,
  findPlanDefinition,
  isInviteOnlyPlanKey,
  INVITE_ONLY_PLAN_SELF_SERVE_CHECKOUT,
  normalizePlanKey,
  SELF_SERVICE_ADDON_SKUS,
} from "./plan-catalog.constants";
import { addonOfferState } from "./addon-adds-something";
import { EntitlementAuthority } from "./entitlement-authority.service";
import { computeServedFlags } from "./plan-flag-policy";
import { resolvePlanPrice } from "./plan-price";
import { overrideOn } from "./price-override";
import {
  AUTO_LOCK_KINDS,
  autoLockAllowed,
  autoLockClassProtected,
  type AutoLockKind,
  type AutoLockSwitch,
} from "./auto-lock-gate";
import { AutoLockSwitchService } from "./auto-lock-switch.service";
import { billingPauseMode } from "./dunning-config";
import { isLinkPending } from "./link-pending";
import { firstChargeAnchor } from "./checkout-anchor";
import { dunningZone } from "./dunning-zone";
import { isFirstCharge, liveTrialEnd, trialCharge } from "./trial-first-charge";
import { selfCheckoutEligibility } from "./self-checkout-eligibility";
import { lastPayRequest } from "./pay-request";
import { PlatformPricingService } from "./platform-pricing.service";
import { ActiveNoCardFlagService } from "./active-no-card-flag.service";
import { roundMoney } from "@routeflow/pricing";
import { FeatureOverrideService } from "./feature-override.service";
import {
  EMPTY_BILLING_VIEW_EXTRAS,
  SubscriptionBillingExtras,
  pickStateFacts,
} from "./subscription-billing-extras";
import {
  BILLING_EXPORT_INVOICE_FIELDS,
  EXPORT_EXCLUDED_EVENT_TYPES,
  deriveExportActor,
  projectBillingEventForExport,
  projectInvoiceForExport,
  projectSubscriptionForExport,
  projectUsageForExport,
} from "./billing-export-fields";

/** A special price as checkout and the Stripe push bill it (row 280: a year is ten months); a figure nobody set is null. */
function specialFigures(
  def: Parameters<typeof resolvePlanPrice>[0],
  own: ReturnType<typeof overrideOn>,
) {
  if (!own) return null;
  const price = resolvePlanPrice(def, own);
  return price.ok
    ? { monthly: price.monthly, annual: price.annual }
    : { monthly: null, annual: own.annual != null ? Number(own.annual) : null };
}

/**
 * Tenant self-service READ surface for settings-billing + choose-plan: the current
 * subscription view, live meter usage, and a usage-fit plan recommendation. Read-only
 * — the subscribe/upgrade/downgrade mutations land in Phase 4.
 */
@Injectable()
export class SubscriptionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: PlanCatalogService,
    private readonly entitlements: EntitlementsService,
    private readonly meters: MeterService,
    // Optional (not a real DI concern — BillingModule already provides it, so production
    // always wires a real instance): keeps this file's large existing test surface passing
    // unchanged rather than adding a 5th arg to every one of its `new SubscriptionService(...)`
    // call sites. Absent (undefined) degrades to "no override", byte-identical to today.
    private readonly featureOverrides?: FeatureOverrideService,
    // SA-733r6 (B4): billing-contact name, open-invoice amount and the autopay card (Stripe-backed, cached).
    // Optional for the same reason as above; absent = the four fields read null.
    private readonly billingExtras?: SubscriptionBillingExtras,
    // SA-775 rollout: the switch behind `autoLockHeld` / `trialLockHeld`. Optional like the two above; absent = never held.
    @Optional() private readonly autoLocks?: AutoLockSwitchService,
    // SA-1099 A-4: the cached resolver the add-on list's "already have" state reads. Optional like the three above;
    // absent = the list offers everything, as before.
    @Optional() private readonly authority?: EntitlementAuthority,
    // SA-1547 (R-339 L3): the resolver checkout bills from, so Pay now prints the price that is charged. Optional like the
    // four above; absent = the price this view already worked out (the quoted fee, else the catalog).
    @Optional() private readonly pricing?: PlatformPricingService,
    // AUTOPAY-1 PR-A1: billing.activeNoCardPayNow. Optional like the four above; absent = off (no ACTIVE Pay now).
    @Optional() private readonly activeNoCard?: ActiveNoCardFlagService,
  ) {}

  private readonly logger = new Logger(SubscriptionService.name);

  /**
   * SA-1099 A-4: the self-serve SKUs this workspace already has the effect of (the list shows them as "You already
   * have this." with no price and no button). One cached `resolveAll`, judged by `addonOfferState`, the same helper the
   * enable's refusal calls. A resolver that cannot answer gives `[]` and a warning: never hide a row on a guess, and
   * the enable's own check stays the backstop.
   */
  private async alreadyHaveAddonSkus(
    tenantId: string,
    catalogSkus: ReadonlyArray<{
      sku: string;
      name: string;
      grantsFlags?: readonly string[] | null;
      meteredKey?: string | null;
      capacityPerUnit?: number | null;
    }>,
    activeRows: ReadonlyArray<Parameters<typeof addonSkuCode>[0]>,
  ): Promise<string[]> {
    if (!this.authority) return [];
    const held = new Set(activeRows.map((r) => addonSkuCode(r)));
    const candidates = catalogSkus.filter((s) =>
      (SELF_SERVICE_ADDON_SKUS as readonly string[]).includes(s.sku),
    );
    if (candidates.length === 0) return [];
    const resolved = await this.authority.resolveAll(tenantId);
    if (!resolved) {
      this.logger.warn(
        `Tenant ${tenantId}: the resolver could not answer - no add-on is shown as already had`,
      );
      return [];
    }
    return candidates
      .filter((s) => addonOfferState(s, resolved.byKey, held.has(s.sku)) === "already-have")
      .map((s) => s.sku);
  }

  /**
   * SA-775 rollout + AUTOPAY-1 PR-D (SA 16:32Z): which automatic lock kinds (every `AUTO_LOCK_KINDS` entry) does the pause
   * hold for this tenant? Asked of the same gate the writers use (`autoLockAllowed` false = held), so a banner never promises a lock
   * that will not happen. Kinds release one at a time, so the view carries one flag per kind. Reads per view: ONE
   * switch read (not paused = nothing held, no tenant read), then one tenant-class read and one release read, shared
   * by both kinds. Empty without a switch (a bare unit spec) and for a TEST / DEMO / INTERNAL tenant, which still lock.
   */
  private async heldLockKinds(tenantId: string): Promise<ReadonlySet<AutoLockKind>> {
    const held = new Set<AutoLockKind>();
    if (!this.autoLocks || !(await this.autoLocks.isPaused())) return held;
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { class: true },
    });
    if (!autoLockClassProtected(tenant?.class)) return held;
    const releases = await this.autoLocks.releases();
    // The gate again, over the two reads already made: paused (known) and the release map (read once).
    const once: AutoLockSwitch = { isPaused: async () => true, releases: async () => releases };
    const t = { id: tenantId, class: tenant?.class };
    const now = new Date();
    for (const kind of AUTO_LOCK_KINDS) {
      if (!(await autoLockAllowed(once, t, kind, now))) held.add(kind);
    }
    return held;
  }

  /** The view's two lock flags: the unpaid-invoice (`payment_overdue`) lock and the trial-expiry lock. */
  private async heldLockFlags(
    tenantId: string,
  ): Promise<{ autoLockHeld: boolean; trialLockHeld: boolean }> {
    const held = await this.heldLockKinds(tenantId);
    return {
      autoLockHeld: held.has("payment_overdue"),
      trialLockHeld: held.has("trial_expired"),
    };
  }

  /** The tenant's current plan + add-ons + renewal state (settings-billing header). */
  async getSubscription(tenantId: string, opts?: { fresh?: boolean }) {
    if (opts?.fresh) this.billingExtras?.forgetOnReturn(tenantId);
    const ent = await this.entitlements.resolve(tenantId);
    const version = await this.catalog.getVersionForTenant(ent.planVersionId);
    const def = version.definitions.find((d) => d.planKey === ent.planKey);
    const sub = await this.prisma.tenantSubscription.findUnique({ where: { tenantId } });
    const addonRows = await this.prisma.tenantAddon.findMany({ where: { tenantId, active: true } });
    const skuByCode = new Map(version.addonSkus.map((s) => [s.sku, s]));

    const addons = addonRows.map((r) => {
      const code = addonSkuCode(r);
      const sku = code ? skuByCode.get(code) : undefined;
      // SA-693 / row 350: a COMP row is a platform grant, never billed. It carries `comp: true` and NO price
      // (`monthly` null), so the tenant is never shown a charge that will not happen.
      const comp = r.isComp === true;
      return {
        sku: code,
        name: sku?.name ?? code ?? r.addonKey,
        quantity: r.quantity,
        comp,
        monthly: !comp && sku ? Number(sku.monthlyPrice) * r.quantity : null,
      };
    });

    const list = (v: unknown) => (v != null ? Number(v) : null);
    // W-3058: the special price, and the plan it is for: this one, or the one the business left it on.
    const countsHere = overrideOn(sub, ent.planKey) != null;
    const ownPlanKey = (countsHere ? ent.planKey : sub?.priceOverridePlanKey) ?? ent.planKey;
    const own = specialFigures(
      findPlanDefinition(version.definitions, ownPlanKey),
      overrideOn(sub, ownPlanKey),
    );
    const here = countsHere ? own : null;
    const monthlyPrice = here ? here.monthly : list(def?.monthlyPrice);

    // Defensive `?? []`: EntitlementsService.resolve() always sets `flags`, but some
    // unit-test callers (SubscriptionService.spec) construct a bare entitlements mock
    // without it — never let a missing array crash the settings-billing view.
    const entFlags = ent.flags ?? [];

    // Feature-grants PR-1 (owner ruling 2026-09-16): an active override is absolute, and this
    // IS the web's actual flag-gating read path (usePlanFlag → useSubscription().flags → nav/
    // lock-wall gates) — without this merge, a GRANT override is invisible (nav stays hidden)
    // and a DENY override dead-ends (nav shown, every call 403s). Mirrors tenants.controller.ts's
    // getMyAddons merge, filtered to RequirePlanFlag-gated keys only (an addon-keyed override
    // has no business in this array — see gateVia/item 6's parity fix).
    const overrides = this.featureOverrides
      ? await this.featureOverrides.allActive(tenantId)
      : new Map();

    // SA-733r6 (B4): who to ask, what is owed, which card autopay will charge. A failed read is null, never a throw.
    const extras = this.billingExtras
      ? await this.billingExtras.read(tenantId, sub)
      : EMPTY_BILLING_VIEW_EXTRAS;

    const alreadyHaveAddonSkus = await this.alreadyHaveAddonSkus(
      tenantId,
      version.addonSkus,
      addonRows,
    );
    const selfPay = await this.selfPayOf(tenantId, {
      ent,
      sub,
      planName: ent.planName,
      monthly: monthlyPrice,
      addons,
      alreadyHaveAddonSkus,
    });

    return {
      planKey: ent.planKey,
      // R1.7/R2.5: the flags this tenant can actually use right now — the union of its own
      // stored entitlement flags and any FLAG_KEYS still under the dark-flag courtesy allow
      // (see allowsFlag/isDarkFlag), with any RequirePlanFlag-keyed override folded in last.
      // computeServedFlags is shared with EntitlementAuthority.servedFlags() (feature grants
      // v2, Opus review of 9923b87c item 2) so the two are provably identical, not just
      // tested-equal — see entitlement-authority.service.spec.ts's served-parity oracle.
      flags: computeServedFlags(ent.planKey, entFlags, overrides),
      // R2.8/R2.9/R7.6: an invited-but-not-yet-paying LITE tenant needs to complete
      // Stripe checkout before it's truly ACTIVE — structural, never derived from a
      // client-supplied planKey (see SettingsBillingController.createCheckout).
      paymentRequired:
        isInviteOnlyPlanKey(ent.planKey) &&
        ent.status !== "ACTIVE" &&
        INVITE_ONLY_PLAN_SELF_SERVE_CHECKOUT,
      planName: ent.planName,
      status: ent.status,
      // RO-1: why the tenant is READ_ONLY (trial_expired | subscription_cancelled |
      // trial_cancelled) — see EntitlementsService.resolve().
      readOnlyReason: ent.readOnlyReason ?? null,
      cycle: sub?.cycle ?? "MONTHLY",
      // A per-tenant custom fee is what Stripe actually bills — show THAT, never the
      // catalog number it replaced, or the tenant sees one price and is charged another.
      // Mirrors PlatformPricingService.resolveTenantPricing (annual → monthly × 10).
      monthlyPrice,
      annualPrice: here ? here.annual : list(def?.annualPrice),
      ownPrice: own && { planKey: normalizePlanKey(ownPlanKey) ?? ownPlanKey, ...own },
      isCustom: def?.isCustom ?? false,
      couponCoversAll: sub?.couponFull === true,
      renewalAt: sub?.periodEnd ?? null,
      cancelAtPeriodEnd: sub?.cancelAtPeriodEnd ?? false,
      downgradeToPlanKey: sub?.downgradeToPlanKey ?? null,
      downgradeEffectiveAt: sub?.downgradeEffectiveAt ?? null,
      trialEndsAt: ent.trialEndsAt,
      addons,
      // SA-1099 A-4: self-serve add-ons the workspace already has the effect of (no price, no button in the list).
      alreadyHaveAddonSkus,
      // SA-1547: who may pay now (the one helper, self-checkout-eligibility.ts) and every figure its confirm prints.
      selfPay,
      // SA-733r6 (B4): dunning facts + the banner extras. The server decides read-only; the client only renders.
      pastDueSince: sub?.pastDueSince ?? null,
      pastDueInvoiceId: sub?.pastDueInvoiceId ?? null,
      billingContactEmail: extras.billingContactEmail,
      // SA-777: spread, so a field Stripe could not answer is OMITTED from the JSON (never null/0).
      ...pickStateFacts(extras),
      openInvoiceAmount: extras.openInvoiceAmount,
      paymentMethodSummary: extras.paymentMethodSummary,
      nextCharge: extras.nextCharge,
      firstChargeAt: await this.firstChargeOf(tenantId, ent, sub),
      // the subscription is still in Stripe's free days: nothing is charged before this, not even part of a month
      freeDaysEndAt:
        sub?.stripeSubId && sub.nextChargeAt && sub.nextChargeAt > new Date()
          ? sub.nextChargeAt
          : null,
      pastDueMonthLabel: extras.pastDueMonthLabel,
      graceEndsLabel: extras.graceEndsLabel,
      // B2: only the SERVER knows whether a pause will really happen (BILLING_PAUSE_MODE=enforced). In dark / off the
      // banner never threatens a read-only date.
      pauseEnforced: billingPauseMode() === "enforced",
      // SA-775 rollout: true when the pause holds the lock a banner would threaten, so it drops that line.
      ...(await this.heldLockFlags(tenantId)),
    };
  }

  /** W-2917 P3: the day a card added in the trial is first charged, while it is ahead and nothing was charged before it. */
  private async firstChargeOf(
    tenantId: string,
    ent: { status: string; trialEndsAt?: Date | null },
    sub: { stripeSubId?: string | null; nextChargeAt?: Date | null } | null,
  ): Promise<Date | null> {
    const at = sub?.stripeSubId ? sub.nextChargeAt : null;
    if (ent.status !== "ACTIVE" || !at || at <= new Date() || !ent.trialEndsAt) return null;
    const zone = await dunningZone(this.prisma, tenantId);
    return isFirstCharge(at, ent.trialEndsAt, zone) ? at : null;
  }

  /**
   * SA-1547 PR-3: the `selfPay` view. The verdict is the pure helper's; the figures are the SAME ones checkout bills
   * (the server price, the billable add-on rows, the anchor the slot will use), so the confirm prints what is charged.
   * A failed read is "unavailable" (never eligible), never a throw: this runs on every billing read.
   */
  private async selfPayOf(
    tenantId: string,
    i: {
      ent: {
        status: string;
        readOnlyReason?: string | null;
        planKey: string;
        trialEndsAt?: Date | null;
      };
      sub: {
        stripeSubId?: string | null;
        externalPayment?: boolean | null;
        couponFull?: boolean | null;
      } | null;
      planName: string | null;
      monthly: number | null;
      addons: Array<{ sku: string | null; name: string; comp: boolean; monthly: number | null }>;
      alreadyHaveAddonSkus: string[];
    },
  ) {
    const base = {
      planKey: i.ent.planKey ?? null,
      planName: i.planName ?? null,
      monthly: i.monthly == null ? null : roundMoney(i.monthly),
      addons: [] as Array<{ name: string; monthly: number | null }>,
      firstFullChargeAt: null as Date | null,
    };
    // AUTOPAY-1 PR-E: ONE clock for this read; the trial-ended fact and the anchor below see the same instant.
    const now = new Date();
    const trialEnd = i.ent.trialEndsAt;
    try {
      // This runs on every billing read: the audit trail and the tenant row are read only when the cheap facts could
      // still say yes (an ACTIVE or locked-by-admin business is settled by the facts already in hand).
      const stripeSubId = i.sub?.stripeSubId ?? null;
      // AUTOPAY-1 PR-A1: the switch and the open-invoice fact are read only for an ACTIVE business with no card, so no
      // other row pays an extra query. The switch fails closed (unknown and absent are off).
      const activeNoCardRow = i.ent.status === "ACTIVE" && !stripeSubId;
      // W-2917: or for the one business staff asked to pay, until it does.
      const activeNoCardPayNow =
        activeNoCardRow &&
        ((await this.activeNoCard?.isEnabled()) === true ||
          (await lastPayRequest(this.prisma, tenantId))?.settledAt === null);
      const openRfInvoice =
        activeNoCardPayNow &&
        (await this.prisma.rfInvoice.findFirst({
          where: { tenantId, status: "OPEN" },
          select: { id: true },
        })) != null;
      const facts = {
        status: i.ent.status,
        readOnlyReason: i.ent.readOnlyReason ?? null,
        class: "PRODUCTION",
        deletedAt: null as Date | null,
        planKey: i.ent.planKey ?? null,
        stripeSubId,
        externalPayment: i.sub?.externalPayment === true,
        couponCoversAll: i.sub?.couponFull === true,
        linkPending: stripeSubId ? await isLinkPending(this.prisma, tenantId, stripeSubId) : false,
        monthly: i.monthly,
        // the end instant reached, billing-status.ts's own rule (`<=`); judged here, the helper stays clock-free
        trialEnded: trialEnd == null ? null : new Date(trialEnd).getTime() <= now.getTime(),
        activeNoCardPayNow,
        openRfInvoice,
      };
      // W-2917 P3: with days left in the trial the card is first charged on the 1st after it, else on the next 1st
      const liveEnd = liveTrialEnd(i.ent, now);
      const anchor = liveEnd
        ? trialCharge(liveEnd, await dunningZone(this.prisma, tenantId), now).startsAt
        : firstChargeAnchor(now);
      let verdict = selfCheckoutEligibility(facts);
      if (verdict.eligible) {
        const tenant = await this.prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { class: true, deletedAt: true },
        });
        if (!tenant) return { ...base, eligible: false, reason: "unavailable" as const };
        // L3: the ONE resolver checkout bills from (OP-14). A business refusal (an unpriceable plan) is "no price".
        // W-3024: for the day the confirm and the checkout price: a live trial's first charge, else today.
        let monthly = facts.monthly;
        if (this.pricing) {
          try {
            monthly = (await this.pricing.priceAt(tenantId, liveEnd ? anchor : now)).monthly;
          } catch (err) {
            if (!(err instanceof HttpException)) throw err;
            monthly = null;
          }
        }
        base.monthly = monthly == null ? null : roundMoney(monthly);
        verdict = selfCheckoutEligibility({
          ...facts,
          class: tenant.class,
          deletedAt: tenant.deletedAt,
          monthly,
        });
      }
      // Inside the 91 minutes before a 1st the slot refuses; the anchor it will use once it reopens is the next one.
      const held = new Set(i.alreadyHaveAddonSkus);
      return {
        ...verdict,
        ...base,
        addons: i.addons
          .filter((a) => !a.comp && a.monthly != null && !(a.sku && held.has(a.sku)))
          .map((a) => ({
            name: a.name,
            monthly: a.monthly == null ? null : roundMoney(a.monthly),
          })),
        firstFullChargeAt: anchor,
      };
    } catch (err) {
      this.logger.warn(
        `Tenant ${tenantId}: the Pay now facts could not be read (${(err as Error).message}) - not offered`,
      );
      return { ...base, eligible: false, reason: "unavailable" as const };
    }
  }

  /** The hosted-invoice page of the invoice the tenant owes (the admin's Pay link); null when nothing is owed. */
  async openInvoiceUrl(tenantId: string): Promise<string | null> {
    const sub = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: { pastDueInvoiceId: true },
    });
    if (!sub?.pastDueInvoiceId || !this.billingExtras) return null;
    return this.billingExtras.hostedInvoiceUrl(sub.pastDueInvoiceId);
  }

  /** The four meters for the settings-billing usage bars. */
  async getUsage(tenantId: string) {
    return this.meters.readAll(tenantId);
  }

  /** Billing-domain data export (subscription + usage + audit + invoices). A GET, so it
   *  keeps working while the tenant is READ_ONLY (trial expiry keeps exports available). */
  async getExport(tenantId: string) {
    const [subscription, usage, billingEvents, invoices] = await Promise.all([
      this.getSubscription(tenantId),
      this.getUsage(tenantId),
      this.prisma.billingEvent.findMany({
        where: { tenantId, type: { notIn: [...EXPORT_EXCLUDED_EVENT_TYPES] } },
        orderBy: { createdAt: "desc" },
        take: 500,
      }),
      // B1187 / SA-718: select exactly the allowlist (ONE list, billing-export-fields.ts); never the whole row.
      this.prisma.rfInvoice.findMany({
        where: { tenantId },
        select: Object.fromEntries(BILLING_EXPORT_INVOICE_FIELDS.map((f) => [f, true])) as Record<
          (typeof BILLING_EXPORT_INVOICE_FIELDS)[number],
          true
        >,
        orderBy: { issuedAt: "desc" },
        take: 500,
      }),
    ]);
    // B1187 / SA-718: both arrays are PROJECTED through the allowlists in billing-export-fields.ts;
    // `actorId` becomes a derived label and is never exported.
    const actorIds = [
      ...new Set(billingEvents.map((e) => e.actorId).filter((id): id is string => !!id)),
    ];
    // Explicitly tenant-scoped: another tenant's (or platform staff's) user row is never read, so
    // any actor not found here is labelled "RouteFlow support" by deriveExportActor.
    const actors = actorIds.length
      ? await this.prisma.user.findMany({
          where: { tenantId, id: { in: actorIds } },
          select: { id: true, role: true, tenantId: true },
        })
      : [];
    const actorById = new Map(actors.map((u) => [u.id, u]));
    return {
      exportedAt: new Date().toISOString(),
      subscription: projectSubscriptionForExport(subscription),
      usage: projectUsageForExport(usage),
      billingEvents: billingEvents.map((e) =>
        projectBillingEventForExport(
          e,
          deriveExportActor(e.actorId, e.actorId ? actorById.get(e.actorId) : undefined, tenantId),
        ),
      ),
      invoices: invoices.map((i) => projectInvoiceForExport(i)),
    };
  }

  /**
   * Usage-fit recommendation for choose-plan: for each plan, whether current usage
   * fits its caps + the over-cap deltas, and the cheapest fitting plan. Cap-based
   * (customers and msgs are the enforced caps; seats, routes and scans are not limited, B1371;
   * feature-flag usage is not metered), so it's a lower bound — the UI still shows per-card consequences before the user picks.
   */
  async getRecommendation(tenantId: string) {
    const [usageReadings, version, ent] = await Promise.all([
      this.meters.readAll(tenantId),
      this.catalog.getPublishedCatalog(),
      this.entitlements.resolve(tenantId),
    ]);
    const used = usageReadings.reduce(
      (acc, u) => ((acc[u.meter] = u.used), acc),
      {} as Record<MeterKey, number>,
    );

    const overBy = (u: number, cap: number | null): number =>
      cap == null ? 0 : Math.max(0, u - cap);
    const fits = (u: number, cap: number | null): boolean => cap == null || u <= cap;

    const perPlan = [...version.definitions]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((def) => ({
        planKey: def.planKey,
        name: def.name,
        monthly: def.monthlyPrice != null ? Number(def.monthlyPrice) : null,
        isCustom: def.isCustom,
        // B1371: only the enforced caps (customers, messages) decide a fit. Seats, routes and scans
        // carry no limit; their `over` keys stay at 0 because the web reads them.
        fits:
          fits(used.CUSTOMERS ?? 0, def.customersIncluded) &&
          fits(used.MSGS ?? 0, def.msgsIncluded),
        over: {
          seats: 0,
          routes: 0,
          scans: 0,
          msgs: overBy(used.MSGS ?? 0, def.msgsIncluded),
          customers: overBy(used.CUSTOMERS ?? 0, def.customersIncluded),
        },
      }));

    const cheapestFitting = perPlan
      .filter((p) => p.fits && p.monthly != null && !isInviteOnlyPlanKey(p.planKey))
      .sort((a, b) => (a.monthly as number) - (b.monthly as number))[0];

    return {
      currentPlanKey: ent.planKey,
      usage: {
        seats: used.SEATS ?? 0,
        routes: used.ROUTES ?? 0,
        scans: used.SCANS ?? 0,
        msgs: used.MSGS ?? 0,
      },
      perPlan,
      recommendedPlanKey: cheapestFitting?.planKey ?? "ENTERPRISE",
      preCheckedAddons: ent.addons,
    };
  }
}
