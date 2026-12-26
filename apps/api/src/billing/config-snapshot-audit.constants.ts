import type { ConfigSnapshotHeld } from "@routeflow/types";
import type { Prisma } from "@prisma/client";

/**
 * The audit action for an entitlement-config restore, written by BOTH paths so the admin UI reads
 * one shape: the automatic restore on a re-upgrade (inside the plan-change transaction, by
 * `PlanTransitionConfigService`) and the super-admin "Restore now" (by the platform-admin
 * controller, where it is `AdminAuditAction.CONFIG_SNAPSHOT_RESTORED` — pinned equal by spec).
 * `meta` carries `snapshotId`, `restoredToPlanKey` and `report` {restored, skipped, keptNewer,
 * unchanged} — no migration: the report lives in the existing audit trail.
 */
export const CONFIG_SNAPSHOT_RESTORED_ACTION = "CONFIG_SNAPSHOT_RESTORED";

/**
 * BO-13: a PARTIAL restore — it HELD the delivery-method row (orders with the carrier, or own delivery
 * with no fleet), so the snapshot was NOT stamped restored and stays claimable. Same `meta` as
 * {@link CONFIG_SNAPSHOT_RESTORED_ACTION} (`report.skipped` counts the held row) plus `held`. It is a
 * SEPARATE action on purpose: the admin list reads exactly one RESTORED row per restored snapshot
 * (`take = restoredIds.length`, #2226), and a snapshot held on several runs would crowd that read.
 */
export const CONFIG_SNAPSHOT_RESTORE_HELD_ACTION = "CONFIG_SNAPSHOT_RESTORE_HELD";

/** The `held` entries as audit `meta` JSON (no `undefined` keys — Prisma's JSON input forbids them); `{}` when none. */
export function heldAuditMeta(
  held: readonly ConfigSnapshotHeld[],
): Record<string, Prisma.InputJsonValue> {
  if (held.length === 0) return {};
  return {
    held: held.map((h) =>
      h.kind === "override"
        ? { kind: h.kind, featureKey: h.featureKey, overrideKind: h.overrideKind, reason: h.reason }
        : h.kind === "invoice_switch"
          ? { ...h }
          : {
              kind: h.kind,
              featureKey: h.featureKey,
              from: h.from,
              to: h.to,
              reason: h.reason,
              ...(h.count === undefined ? {} : { count: h.count }),
            },
    ),
  };
}

/**
 * Stripe checkout bookkeeping written into the existing audit trail (no migration), only while the
 * snapshot flag is on. `APPLIED` (entityType `stripe_checkout_session`, entityId = the session id)
 * is the processed-session record: a redelivered `checkout.session.completed` finds it and does
 * nothing, so a late redelivery can never re-run an old plan change over a newer one. `STALE` marks
 * a checkout whose plan change was NOT applied because a downgrade committed after the session was
 * created; `HOOK_FAILED` is the alarm row when the plan-transition hook fails a paid checkout.
 */
export const STRIPE_CHECKOUT_ENTITY = "stripe_checkout_session";
export const STRIPE_CHECKOUT_APPLIED_ACTION = "STRIPE_CHECKOUT_APPLIED";
/**
 * W-2917: everything after an APPLIED row is done too (activation, add-ons, price, coupon, catch-up claim). An APPLIED row
 * whose meta holds `from` (the business's state when it was applied) and that has no FINISHED row broke off halfway: the
 * job, the return and a late message carry on with it. A row without `from` is from before this and counts as finished.
 */
export const STRIPE_CHECKOUT_FINISHED_ACTION = "STRIPE_CHECKOUT_FINISHED";
/** W-2917: staff were told, once per session, of a card payment the job leaves to them. Decides nothing for Stripe's message. */
export const STRIPE_CHECKOUT_LEFT_TO_STAFF_ACTION = "STRIPE_CHECKOUT_LEFT_TO_STAFF";
/** W-2917's release: staff or the business may have acted since on a payment lost before it, so the job only tells staff. */
export const LOST_CHECKOUTS_SINCE_S = Date.parse("2026-12-24T02:00:00Z") / 1000;
/**
 * SA-774 (card first, then active): a checkout LINKS a Stripe subscription to the tenant without activating it.
 * The LINKED marker (entityType `STRIPE_CHECKOUT_LINK`, entityId = the Stripe subscription id, meta carries the
 * session id and the pick) stays "link-pending" until the ACTIVATED marker (`STRIPE_CHECKOUT_APPLIED_ACTION`,
 * keyed by the session id, which now means "activated"; legacy rows already do) exists or the link is unlinked.
 */
export const STRIPE_CHECKOUT_LINK_ENTITY = "STRIPE_CHECKOUT_LINK";
export const STRIPE_CHECKOUT_LINKED_ACTION = "STRIPE_CHECKOUT_LINKED";
export const STRIPE_CHECKOUT_UNLINKED_ACTION = "STRIPE_CHECKOUT_UNLINKED";
export const STRIPE_CHECKOUT_STALE_ACTION = "STRIPE_CHECKOUT_PLAN_SKIPPED_STALE";
/** A checkout session refused outright (unknown tenant / a customer that is not the tenant's). */
export const STRIPE_CHECKOUT_REFUSED_ACTION = "STRIPE_CHECKOUT_REFUSED";
/**
 * P0 hotfix (SA-774r2 follows): the notice row of a checkout whose bank debit FAILED
 * (`checkout.session.async_payment_failed`). One row per session; nothing is activated or cancelled by it yet.
 */
export const STRIPE_CHECKOUT_ASYNC_FAILED_ACTION = "STRIPE_CHECKOUT_ASYNC_PAYMENT_FAILED";
/**
 * B1158: a paid checkout PARKED (not applied, nothing cancelled) because the tenant's previous subscription it
 * would supersede has a bank payment (ACH/SEPA PaymentIntent) still `processing`. Keyed by the session id; the
 * hourly sweep (`billing.reconcileParkedCheckouts`) re-runs the checkout handling for every row that has no
 * `STRIPE_CHECKOUT_PARK_RESOLVED` row, and writes ONE `STRIPE_CHECKOUT_PARK_ESCALATED` row (with its platform
 * notice) when a park is still open after PARKED_CHECKOUT_ESCALATE_AFTER_DAYS.
 */
export const STRIPE_CHECKOUT_PAYMENT_PROCESSING_ACTION = "STRIPE_CHECKOUT_PAYMENT_PROCESSING";
/** F2: the price pushed to a subscription right after its checkout completed (an override saved mid-session). */
export const STRIPE_CHECKOUT_PRICE_RESYNC_ACTION = "STRIPE_CHECKOUT_PRICE_RESYNC";
export const STRIPE_CHECKOUT_PARK_RESOLVED_ACTION = "STRIPE_CHECKOUT_PARK_RESOLVED";
export const STRIPE_CHECKOUT_PARK_ESCALATED_ACTION = "STRIPE_CHECKOUT_PARK_ESCALATED";
export const PARKED_CHECKOUT_ESCALATE_AFTER_DAYS = 10;
/**
 * The STICKY decision that a completed checkout session is a DUPLICATE (a second paid session for a tenant that
 * already has a live subscription, or one paid after the tenant moved to manual invoicing). Written, keyed by
 * the session id, BEFORE the duplicate subscription is cancelled; a redelivery reads it first and only retries
 * the cancel — it never re-judges.
 */
export const STRIPE_CHECKOUT_DUPLICATE_ACTION = "STRIPE_CHECKOUT_DUPLICATE";
/** An automatic restore that failed or was abandoned: the plan change went ahead without it. */
export const CONFIG_SNAPSHOT_RESTORE_FAILED_ACTION = "CONFIG_SNAPSHOT_RESTORE_FAILED";
export const STRIPE_CHECKOUT_HOOK_FAILED_ACTION = "STRIPE_CHECKOUT_HOOK_FAILED";
/** W-2917: ending a business's card payments (`end-card-billing.ts`). */
export const CARD_BILLING_END_ENTITY = "card_billing_end";
/** The open row: `entityId` = the released subscription id (null = only pay pages to close). */
export const CARD_BILLING_STILL_TO_END_ACTION = "CARD_BILLING_STILL_TO_END";
/** The resolution: `entityId` = the open row's own id. */
export const CARD_BILLING_ENDED_ACTION = "CARD_BILLING_ENDED";
