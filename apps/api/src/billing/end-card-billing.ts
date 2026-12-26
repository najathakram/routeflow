import { Injectable, Logger } from "@nestjs/common";
import type { AuditLog, Prisma } from "@prisma/client";
import { LeaderCron } from "../common/cron-lock";
import { PrismaService } from "../prisma/prisma.service";
import { isStripeResourceMissing } from "./addon.service";
import type { BillingEventService } from "./billing-event.service";
import {
  CARD_BILLING_END_ENTITY,
  CARD_BILLING_ENDED_ACTION,
  CARD_BILLING_STILL_TO_END_ACTION,
} from "./config-snapshot-audit.constants";
import { applyCouponStateTx } from "./coupon-state";
import { NO_COUPON } from "./coupon-unbilled";
import { writeUnlinkedMarker } from "./link-pending";
import { underSlotLock, type SlotDeps } from "./open-checkout-session";
import { TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS } from "./price-lock";
import { isTerminalStripeSubscriptionStatus, stripeRefId } from "./stripe-period";
import { StripeService } from "./stripe.service";
import { updateAddonRowsTx, type AddonActor } from "./tenant-addon-writer";

/**
 * W-2917 P2: the ONE way a business stops paying by card because of something a person did (staff recorded a payment,
 * the trial was ended or extended). It never refuses that action:
 *  1. `openCardBillingEndTx`, in the action's own transaction: the stored subscription id is released (so Stripe's
 *     later "deleted" message matches no business and cannot lock the one that just paid) and an OPEN audit row says
 *     what is still to end at Stripe.
 *  2. `finishCardBillingEnd`, after the commit: ends it at Stripe and writes the row that resolves the open one.
 *  3. `EndCardBillingJob`, hourly: repeats step 2 for every open row that has no resolution.
 */

const logger = new Logger("EndCardBilling");
/** A pay page lives at most a day; one finished yesterday can still be waiting for its webhook. */
const PAGE_WINDOW_S = 2 * 86_400;
const HOUR_MS = 3_600_000;

/** The open row, handed from the transaction to {@link finishCardBillingEnd}. */
export type CardBillingEnd = Pick<AuditLog, "id" | "tenantId" | "entityId" | "meta" | "createdAt">;

/** Ends a subscription at Stripe now. True = it is over (ended by this call, already over, or gone); false = unknown. */
export async function endStripeSubscriptionNow(
  stripe: StripeService,
  ...args: Parameters<StripeService["cancelSubscription"]>
): Promise<boolean> {
  try {
    await stripe.cancelSubscription(...args);
    return true;
  } catch (err) {
    if (isStripeResourceMissing(err)) return true;
    // B408: cancelling an already-over subscription is a plain 400, so its status is re-read, never the message.
    return stripeSubscriptionIsOver(stripe, args[0]);
  }
}

/** Whether Stripe says a subscription is over or gone; false = live, or unknown. */
export async function stripeSubscriptionIsOver(stripe: StripeService, subId: string) {
  try {
    return isTerminalStripeSubscriptionStatus((await stripe.getSubscription(subId))?.status);
  } catch (readErr) {
    return isStripeResourceMissing(readErr);
  }
}

/**
 * Drops the stored subscription id and the coupon columns that came with it, in the caller's transaction (Tenant lock
 * held). Scoped to that id, so a subscription stored meanwhile is never touched. Returns whether it was still stored.
 */
export async function releaseStripeSubscriptionTx(
  tx: Prisma.TransactionClient,
  events: BillingEventService,
  tenantId: string,
  stripeSubId: string,
): Promise<boolean> {
  const { count } = await tx.tenantSubscription.updateMany({
    where: { tenantId, stripeSubId },
    data: { stripeSubId: null },
  });
  if (count === 0) return false;
  // SA-736r M5: `couponFull` never outlives its Stripe subscription.
  await applyCouponStateTx(tx, events, tenantId, NO_COUPON, {
    reason: "stripe_sub_released",
    tenantLockHeld: true,
  });
  return true;
}

/**
 * Step 1, inside the action's transaction with the Tenant row locked. Null = nothing to end: Stripe is not set up here,
 * the business never had a Stripe customer, or a catch-up claim owns its subscription.
 */
export async function openCardBillingEndTx(
  tx: Prisma.TransactionClient,
  d: { stripe: StripeService | undefined; events: BillingEventService },
  a: {
    tenantId: string;
    /** `trial_extended` closes pay pages only: a subscription, or a page already paid, is the person's own choice. */
    door: "manual_activation" | "trial_cancelled" | "trial_extended";
    actor: AddonActor;
    /** The door itself already ended a link whose card or bank payment was still clearing. */
    paymentStarted?: boolean;
  },
): Promise<CardBillingEnd | null> {
  if (!d.stripe?.isConfigured) return null;
  const sub = await tx.tenantSubscription.findUnique({
    where: { tenantId: a.tenantId },
    select: { stripeCustomerId: true, stripeSubId: true, catchupState: true },
  });
  if (!sub || sub.catchupState || !(sub.stripeCustomerId || sub.stripeSubId)) return null;
  const subId = a.door === "trial_extended" ? null : sub.stripeSubId;
  let paymentStarted = a.paymentStarted === true;
  if (subId) {
    if (await writeUnlinkedMarker(tx, a.tenantId, subId, { reason: a.door })) paymentStarted = true;
    await releaseStripeSubscriptionTx(tx, d.events, a.tenantId, subId);
    // The add-ons stay on. Only their Stripe item ids go: the items end with the subscription.
    await updateAddonRowsTx(tx, d.events, {
      where: { tenantId: a.tenantId, active: true, stripeItemId: { not: null } },
      data: { stripeItemId: null },
      actor: a.actor,
    });
  }
  return tx.auditLog.create({
    data: {
      tenantId: a.tenantId,
      userId: a.actor.id,
      action: CARD_BILLING_STILL_TO_END_ACTION,
      entityType: CARD_BILLING_END_ENTITY,
      entityId: subId,
      meta: { door: a.door, paymentStarted },
    },
  });
}

/**
 * Step 2, after the commit, and the job's retry. Ends the released subscription, closes the pay pages opened before
 * the action, and ends the subscription of one that was finished but not applied yet (its webhook then finds it
 * cancelled and applies nothing). Only what is OLDER than the action is touched: a page opened since is a new choice.
 * True = card payments were ended; false = there were none; "pending" = Stripe did not confirm, the job goes on;
 * "payment_started" = as true or "pending", and a payment made before the action can still arrive (never applied here).
 */
export async function finishCardBillingEnd(
  d: SlotDeps,
  row: CardBillingEnd | null,
): Promise<boolean | "pending" | "payment_started"> {
  if (!row?.tenantId) return false;
  const tenantId = row.tenantId;
  const meta = row.meta as { door?: string; paymentStarted?: boolean } | null;
  const paidPagesToo = meta?.door !== "trial_extended";
  let paymentStarted = meta?.paymentStarted === true;
  const ended = new Set<string>();
  const end = async (subId: string) => {
    if (ended.has(subId)) return;
    // Its payment was applied while Stripe did not answer us: they pay by card again, so it stays.
    const now = await d.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: { stripeSubId: true },
    });
    if (now?.stripeSubId === subId) return;
    // The hour is in the key because Stripe replays a failed answer for the same key for a day.
    const idempotencyKey = `end-card-billing:${subId}:${Math.floor(Date.now() / HOUR_MS)}`;
    const params = { prorate: false, invoice_now: false };
    if (!(await endStripeSubscriptionNow(d.stripe, subId, params, { idempotencyKey })))
      throw new Error(`subscription ${subId} not confirmed ended`);
    ended.add(subId);
  };
  try {
    return await underSlotLock(
      tenantId,
      async () => {
        const resolved = await d.prisma.auditLog.findFirst({
          where: {
            entityType: CARD_BILLING_END_ENTITY,
            entityId: row.id,
            action: CARD_BILLING_ENDED_ACTION,
          },
          select: { id: true },
        });
        if (resolved) return paymentStarted ? "payment_started" : row.entityId !== null;
        if (row.entityId) await end(row.entityId);
        const sub = await d.prisma.tenantSubscription.findUnique({
          where: { tenantId },
          select: { stripeCustomerId: true },
        });
        if (sub?.stripeCustomerId) {
          const at = Math.ceil(row.createdAt.getTime() / 1000);
          const sessions = d.stripe.client.checkout.sessions;
          const pages = await sessions.list({
            customer: sub.stripeCustomerId,
            created: { gte: at - PAGE_WINDOW_S, lte: at },
            limit: 100,
          });
          if (pages.has_more) throw new Error("more than 100 pay pages in two days");
          for (const s of pages.data) {
            if (s.metadata?.tenantId !== tenantId) continue;
            if (s.status === "open") await sessions.expire(s.id);
            const paidSubId = s.status === "complete" ? stripeRefId(s.subscription) : null;
            if (!paidSubId || !paidPagesToo) continue;
            await end(paidSubId);
            // One that was the stored subscription was applied, so its payment was right, unless it was still clearing.
            const stored = await d.prisma.auditLog.findFirst({
              where: { tenantId, action: CARD_BILLING_STILL_TO_END_ACTION, entityId: paidSubId },
              orderBy: { createdAt: "desc" },
            });
            const clearing = (stored?.meta as typeof meta)?.paymentStarted === true;
            if (ended.has(paidSubId) && (!stored || clearing)) paymentStarted = true;
          }
        }
        await d.prisma.auditLog.create({
          data: {
            tenantId,
            action: CARD_BILLING_ENDED_ACTION,
            entityType: CARD_BILLING_END_ENTITY,
            entityId: row.id,
            meta: { endedSubscriptionIds: [...ended] },
          },
        });
        return paymentStarted ? "payment_started" : ended.size > 0;
      },
      TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS,
    );
  } catch (err) {
    logger.warn(
      `tenant ${tenantId}: card billing still to end (${(err as Error)?.message}), retried hourly`,
    );
    return paymentStarted ? "payment_started" : "pending";
  }
}

@Injectable()
export class EndCardBillingJob {
  private readonly logger = new Logger(EndCardBillingJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
  ) {}

  /** Finishes what a person's action could not end at Stripe. Only businesses with an open row are ever touched. */
  @LeaderCron("0 * * * *", "billing.endCardBilling")
  async endCardBilling(): Promise<void> {
    return this.prisma.forSystem("billing: finish ending card payments", async () => {
      if (!this.stripe.isConfigured) return;
      const open = await this.prisma.$queryRaw<CardBillingEnd[]>`
        SELECT a."id", a."tenantId", a."entityId", a."meta", a."createdAt"
        FROM "AuditLog" a
        WHERE a."entityType" = ${CARD_BILLING_END_ENTITY}
          AND a."action" = ${CARD_BILLING_STILL_TO_END_ACTION}
          AND NOT EXISTS (
            SELECT 1 FROM "AuditLog" r
            WHERE r."entityType" = a."entityType" AND r."entityId" = a."id"
              AND r."action" = ${CARD_BILLING_ENDED_ACTION}
          )
        ORDER BY a."createdAt" ASC`;
      const d = { prisma: this.prisma, stripe: this.stripe };
      for (const row of open) await finishCardBillingEnd(d, row);
      // Businesses paid by hand that still store a subscription from before this shipped: counted, never swept.
      if (new Date(Date.now()).getUTCHours() === 0) {
        const count = await this.prisma.tenantSubscription.count({
          where: { externalPayment: true, stripeSubId: { not: null } },
        });
        this.logger.log(`${count} businesses paid by hand still store a card subscription`);
      }
    });
  }
}
