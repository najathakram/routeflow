import { PrismaService } from "../prisma/prisma.service";
import { catalogNameResolver } from "./catalog-display-name";
import type { Prisma } from "@prisma/client";
import { BadGatewayException } from "@nestjs/common";
import { fromCents } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { writeAdminNotice } from "./manual-invoice-notice";
import { normalizePlanKey } from "./plan-catalog.constants";
import { stripeRefId } from "./stripe-period";
import { resolvePlanPrice } from "./plan-price";
import { overrideOn, type SpecialPriceRow } from "./price-override";
import { BillingEventService } from "./billing-event.service";
import { updateAddonRowsTx } from "./tenant-addon-writer";
import { lockTenantForLedger } from "./addon-ledger";
import {
  addonsEnteringInclusion,
  stopBillingIncludedAddonsTx,
  noPushCtx,
  type AddonRowLike,
  type AddonSkuDef,
  type PlanChangeCtx,
} from "./addon-inclusion";
import { clearNeedsReconcile, markNeedsReconcile } from "./needs-reconcile";
import {
  PLAN_CHANGE_NEEDS_SUPPORT,
  pushPlanChange,
  revertPlanChange,
  type DeletableAddonItem,
  type PlanChangeAudience,
  type PlanChangeDeps,
  type PlanChangeProration,
  type PlanChangePush,
} from "./plan-change-stripe";

/**
 * SA-733r [M7]: the Stripe-first shape the tenant upgrade and the admin plan edit share. (A scheduled
 * downgrade's price does NOT use it: it is pushed before the renewal invoice - R1 Option B - by
 * scheduled-price-change.ts, never from the 02:00 sweep.)
 *
 *   1. `beginStripeFirstPlanChange` pushes the RESOLVED price (override beats the plan price) to Stripe, with
 *      the included add-on items deleted in the same update (plan-change-stripe.ts);
 *   2. the caller starts its own local write (a transaction reading `flow.ctx`, calling `flow.stopBillingIncludedAddons`);
 *   3. `flow.settle(write)`: if that write throws for ANY reason, Stripe is put back (one compensating
 *      update), the add-on pointers a re-created item changed are rewritten, and the original error is
 *      rethrown. If the compensation fails, `markNeedsReconcile` raises the alert — Stripe is never left
 *      silently ahead.
 *
 * A tenant with no Stripe subscription (or Stripe off) skips step 1: no Stripe read, no extra query.
 */

export interface PlanChangeFlowDeps extends Omit<PlanChangeDeps, "stripe"> {
  prisma: PrismaService;
  /** Absent in an environment without Stripe wired (a spec, a script): the push is skipped. */
  stripe?: PlanChangeDeps["stripe"] | null;
  /** SA-788: the writer's event emitter for the revert pointer (default: one over `prisma`). */
  events?: BillingEventService;
}

export interface PlanChangeFlowArgs {
  tenantId: string;
  stripeSubId: string | null | undefined;
  /** Who asked (the audit row of a stripe-ahead outcome carries it); null for the system (the cron). */
  actorId?: string | null;
  targetPlanKey: string;
  targetPlanVersionId: string;
  targetPlanName: string;
  /** The RESOLVED price; null when the target has no catalog price and the row no override. */
  price: { monthly: number; annual: number } | null;
  /** True when `price` is null because a price is not a finite number (not because none is set): the push says so. */
  priceInvalid?: boolean;
  proration: PlanChangeProration;
  /**
   * An upgrade stops billing the add-ons the new plan includes (B1103 / SA-786: the rows stay ON at $0); a
   * downgrade or same-rank change does not.
   */
  stopBillingAddons: boolean;
  /** The target plan's catalog version SKUs. */
  addonSkus: readonly AddonSkuDef[];
  /** The plan being left and the version it is judged by: a row it already included is not touched again. */
  fromPlanKey?: string | null;
  fromAddonSkus?: readonly AddonSkuDef[];
  localState?: Record<string, unknown>;
  /** N4: who reads an error from this change (default: the tenant). An admin's own edit says "admin". */
  audience?: PlanChangeAudience;
}

/** `settle`'s outcome when the local write reported failure but the row is already on the target plan. */
export const PLAN_CHANGE_LANDED: unique symbol = Symbol("plan-change-landed");

/** A plan change whose Stripe half has run: the context for the local write, and its compensation. */
export interface StripeFirstPlanChange {
  /** What Stripe settled — the ledger event records its idempotency key. */
  ctx: PlanChangeCtx;
  /**
   * B1103 / SA-786, INSIDE the local write's transaction: stop billing the add-ons the new plan newly includes
   * (a no-op unless the flow was begun with `stopBillingAddons`). The rows stay active at $0.
   */
  stopBillingIncludedAddons(
    tx: Prisma.TransactionClient,
    events: BillingEventService,
    o: { manualPay: boolean; tenantLabel: string; actorId?: string | null },
  ): Promise<unknown>;
  /**
   * Await the local write through this. Resolves {@link PLAN_CHANGE_LANDED} (not the write's value) when the
   * write threw but the row is verifiably ON the target plan (a lost commit acknowledgement): the caller must
   * carry on as if it succeeded. If it rejects (for ANY reason) and Stripe was pushed, Stripe is put
   * back before the SAME error is rethrown. The write is started by the caller, so its code keeps its shape.
   */
  settle<T>(write: Promise<T>): Promise<T | typeof PLAN_CHANGE_LANDED>;
}

export async function beginStripeFirstPlanChange(
  deps: PlanChangeFlowDeps,
  a: PlanChangeFlowArgs,
): Promise<StripeFirstPlanChange> {
  const { prisma, logger } = deps;
  const stopWith =
    (ctx: PlanChangeCtx): StripeFirstPlanChange["stopBillingIncludedAddons"] =>
    (tx, events, o) =>
      a.stopBillingAddons
        ? stopBillingIncludedAddonsTx(tx, events, {
            tenantId: a.tenantId,
            fromPlanKey: a.fromPlanKey,
            fromAddonSkus: a.fromAddonSkus,
            toPlanKey: a.targetPlanKey,
            toPlanName: a.targetPlanName,
            addonSkus: a.addonSkus,
            ctx,
            actorKind: a.audience === "admin" ? "PLATFORM_ADMIN" : "TENANT_USER",
            ...o,
          })
        : Promise.resolve([]);
  if (!a.stripeSubId || !deps.stripe) {
    // No stored subscription: every item pointer is stale. A stored one without a Stripe client stays strict.
    const noPush = noPushCtx(a.stripeSubId);
    return {
      ctx: noPush,
      stopBillingIncludedAddons: stopWith(noPush),
      settle: (write) => write,
    };
  }
  const stripe = deps.stripe;

  const rows = (await prisma.tenantAddon.findMany({
    where: { tenantId: a.tenantId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  })) as unknown as AddonRowLike[];
  const knownAddonItemIds = new Set(
    rows.map((r) => r.stripeItemId).filter((id): id is string => !!id),
  );
  const deleteItems: DeletableAddonItem[] = a.stopBillingAddons
    ? addonsEnteringInclusion(
        rows,
        a.fromAddonSkus ?? a.addonSkus,
        a.fromPlanKey,
        a.addonSkus,
        a.targetPlanKey,
      )
        .filter((r) => !r.isComp && r.stripeItemId) // a comp row owns no billed item: no Stripe call
        .map((r) => ({ itemId: r.stripeItemId as string, rowId: r.id }))
    : [];

  const push = await pushPlanChange(
    { stripe, logger, prisma },
    {
      tenantId: a.tenantId,
      stripeSubId: a.stripeSubId,
      targetPlanKey: a.targetPlanKey,
      targetPlanVersionId: a.targetPlanVersionId,
      planName: a.targetPlanName,
      price: a.price,
      priceInvalid: a.priceInvalid,
      proration: a.proration,
      knownAddonItemIds,
      deleteItems,
      fromPlanKey: a.fromPlanKey,
      localState: a.localState,
      audience: a.audience,
    },
  );

  const ctx: PlanChangeCtx = {
    pushed: push.pushed,
    settledItemIds: push.settledItemIds,
    idempotencyKey: push.key,
    proration: push.proration,
    live: push.live,
    priceCents: push.revert?.baseChanged ? push.newAmountCents : undefined,
  };
  return {
    ctx,
    stopBillingIncludedAddons: stopWith(ctx),
    settle: async (write) => {
      try {
        const out = await write;
        // N4: the local half landed - Stripe and the row agree again, so this attempt's flag comes down.
        await clearNeedsReconcile({ prisma, logger }, a.tenantId, push.reconcile);
        return out;
      } catch (err) {
        if (push.pushed) {
          const outcome = await compensate(
            { prisma, stripe, logger, events: deps.events },
            push,
            a,
            err,
          );
          // landed = the row is on the target; reverted = Stripe is back on the prior items: both agree again.
          // skipped / Stripe-ahead keep the flag (markNeedsReconcile raised it).
          if (outcome === "landed" || outcome === "reverted") {
            await clearNeedsReconcile({ prisma, logger }, a.tenantId, push.reconcile);
          }
          if (outcome === "landed") return PLAN_CHANGE_LANDED;
        }
        throw err;
      }
    },
  };
}

/** `begin` + the local write + `settle`, for a caller whose write is a closure over the context. */
export async function runStripeFirstPlanChange<T>(
  deps: PlanChangeFlowDeps,
  a: PlanChangeFlowArgs,
  commit: (ctx: PlanChangeCtx) => Promise<T>,
): Promise<T> {
  const flow = await beginStripeFirstPlanChange(deps, a);
  const out = await flow.settle(commit(flow.ctx));
  if (out === PLAN_CHANGE_LANDED)
    throw new Error("plan change landed; its value is not recoverable here");
  return out;
}

async function compensate(
  deps: PlanChangeFlowDeps & { stripe: PlanChangeDeps["stripe"] },
  push: PlanChangePush,
  a: PlanChangeFlowArgs,
  cause: unknown,
): Promise<"landed" | "reverted" | "skipped"> {
  const { prisma, stripe, logger } = deps;
  const alert = (error: unknown) =>
    markNeedsReconcile(
      { prisma, logger },
      {
        tenantId: a.tenantId,
        stripeSubId: push.stripeSubId,
        key: push.key,
        local: a.localState,
        stripe: {
          pushedPlanKey: a.targetPlanKey,
          pushedAmountCents: push.newAmountCents,
          proration: push.proration,
          priorItems: push.revert,
          localWriteError: cause instanceof Error ? cause.message : String(cause),
        },
        error,
      },
    );
  // A revert is only safe if Stripe still holds exactly what THIS push wrote and the local row did not land on
  // the target. Both are re-read now — never trusted from before the write — and anything unverifiable or
  // already moved on is ALERTED, not overwritten: a stale snapshot must never clobber a newer price.
  // Stripe is AHEAD of the database and could not be brought back (or checked): alert, leave an audit row, and
  // tell the caller with a distinct 502 - never the ordinary original error, which would read as "nothing happened".
  const stripeAhead = async (error: unknown): Promise<never> => {
    await alert(error);
    const was = push.revert?.baseBefore.unit_amount;
    const message = push.revert?.baseChanged
      ? `Stripe now bills $${fromCents(push.newAmountCents ?? 0)}, the database still says $${was == null ? "?" : fromCents(was)} - ` +
        `reconcile the subscription before changing the plan again.`
      : "Stripe no longer bills the add-ons the new plan includes, but the database still lists them - " +
        "reconcile the subscription before changing the plan again.";
    await writeAdminNotice(prisma, {
      tenantId: a.tenantId,
      actorId: a.actorId,
      action: AdminAuditAction.TENANT_CONFIG_UPDATED,
      message,
      meta: {
        kind: "plan_change_stripe_ahead",
        idempotencyKey: push.key,
        targetPlanKey: a.targetPlanKey,
        pushedAmountCents: push.newAmountCents,
        priorAmountCents: was ?? null,
        proration: push.proration,
      },
    }).catch(() => undefined);
    // The detailed `message` above stays on the operator surfaces (the admin audit row, the alert); only an
    // ADMIN caller sees it in the response - a tenant gets the fixed support copy (N4).
    throw new BadGatewayException({
      code: API_ERROR_CODES.PLAN_CHANGE_STRIPE_AHEAD,
      message: a.audience === "admin" ? message : PLAN_CHANGE_NEEDS_SUPPORT,
    });
  };
  let toRevert: PlanChangePush;
  try {
    const verdict = await revertVerdict({ prisma, stripe }, push, a);
    if ("skip" in verdict) {
      if (verdict.landed) {
        // The write DID commit (the client was told it failed): Stripe and the row agree on the target.
        logger.warn(
          `Plan change tenant ${a.tenantId}: the local write reported a failure but the row is already on the target plan; Stripe left as pushed (${push.key})`,
        );
        return "landed";
      }
      await alert(new Error(`revert skipped: ${verdict.skip}`));
      return "skipped";
    }
    toRevert = verdict.push;
  } catch (readErr) {
    return stripeAhead(readErr); // could not verify, so did not revert: Stripe stays ahead
  }
  let restored;
  try {
    restored = await revertPlanChange(
      { stripe, logger, resolveName: deps.resolveName ?? catalogNameResolver(prisma) },
      toRevert,
    );
  } catch (revertErr) {
    return stripeAhead(revertErr);
  }
  logger.warn(
    `Plan change tenant ${a.tenantId}: the local write failed after Stripe applied it — Stripe restored (${push.key}:revert)`,
  );
  // A deleted add-on item came back under a new id: point its row at it, so a later disable removes the item.
  // SA-788: through the one writer, in ONE transaction of its own - the local write that failed has already ended
  // (no caller transaction is open here), and the row lock, the pointer write and the record must commit together or
  // not at all (a failed record rolls the pointer back too). Same lock order as the forward path: the Tenant row
  // lock first, then each add-on row `FOR UPDATE` inside the writer.
  try {
    for (const r of restored) {
      if (!r.newItemId)
        throw new Error(`restored item for row ${r.rowId} not found in Stripe's reply`);
    }
    await prisma.$transaction(async (tx) => {
      await lockTenantForLedger(tx, a.tenantId);
      for (const r of restored) {
        await updateAddonRowsTx(tx, deps.events ?? new BillingEventService(prisma), {
          where: { id: r.rowId, tenantId: a.tenantId },
          data: { stripeItemId: r.newItemId as string },
          actor: { kind: "SYSTEM", id: null, source: "plan_change.revert" },
        });
      }
    });
  } catch (pointerErr) {
    // The add-on pointers still name a deleted item: that IS an inconsistency, so the flag stays up.
    await alert(pointerErr);
    return "skipped";
  }
  return "reverted";
}

/**
 * Decide whether the compensating revert may run, from fresh reads: not if the local row already shows the
 * target plan (an ambiguous commit failure, or a concurrent winner), not if the base item no longer carries the
 * price/product this push created (someone moved it since); and a deleted add-on item is re-created only for a
 * row that is still active (a concurrent disable already switched the others off).
 */
async function revertVerdict(
  deps: { prisma: PrismaService; stripe: PlanChangeDeps["stripe"] },
  push: PlanChangePush,
  a: PlanChangeFlowArgs,
): Promise<{ skip: string; landed?: boolean } | { push: PlanChangePush }> {
  const { prisma, stripe } = deps;
  const local = await prisma.tenantSubscription.findUnique({
    where: { tenantId: a.tenantId },
    select: { planKey: true, planVersionId: true },
  });
  if (
    local &&
    normalizePlanKey(local.planKey) === normalizePlanKey(a.targetPlanKey) &&
    local.planVersionId === a.targetPlanVersionId
  ) {
    return {
      skip: "the local row already shows the target plan; Stripe is left as pushed",
      landed: true,
    };
  }
  const revert = push.revert;
  if (!revert || !push.stripeSubId) return { skip: "nothing to restore" };
  const live = await stripe.getSubscription(push.stripeSubId);
  const items: any[] = Array.isArray(live?.items?.data) ? live.items.data : [];
  const base = items.find((i) => i?.id === revert.baseId);
  // W-810: the product is the shared `rf_plan_<code>`, so it no longer tells this push's price from another
  // push of the same plan. Plan + amount matching is the state this push left, which is what the revert needs;
  // a base item moved to a different plan or amount still fails the check below.
  if (
    !base ||
    base.price?.unit_amount !== push.newAmountCents ||
    stripeRefId(base.price?.product) !== push.productId
  ) {
    return { skip: "Stripe's base item no longer carries the price this push wrote" };
  }
  const ids = revert.restore.map((r) => r.rowId);
  const active = ids.length
    ? await prisma.tenantAddon.findMany({
        where: { id: { in: ids }, tenantId: a.tenantId, active: true },
        select: { id: true },
      })
    : [];
  const stillActive = new Set((active as { id: string }[]).map((r) => r.id));
  return {
    push: {
      ...push,
      revert: { ...revert, restore: revert.restore.filter((r) => stillActive.has(r.rowId)) },
    },
  };
}

/**
 * The flow arguments for one plan write, from the rows both callers already hold. The price is the RESOLVED
 * one (a custom fee that counts on that plan beats its list price, via the same `resolvePlanPrice` checkout uses).
 */
export function planChangeArgs(p: {
  tenantId: string;
  /** The row as the change leaves its special price (W-3058: the mark the write below puts on it). */
  sub:
    | (SpecialPriceRow & {
        stripeSubId?: string | null;
        planKey?: string | null;
        basePriceSnapshot?: unknown;
      })
    | null;
  version: { id: string; addonSkus: readonly AddonSkuDef[] };
  /** The plan being left (resolved, never null for a loaded tenant) and the version it is judged by. */
  fromPlanKey?: string | null;
  fromVersion?: { addonSkus: readonly AddonSkuDef[] } | null;
  def: { planKey: string; name: string; monthlyPrice?: unknown; annualPrice?: unknown };
  proration: PlanChangeProration;
  stopBillingAddons: boolean;
  actorId?: string | null;
  audience?: PlanChangeAudience;
}): PlanChangeFlowArgs {
  const price = resolvePlanPrice(p.def, overrideOn(p.sub, p.def.planKey));
  return {
    tenantId: p.tenantId,
    actorId: p.actorId,
    audience: p.audience,
    stripeSubId: p.sub?.stripeSubId,
    targetPlanKey: p.def.planKey,
    targetPlanVersionId: p.version.id,
    targetPlanName: p.def.name,
    price: price.ok ? { monthly: price.monthly, annual: price.annual } : null,
    priceInvalid: !price.ok && price.reason === "non_finite_price",
    proration: p.proration,
    stopBillingAddons: p.stopBillingAddons,
    addonSkus: p.version.addonSkus ?? [],
    fromPlanKey: p.fromPlanKey ?? p.sub?.planKey ?? null,
    fromAddonSkus: p.fromVersion?.addonSkus ?? p.version.addonSkus ?? [],
    localState: {
      fromPlanKey: p.sub?.planKey ?? null,
      toPlanKey: p.def.planKey,
      basePriceSnapshot: p.sub?.basePriceSnapshot != null ? Number(p.sub.basePriceSnapshot) : null,
    },
  };
}
