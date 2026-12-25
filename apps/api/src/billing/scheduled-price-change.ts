import { randomUUID } from "crypto";
import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { toCents } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PrismaService } from "../prisma/prisma.service";
import { findPlanDefinition } from "./plan-catalog.constants";
import { ensurePlanProduct } from "./stripe-product";
import { PlanCatalogService } from "./plan-catalog.service";
import { isLinkPending } from "./link-pending";
import { markNeedsReconcile } from "./needs-reconcile";
import {
  PLAN_CHANGE_BILLING_FAILED,
  PUSHED_PRICE_META,
  type PlanChangeAudience,
} from "./plan-change-stripe";
import { resolvePlanPrice } from "./plan-price";
import { onArrival, overrideOn } from "./price-override";
import { underTenantPriceLock } from "./price-lock";
import { CHECKOUT_ADDON_EXPAND, stripeAddonItemIds } from "./stripe-addon-items";
import {
  isLiveStripeSubscriptionStatus,
  isTerminalStripeSubscriptionStatus,
  stripeBaseItem,
  stripeSubscriptionPeriod,
} from "./stripe-period";
import { StripeService } from "./stripe.service";
import { SNAP_MS, snapToBoundary } from "./rf-invoice/calendar-windows";
import {
  assertTenantLivePaymentsAllowed,
  isLivePaymentsRefusal,
  recordLivePaymentsHeld,
} from "./live-payments-wall";

/**
 * SA-733 D8, lead ruling R1 (option B): a scheduled downgrade reaches Stripe BEFORE the renewal invoice is cut,
 * never after it. The 02:00 local flip (billing-cron `applyScheduledDowngrades`) is a date-driven local write
 * and may run after Stripe has already invoiced the renewal at the old price, so it never pushes a price. The
 * push lives HERE, in ONE function, with two triggers:
 *   1. the Stripe `invoice.upcoming` webhook (days before the renewal), through the existing idempotent
 *      StripeBillingEvent ledger; and
 *   2. an hourly backup sweep ({@link ScheduledPriceChangeService.applyDue}) for a downgrade whose period ends
 *      within 48 h - a missed or undelivered webhook - and NEVER after the period has ended.
 *
 * Runs under the `tenant-price` lock (the single price-lock.ts module), re-reads the subscription under it, and
 * pushes the scheduled target's resolved price (a custom fee beats the plan price) onto the base item with
 * proration `none` (the lower price starts with the renewal; no credit mid-period).
 *
 * THE "APPLIED" MARKER IS STRIPE ITSELF: the schedule is applied exactly when the base item already bills the
 * target amount. No column is needed (this PR has no schema change) and it is immune to a lost write: a replay,
 * a second trigger and a concurrent call all see equality and do nothing, and a custom-fee tenant whose price
 * does not change needs no push at all. The Stripe idempotency key ((stripeSubId, downgradeEffectiveAt, target
 * version)) additionally collapses a retry of the same push.
 *
 * MONTHLY single-interval items only: an annual or `interval_count` ≠ 1 item is REFUSED with a coded error (its
 * target price and proration are not specified), never silently skipped.
 */

/** The backup sweep covers a downgrade whose period ends within this window. */
/** N4: what a TENANT is told when the scheduled downgrade's price cannot be checked before its own change. */
export const SCHEDULED_PRICE_TENANT_REFUSED =
  "We couldn't change your plan right now. Nothing was changed. Please try again later or contact support.";

export const SCHEDULED_PRICE_LEAD_MS = 48 * 60 * 60 * 1000;

export type ScheduledPriceOutcome =
  | { applied: true; amountCents: number; priorAmountCents: number; key: string }
  | { applied: false; reason: string };

@Injectable()
export class ScheduledPriceChangeService {
  private readonly logger = new Logger(ScheduledPriceChangeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly catalog: PlanCatalogService,
  ) {}

  /**
   * Push this tenant's scheduled downgrade price to Stripe, once. A no-op (never an error) for a tenant with no
   * Stripe subscription, no scheduled downgrade, a period that has ended, or a price Stripe already bills.
   * THROWS (coded) for: an annual / multi-interval item, an unresolvable price, an unreadable or non-live
   * Stripe subscription, or a lock that could not be taken - in every case nothing was sent.
   */
  apply(tenantId: string, now: Date = new Date()): Promise<ScheduledPriceOutcome> {
    return underTenantPriceLock(tenantId, () => this.applyLocked(tenantId, now));
  }

  /**
   * The tenants whose scheduled downgrade is due for the backup sweep: Stripe-billed, period ends within 48 h.
   * `late`: also a move whose day has passed and that the night job has not made yet ({@link applyDueLocked}).
   */
  async dueTenantIds(now: Date = new Date(), tenantId?: string, late = false): Promise<string[]> {
    const rows = await this.prisma.tenantSubscription.findMany({
      where: {
        tenantId,
        stripeSubId: { not: null },
        downgradeToPlanKey: { not: null },
        // After the period end there is nothing left to do for the sweep (the invoice is cut): never a candidate.
        downgradeEffectiveAt: {
          gt: late ? new Date(0) : now,
          lte: new Date(now.getTime() + SCHEDULED_PRICE_LEAD_MS),
        },
        tenant: { status: "ACTIVE", deletedAt: null },
      },
      select: { tenantId: true },
      orderBy: { downgradeEffectiveAt: "asc" },
    });
    return rows.map((r) => r.tenantId);
  }

  /**
   * The backup sweep body: apply every due tenant. One tenant that cannot be pushed (a lock collision, an
   * unreadable Stripe, an unsupported interval) is logged and never stops the rest; it is retried next tick.
   */
  async applyDue(now: Date = new Date()): Promise<{ pushed: number; held: number }> {
    return this.pushEach(await this.dueTenantIds(now), (id) => this.apply(id, now));
  }

  /**
   * W-3027: the sweep's push for ONE tenant, at once, by a caller that HOLDS the lock and has just saved a plan change:
   * within an hour of the renewal no sweep may come any more. Never throws; a failed push is left to the next sweep.
   * W-3058: between the renewal and the night job too. The save has just put the old plan's price back on the card, and
   * no sweep takes it off again. Stripe's own period end still guards a renewal it has not made yet.
   */
  async applyDueLocked(tenantId: string, now: Date = new Date()): Promise<void> {
    try {
      await this.pushEach(await this.dueTenantIds(now, tenantId, true), (id) =>
        this.applyLocked(id, now, true),
      );
    } catch (err) {
      this.logger.error(
        `Scheduled price tenant ${tenantId}: not checked after the save: ${(err as Error).message}`,
      );
    }
  }

  private async pushEach(
    tenantIds: string[],
    push: (tenantId: string) => Promise<ScheduledPriceOutcome>,
  ): Promise<{ pushed: number; held: number }> {
    let pushed = 0;
    let held = 0;
    for (const tenantId of tenantIds) {
      try {
        const out = await push(tenantId);
        if (out.applied) pushed++;
        else if (out.reason === "subscription_link_pending") {
          // W-1523 (R-396 MINOR b): a link-pending skip is a hold the next sweep retries, so it is counted and logged
          // as held, not left silent. It is expected, not a fault: warn, not error.
          held++;
          this.logger.warn(
            `Scheduled price change held back for tenant=${tenantId}: subscription_link_pending (retried next run)`,
          );
        }
      } catch (err) {
        held++;
        // W-1464 R-305 m4: a business the wall holds is expected, not a fault: warn, not error.
        const line = `Scheduled price change held back for tenant=${tenantId}: ${(err as Error).message}`;
        if (isLivePaymentsRefusal(err)) this.logger.warn(line);
        else this.logger.error(line);
      }
    }
    return { pushed, held };
  }

  /**
   * Has this tenant's scheduled downgrade price ALREADY been pushed onto its Stripe base item? True only when
   * the live monthly base item bills exactly the downgrade target's price (and that differs from the price of
   * the plan the tenant is on). The plan-price fan-out uses it, under the tenant-price lock, to leave ONLY such
   * tenants alone: syncing them would price Stripe from the plan they are leaving and revert the push. A tenant
   * whose downgrade is scheduled but NOT yet pushed must still be synced: its Stripe item bills the plan's old
   * price, and the catalog edit has to reach it (the later push, if the downgrade stands, overwrites it; if the
   * downgrade is cancelled it simply stays correct). Anything unreadable answers true - never revert blind.
   */
  async isDowngradePricePushed(tenantId: string): Promise<boolean> {
    try {
      const sub = await this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: {
          planKey: true,
          planVersionId: true,
          stripeSubId: true,
          priceOverrideMonthly: true,
          priceOverrideAnnual: true,
          priceOverridePlanKey: true,
          downgradeToPlanKey: true,
        },
      });
      if (
        !sub?.stripeSubId ||
        !sub.downgradeToPlanKey ||
        !sub.planKey ||
        !this.stripe.isConfigured
      ) {
        return false;
      }
      const version = await this.catalog.getVersionForTenant(sub.planVersionId);
      const kept = resolvePlanPrice(
        findPlanDefinition(version.definitions, sub.planKey),
        overrideOn(sub, sub.planKey),
      );
      let targetDef = findPlanDefinition(version.definitions, sub.downgradeToPlanKey);
      if (!targetDef) {
        const published = await this.catalog.getPublishedVersion();
        targetDef = published
          ? findPlanDefinition(published.definitions, sub.downgradeToPlanKey)
          : undefined;
      }
      const target = resolvePlanPrice(
        targetDef,
        overrideOn(onArrival(sub, targetDef), sub.downgradeToPlanKey),
      );
      if (!kept.ok || !target.ok) return true;
      const targetCents = toCents(target.monthly);
      if (targetCents === toCents(kept.monthly)) return false; // a custom fee: no lower price was pushed

      const stripeSub = await this.stripe.getSubscription(sub.stripeSubId, {
        expand: CHECKOUT_ADDON_EXPAND,
      });
      if (!isLiveStripeSubscriptionStatus(stripeSub?.status)) return false;
      const ids = await stripeAddonItemIds(this.prisma, tenantId, stripeSub);
      const base = stripeBaseItem(stripeSub, ids);
      const recurring = base?.price?.recurring;
      if (!base || ids.has(base.id) || recurring?.interval !== "month") return false;
      return base.price?.unit_amount === targetCents;
    } catch {
      return true;
    }
  }

  /**
   * The undo of {@link apply}: the tenant kept its plan (`resume()` = "Keep current plan") AFTER the lower price
   * had already been pushed for the renewal. If Stripe's base item still bills exactly the cleared target's price
   * (and the row now carries no schedule), put it back on the price of the plan the tenant is staying on - proration
   * `none`, so the renewal bills the plan they kept. Anything else (Stripe was never pushed, or something else
   * moved the price) is left alone. Under the same tenant-price lock, re-reading the row. Best-effort for the
   * caller (resume() has already committed): a failure is logged and ALERTED, never thrown to the tenant.
   */
  restoreAfterScheduleCleared(tenantId: string, clearedTargetPlanKey: string): Promise<void> {
    return this.restoreBestEffort(tenantId, clearedTargetPlanKey, () =>
      underTenantPriceLock(tenantId, () =>
        this.restoreIfPushedLocked(tenantId, clearedTargetPlanKey, { mustBeCleared: true }),
      ),
    );
  }

  /**
   * W-3027: the same undo before a caller that HOLDS the lock points the schedule at another plan or drops it without
   * changing the plan. Best effort too: that save never needed Stripe, so a failure is alerted, never thrown.
   */
  restoreBeforeRescheduleLocked(tenantId: string, scheduledTargetPlanKey: string): Promise<void> {
    return this.restoreBestEffort(tenantId, scheduledTargetPlanKey, () =>
      this.restoreIfPushedLocked(tenantId, scheduledTargetPlanKey, {
        mustBeCleared: false,
        audience: "admin",
      }),
    );
  }

  private async restoreBestEffort(
    tenantId: string,
    clearedTargetPlanKey: string,
    restore: () => Promise<void>,
  ): Promise<void> {
    try {
      await restore();
    } catch (err) {
      // W-1464 R-305 m3: a wall refusal is a hold, not a drift to reconcile.
      if (isLivePaymentsRefusal(err)) {
        await recordLivePaymentsHeld(
          { prisma: this.prisma, logger: this.logger },
          {
            tenantId,
            entityType: "tenant_subscription",
            entityId: tenantId,
            what: "restore of the kept plan price",
          },
        );
        return;
      }
      await markNeedsReconcile(
        { prisma: this.prisma, logger: this.logger },
        {
          tenantId,
          local: { clearedTargetPlanKey },
          error: err,
        },
      );
    }
  }

  /**
   * The same undo, for a caller that ALREADY holds the tenant-price lock and is about to disarm the schedule
   * itself (an upgrade or an admin plan edit while a downgrade is scheduled). It runs BEFORE that caller reads or
   * prorates Stripe's price: an early pre-renewal push left the base item on the LOWER price, and an upgrade
   * prorated from it would overcharge (old - lowered) x the remaining period. `mustBeCleared: false` because the
   * row still carries the schedule at this point. THROWS on any Stripe failure: the caller must not go on.
   */
  async restoreIfPushedLocked(
    tenantId: string,
    scheduledTargetPlanKey: string,
    opts: { mustBeCleared: boolean; audience?: PlanChangeAudience },
  ): Promise<void> {
    const sub = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        planKey: true,
        planVersionId: true,
        stripeSubId: true,
        priceOverrideMonthly: true,
        priceOverrideAnnual: true,
        priceOverridePlanKey: true,
        downgradeToPlanKey: true,
      },
    });
    // A re-scheduled downgrade will push its own target; nothing without a Stripe subscription or Stripe.
    if (!sub?.stripeSubId || !sub.planKey || !this.stripe.isConfigured) return;
    if (opts.mustBeCleared && sub.downgradeToPlanKey) return;
    // W-1523 (SA-1332 follow-up): a link-pending subscription's terms belong to its checkout; the base item is left
    // alone (the upgrade and the admin plan change refuse before reaching here; resume and cancel skip quietly).
    if (await isLinkPending(this.prisma, tenantId, sub.stripeSubId)) return;
    const version = await this.catalog.getVersionForTenant(sub.planVersionId);
    const keptDef = findPlanDefinition(version.definitions, sub.planKey);
    // The same resolution as apply(): a grandfathered pin that predates the target prices it from the published
    // catalog.
    let clearedDef = findPlanDefinition(version.definitions, scheduledTargetPlanKey);
    if (!clearedDef) {
      const published = await this.catalog.getPublishedVersion();
      clearedDef = published
        ? findPlanDefinition(published.definitions, scheduledTargetPlanKey)
        : undefined;
    }
    const kept = resolvePlanPrice(keptDef, overrideOn(sub, sub.planKey));
    const cleared = resolvePlanPrice(
      clearedDef,
      overrideOn(onArrival(sub, clearedDef), scheduledTargetPlanKey),
    );
    if (!kept.ok || !cleared.ok) {
      // A caller that is about to PRORATE from Stripe's price (an upgrade, an admin edit) must not go on blind.
      if (!opts.mustBeCleared) {
        throw new BadRequestException({
          code: API_ERROR_CODES.SCHEDULED_PRICE_CHANGE_REFUSED,
          // N4: a TENANT (the upgrade) sees fixed copy; an admin keeps the operator detail.
          message:
            opts.audience === "admin"
              ? "The price of the scheduled downgrade cannot be resolved, so Stripe's current price cannot be " +
                "verified before this change. Resolve the plan's price first."
              : SCHEDULED_PRICE_TENANT_REFUSED,
        });
      }
      return;
    }
    const keptCents = toCents(kept.monthly);
    const clearedCents = toCents(cleared.monthly);

    const stripeSub = await this.stripe.getSubscription(sub.stripeSubId, {
      expand: CHECKOUT_ADDON_EXPAND,
    });
    if (!isLiveStripeSubscriptionStatus(stripeSub?.status)) return;
    const addonIds = await stripeAddonItemIds(this.prisma, tenantId, stripeSub);
    const base = stripeBaseItem(stripeSub, addonIds);
    const recurring = base?.price?.recurring;
    if (
      !base ||
      addonIds.has(base.id) ||
      recurring?.interval !== "month" ||
      (recurring?.interval_count ?? 1) !== 1
    )
      return;
    // Only undo OUR push: Stripe bills the cleared target's price, or the amount the push itself noted.
    const cents = base.price?.unit_amount;
    const ours =
      cents === clearedCents ||
      stripeSub.metadata?.[PUSHED_PRICE_META] === `${sub.planKey}:${cents}`;
    if (!ours || cents === keptCents) return;

    // W-1464 R-282 M2: restoring a price changes what the subscription charges. Not a test business, before the
    // Stripe write (the reads above change nothing).
    await assertTenantLivePaymentsAllowed(this.prisma, tenantId);

    // A fresh key per restore: Stripe replays a repeated key for 24 h, which would swallow a SECOND legitimate
    // restore after another push. Replays are made harmless by the amount check above.
    const key = `${sub.stripeSubId}:scheduled-price-restore:${cents}-${keptCents}:${Date.now()}`;
    const productId = await ensurePlanProduct(
      this.stripe.client,
      sub.planKey,
      keptDef?.name ?? sub.planKey,
    );
    await this.stripe.updateSubscription(
      sub.stripeSubId,
      {
        items: [
          {
            id: base.id,
            price_data: {
              currency: typeof base.price?.currency === "string" ? base.price.currency : "usd",
              unit_amount: keptCents,
              recurring: { interval: "month" },
              product: productId,
            },
          },
        ],
        proration_behavior: "none",
        metadata: { [PUSHED_PRICE_META]: "" },
      },
      { idempotencyKey: key },
    );
    this.logger.log(
      `billing.scheduled_price.restore ${JSON.stringify({ tenantId, stripeSubId: sub.stripeSubId, idempotencyKey: key, fromCents: cents, toCents: keptCents })}`,
    );
  }

  private async applyLocked(
    tenantId: string,
    now: Date,
    late = false,
  ): Promise<ScheduledPriceOutcome> {
    const noop = (reason: string): ScheduledPriceOutcome => ({ applied: false, reason });
    // Everything below is built from THIS read, taken under the lock.
    const sub = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        planKey: true,
        planVersionId: true,
        stripeSubId: true,
        priceOverrideMonthly: true,
        priceOverrideAnnual: true,
        priceOverridePlanKey: true,
        downgradeToPlanKey: true,
        downgradeEffectiveAt: true,
        tenant: { select: { status: true, deletedAt: true } },
      },
    });
    if (!sub?.stripeSubId) return noop("no_stripe_subscription");
    if (!sub.downgradeToPlanKey || !sub.downgradeEffectiveAt) return noop("no_scheduled_downgrade");
    if (sub.tenant?.status !== "ACTIVE" || sub.tenant.deletedAt != null)
      return noop("tenant_inactive");
    // NEVER after the period end: by then Stripe has cut (or is cutting) the renewal invoice. `late` asks Stripe below.
    if (!late && sub.downgradeEffectiveAt.getTime() <= now.getTime()) return noop("period_ended");
    if (!this.stripe.isConfigured) return noop("stripe_not_configured");
    // W-1523 (SA-1332 follow-up): a link-pending subscription's terms belong to its checkout. The pre-renewal push is
    // skipped before any Stripe read and retried by the next hourly sweep, as the guarded price push does.
    if (await isLinkPending(this.prisma, tenantId, sub.stripeSubId))
      return noop("subscription_link_pending");

    const target = sub.downgradeToPlanKey;
    const fromVersion = await this.catalog.getVersionForTenant(sub.planVersionId);
    let version = fromVersion;
    let targetDef = findPlanDefinition(fromVersion.definitions, target);
    if (!targetDef) {
      // A grandfathered pin that predates the target plan: the published catalog prices it (as the flip does).
      const published = await this.catalog.getPublishedVersion();
      targetDef = published ? findPlanDefinition(published.definitions, target) : undefined;
      if (!published || !targetDef) return this.refuse(tenantId, "price_unresolvable", target);
      version = published;
    }
    const price = resolvePlanPrice(targetDef, overrideOn(onArrival(sub, targetDef), target));
    if (!price.ok) return this.refuse(tenantId, "price_unresolvable", target);

    let stripeSub: any;
    try {
      stripeSub = await this.stripe.getSubscription(sub.stripeSubId, {
        expand: CHECKOUT_ADDON_EXPAND,
      });
    } catch (err) {
      this.logger.error(
        `Scheduled price tenant ${tenantId}: Stripe read failed: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(PLAN_CHANGE_BILLING_FAILED);
    }
    if (isTerminalStripeSubscriptionStatus(stripeSub?.status))
      return noop(`subscription_${stripeSub?.status}`);
    if (!isLiveStripeSubscriptionStatus(stripeSub?.status))
      return noop(`subscription_${stripeSub?.status}`);

    const addonIds = await stripeAddonItemIds(this.prisma, tenantId, stripeSub);
    const base = stripeBaseItem(stripeSub, addonIds);
    if (!base || addonIds.has(base.id)) return this.refuse(tenantId, "no_base_item", target);

    // Stripe's own clock too: if the renewal is already behind us there is nothing to schedule.
    const period = stripeSubscriptionPeriod(stripeSub, addonIds);
    // Not readable: the date on the row counts.
    const renewsAt = period?.periodEnd ?? sub.downgradeEffectiveAt;
    if (renewsAt.getTime() <= now.getTime()) return noop("period_ended");
    // W-3027: the coming renewal still belongs to the plan being left. Same day-snap as the invoice, and its tolerance
    // mid-month; a later webhook or the sweep pushes for the renewal on the change's date.
    if (
      period &&
      snapToBoundary(sub.downgradeEffectiveAt).getTime() -
        snapToBoundary(period.periodEnd).getTime() >
        SNAP_MS
    )
      return noop("renewal_before_change");

    const recurring = base.price?.recurring;
    if (recurring?.interval !== "month" || (recurring?.interval_count ?? 1) !== 1) {
      throw new BadRequestException({
        code: API_ERROR_CODES.SCHEDULED_PRICE_CHANGE_REFUSED,
        message:
          "A scheduled downgrade price can only be applied to a monthly subscription " +
          `(this item bills every ${recurring?.interval_count ?? 1} ${recurring?.interval ?? "?"}). ` +
          "Change the price in Stripe by hand before the renewal.",
      });
    }
    const priorAmountCents = base.price?.unit_amount;
    if (!Number.isInteger(priorAmountCents))
      return this.refuse(tenantId, "unreadable_base_price", target);

    const amountCents = toCents(price.monthly);
    // The marker: Stripe already bills the target amount (a replay, a second trigger, a custom fee whose price
    // does not change). Nothing to send.
    if (priorAmountCents === amountCents) return noop("already_applied");

    // W-1464 R-282 M2: a price push changes what the subscription charges. Not a test business, before the Stripe
    // write (the sweep logs a refusal as a held tenant and carries on).
    await assertTenantLivePaymentsAllowed(this.prisma, tenantId);

    // The key names the STATE it moves from and to: the (prior, new) amounts AND the item's current Price id. A
    // push, a restore and a re-push of the same schedule repeat the amounts but not the Price id (an inline
    // price_data mints a new Price every update), so Stripe never replays the first one's cached result.
    // A per-apply() NONCE ends the key: Stripe caches even a 5xx under a key for 24 h, so a key that repeats
    // ACROSS requests (the same state read again after a failed push) would replay the cached error and the
    // renewal would go out at the old price. The nonce is minted once here, so the in-attempt retry below
    // (lost response) still reuses the SAME key and is replayed, not applied twice.
    const nonce = randomUUID();
    const key = `${sub.stripeSubId}:scheduled-price:${sub.downgradeEffectiveAt.toISOString()}:${version.id}:${target}:${priorAmountCents}-${amountCents}:${base.price?.id ?? "-"}:${nonce}`;
    try {
      const productId = await ensurePlanProduct(this.stripe.client, target, targetDef.name);
      this.logger.log(
        `billing.scheduled_price.push ${JSON.stringify({
          tenantId,
          stripeSubId: sub.stripeSubId,
          idempotencyKey: key,
          targetPlanKey: target,
          targetPlanVersionId: version.id,
          priorAmountCents,
          basePriceCents: amountCents,
          proration: "none",
          periodEnd: sub.downgradeEffectiveAt.toISOString(),
        })}`,
      );
      // ONE attempt = one key, computed above from the state read BEFORE this call. The params and the key are
      // built once and every send of THIS attempt reuses them verbatim - never recomputed from a later re-read.
      const params = {
        items: [
          {
            id: base.id,
            price_data: {
              currency: typeof base.price?.currency === "string" ? base.price.currency : "usd",
              unit_amount: amountCents,
              recurring: { interval: "month" as const },
              product: productId,
            },
          },
        ],
        proration_behavior: "none" as const,
        metadata: { [PUSHED_PRICE_META]: `${sub.planKey}:${amountCents}` },
      };
      const send = () =>
        this.stripe.updateSubscription(sub.stripeSubId as string, params, { idempotencyKey: key });
      try {
        await send();
      } catch (first) {
        // A lost response is not a failed update: Stripe may have applied it. Re-read; if the item already bills
        // the target the attempt is done. Otherwise (or if Stripe cannot be read) retry ONCE under the SAME key:
        // if the first send landed, Stripe replays it (no second application); if not, this one applies it.
        this.logger.warn(
          `Scheduled price tenant ${tenantId}: the push reported a failure (${(first as Error).message}) - verifying, then retrying under the same key ${key}`,
        );
        const live = await this.stripe
          .getSubscription(sub.stripeSubId, { expand: CHECKOUT_ADDON_EXPAND })
          .catch(() => null);
        const liveBase = live ? stripeBaseItem(live, addonIds) : undefined;
        if (liveBase?.price?.unit_amount !== amountCents) await send();
      }
    } catch (err) {
      this.logger.error(
        `Scheduled price tenant ${tenantId}: Stripe push failed: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(PLAN_CHANGE_BILLING_FAILED);
    }
    return { applied: true, amountCents, priorAmountCents: priorAmountCents as number, key };
  }

  private refuse(tenantId: string, reason: string, target: string): never {
    this.logger.error(
      `Scheduled price tenant ${tenantId}: cannot apply the downgrade to ${target} (${reason})`,
    );
    throw new BadRequestException({
      code: API_ERROR_CODES.SCHEDULED_PRICE_CHANGE_REFUSED,
      message: `The scheduled downgrade price cannot be applied (${reason}).`,
    });
  }
}
