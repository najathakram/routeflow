import { normalizePlanKey } from "./plan-catalog.constants";

/**
 * #2223 / SA-444, SA-444a: a negotiated fee (`priceOverrideMonthly`) is what the tenant pays, and a plan change the
 * back office makes never moves it — the plan key (entitlements) changes, the price does not (W-3058: a business that
 * moves itself leaves it on the plan it was set for, see `markAfterMove`). So where the fee follows: the quote is 0 with this note, `basePriceSnapshot` stays the fee (the invariant:
 * basePriceSnapshot = what the tenant actually pays; MrrService prices from it), the MRR delta is 0,
 * and `priceOverrideMonthly` is never cleared or rewritten. An explicit fee change in Pricing keeps
 * its own path (updateTenantPriceOverride → reconcilePriceLedger).
 */
export const CUSTOM_FEE_UNCHANGED = "custom fee unchanged — adjust it in Pricing";

/** The special-price columns of a subscription row. The plan is required, so a read that forgets it does not compile. */
export interface SpecialPriceRow {
  priceOverrideMonthly: unknown;
  priceOverrideAnnual: unknown;
  /** W-3058: the only plan the price counts on; null = whatever plan the business is on. */
  priceOverridePlanKey: string | null;
}

/** A plan's current name, so a price marked for an old name still counts (`TEAM` is `GROWTH`). */
const currentName = (key: string | null | undefined) => normalizePlanKey(key) ?? key ?? null;

const samePlan = (a: string | null | undefined, b: string | null | undefined) =>
  currentName(a) === currentName(b);

/** Is a special price of any kind stored? Either column counts (an annual-only fee is a real negotiated case). */
export const holdsPrice = (row: SpecialPriceRow | null | undefined): row is SpecialPriceRow =>
  row?.priceOverrideMonthly != null || row?.priceOverrideAnnual != null;

/** W-3058, the one read of the special price: what it is on `planKey`, or null when that plan is at its list price. */
export function overrideOn(
  row: SpecialPriceRow | null | undefined,
  planKey: string | null | undefined,
): { monthly: unknown; annual: unknown } | null {
  if (!holdsPrice(row)) return null;
  if (row.priceOverridePlanKey != null && !samePlan(row.priceOverridePlanKey, planKey)) return null;
  return { monthly: row.priceOverrideMonthly, annual: row.priceOverrideAnnual };
}

/** True when a special price (monthly or yearly) counts on `planKey`. */
export function hasCustomFee(
  row: SpecialPriceRow | null | undefined,
  planKey: string | null | undefined,
): boolean {
  return overrideOn(row, planKey) != null;
}

/** The special monthly fee on `planKey`, or null when that plan bills its list price. */
export function priceOverrideOf(
  row: SpecialPriceRow | null | undefined,
  planKey: string | null | undefined,
): number | null {
  const monthly = overrideOn(row, planKey)?.monthly;
  return monthly != null ? Number(monthly) : null;
}

/**
 * W-3058: is there a special MONTHLY price set for exactly `planKey`? Then a business may pick that plan though it has no list
 * price (Enterprise): what it pays is agreed. A price with no plan named is for the plan the business is on.
 */
export function holdsPriceFor(
  row: SpecialPriceRow | null | undefined,
  onPlan: string | null | undefined,
  planKey: string,
): boolean {
  return row?.priceOverrideMonthly != null && samePlan(row.priceOverridePlanKey ?? onPlan, planKey);
}

/** W-3058: a price stored for a plan the business is not on: what the back office shows as not used. */
export function setAsidePrice(
  row: SpecialPriceRow | null | undefined,
  planKey: string | null | undefined,
): (ProposedOverride & { planKey: string }) | null {
  if (!holdsPrice(row) || overrideOn(row, planKey)) return null;
  const price = proposedOf(row);
  return { ...price, planKey: price.planKey as string };
}

/**
 * W-3058: the plan the special price is for after a move. A business that moves itself, charged or not, leaves its price
 * behind on the plan it was set for. A move the back office makes takes the price along. No price, or no change of plan: as it was.
 * A price that is not there yet follows the same rule once a move is waiting: the mark says whether it stays behind.
 */
export function markAfterMove(
  row: SpecialPriceRow | null | undefined,
  move: {
    from: string | null | undefined;
    to: string | null | undefined;
    staysBehind: boolean;
    /** The target has no list price: the price goes along whatever it was set for, or nobody could say what it costs. */
    toHasNoPrice?: boolean;
    /** The move waits for the renewal: a price may still be saved, and {@link onArrival} judges the target on the day. */
    scheduled?: boolean;
    /** The plan of a move that waits while this write keeps the business where it is. */
    waiting?: string | null;
  },
): string | null {
  const mark = row?.priceOverridePlanKey ?? null;
  if (move.toHasNoPrice && !move.scheduled)
    // Staying on that plan (a payment by hand): the price counts there, and a waiting move still leaves it behind,
    // unless it was saved for the plan of that move.
    return mark && samePlan(move.from, move.to) && !samePlan(mark, move.waiting)
      ? currentName(move.to)
      : null;
  if (samePlan(move.from, move.to)) return mark;
  if (!holdsPrice(row)) {
    if (!move.scheduled) return mark;
    return move.staysBehind ? currentName(move.from) : null;
  }
  if (move.staysBehind) return mark ?? currentName(move.from);
  return mark != null && samePlan(mark, move.from) ? null : mark;
}

/** W-3058: the row as a business's OWN move from `from` to `to` leaves it. Only the mark differs. */
export const afterOwnMove = <T extends SpecialPriceRow>(
  row: T,
  move: { from: string | null; to: string; toHasNoPrice?: boolean; scheduled?: boolean },
): T => ({ ...row, priceOverridePlanKey: markAfterMove(row, { ...move, staysBehind: true }) });

/** A plan on sale without a list price. A custom plan (Enterprise) is not: its price is agreed, see {@link holdsPriceFor}. */
export const lacksPrice = (def?: { isCustom: boolean; monthlyPrice: unknown }) =>
  def != null && !def.isCustom && def.monthlyPrice == null;

/**
 * The row on the day a scheduled move arrives at `def`. With no list price there (it may have gone while the move waited)
 * the price goes along whatever it was set for: never a refusal, never $0. Every reader of a scheduled price asks this.
 */
export const onArrival = <T extends SpecialPriceRow>(
  row: T,
  def: { monthlyPrice?: unknown } | null | undefined,
): T => (def?.monthlyPrice == null ? { ...row, priceOverridePlanKey: null } : row);

/** The special fee before and after a move: null where that plan is at its list price. */
export interface FeeStep {
  before: number | null;
  after: number | null;
}

/** The special fee was paid before the move and still is after it. */
export const feeFollows = (fees: FeeStep) => fees.before != null && fees.after != null;

interface ListStep {
  before: number;
  after: number;
}

const rawStep = (fees: FeeStep, list: ListStep) =>
  (fees.after ?? list.after) - (fees.before ?? list.before);

/** A special price makes the higher plan the cheaper one: nothing is due today, and Stripe must give nothing back. */
export const stepsDown = (fees: FeeStep, list: ListStep) =>
  (fees.before != null || fees.after != null) && rawStep(fees, list) < 0;

/** The monthly step an instant upgrade charges for: 0 when the fee follows or the price goes down. */
export const monthlyStep = (fees: FeeStep, list: ListStep) =>
  stepsDown(fees, list) ? 0 : rawStep(fees, list);

// ─── SA-733 D8: a super-admin price change reaches Stripe first, with an explicit proration mode ───

/** When a price override takes effect on a live Stripe subscription. Omitted = `next_cycle` (fail-safe). */
export const PRICE_OVERRIDE_EFFECTIVE = ["next_cycle", "now_prorated"] as const;
export type PriceOverrideEffective = (typeof PRICE_OVERRIDE_EFFECTIVE)[number];
export type StripeProrationBehavior = "none" | "create_prorations";

/** The override columns an admin request would leave on the row (null = cleared). */
export interface ProposedOverride {
  monthly: number | null;
  annual: number | null;
  /** The plan it is for; null = the plan the business is on. */
  planKey: string | null;
}

const proposedOf = (row: SpecialPriceRow | null | undefined): ProposedOverride => {
  const num = (v: unknown) => (v == null ? null : Number(v));
  return {
    monthly: num(row?.priceOverrideMonthly),
    annual: num(row?.priceOverrideAnnual),
    planKey: row?.priceOverridePlanKey ?? null,
  };
};

/** A proposal in the row's own shape: what is written, and what the readers above judge. */
export const overrideColumns = (p: ProposedOverride): SpecialPriceRow => ({
  priceOverrideMonthly: p.monthly,
  priceOverrideAnnual: p.annual,
  priceOverridePlanKey: p.planKey,
});

/** Options for pushing a resolved price onto a live Stripe subscription. */
export interface PricePushOptions {
  /** Defaults to `next_cycle` (proration `none`). */
  effective?: PriceOverrideEffective;
  /** The override state to price from instead of the row's (Stripe-first: the row is not written yet). */
  proposed?: ProposedOverride;
  /** The override row's `updatedAt` BEFORE the change — makes the idempotency key version-specific. */
  version?: Date | string | null;
  /** W-3024: price for the card's first charge (its trial end, else now): a scheduled move applies by then. */
  atFirstCharge?: boolean;
}

export interface PricePushResult {
  synced: boolean;
  reason?: string;
  oldAmount?: number;
  newAmount?: number;
  /** The proration mode actually sent (may be `none` although `now_prorated` was asked — see below). */
  proration?: StripeProrationBehavior;
  /** The item already billed this amount, so Stripe was not called. */
  unchanged?: boolean;
  /** SA-733r3 N4: this push raised `needsReconcile` before the Stripe write; the flow clears it after its local write. */
  reconcile?: { owned: boolean };
  /** Stripe's own message for a refusal (`stripe_update_rejected`): shown to the operator, never to a tenant. */
  detail?: string;
}

export function prorationBehaviorFor(effective: PriceOverrideEffective): StripeProrationBehavior {
  return effective === "now_prorated" ? "create_prorations" : "none";
}

/**
 * Only an `active` subscription takes a mid-period proration. past_due / unpaid pile credit or charge onto an
 * invoice nobody is paying, and a `trialing` one has no paid period to prorate against (lead ruling R2: an
 * upgrade during a trial charges nothing). Those get proration `none`.
 */
export function prorationAllowedFor(status: string): boolean {
  return status === "active";
}

/** Skip reasons that mean "nothing live to update" — the local write may proceed. Everything else
 *  that is `synced:false` and not in this set is a Stripe failure and must stop a Stripe-first write. */
export const PRICE_PUSH_FAILURE_REASONS: readonly string[] = [
  "stripe_retrieve_failed",
  "stripe_product_create_failed",
  // The pricing / catalog read under the push failed (database), before anything reached Stripe.
  "pricing_lookup_failed",
  "stripe_update_failed",
  // W-810: Stripe REFUSED the update (a 4xx other than 409 / 429): a retry sends the same request.
  "stripe_update_rejected",
  // N4: the needsReconcile flag could not be committed BEFORE the Stripe write, so nothing was sent.
  "reconcile_flag_failed",
  // A live stripeSubId whose Stripe side cannot be repriced (no base item, or Stripe unconfigured) must
  // REFUSE the change: writing the fee locally would leave Stripe billing the old price. Manual-pay
  // tenants have no stripeSubId and never get here.
  "no_subscription_item",
  "no_base_item",
  "stripe_not_configured",
];

/** Go-live M3: push failures a redelivery can fix (Stripe or the database hiccuped, or is not configured yet). */
const TRANSIENT_PRICE_PUSH_REASONS: readonly string[] = [
  "stripe_retrieve_failed",
  "stripe_product_create_failed",
  "stripe_update_failed",
  "reconcile_flag_failed",
  "stripe_not_configured",
  // the tenant's price could not be LOOKED UP (infrastructure), not "has no price"
  "pricing_lookup_failed",
];

/**
 * Go-live M3: a non-synced push result a redelivery cannot change - everything that is not a KNOWN transient
 * failure (no base item, a paused / incomplete subscription, an unresolvable price, no subscription, or a reason
 * added later). The post-checkout webhook alerts ops and acknowledges these; only a known transient one throws.
 */
export function isPermanentPricePushReason(reason: string | undefined): boolean {
  return !TRANSIENT_PRICE_PUSH_REASONS.includes(reason ?? "");
}

export function isPricePushFailure(result: { synced: boolean; reason?: string }): boolean {
  return !result.synced && PRICE_PUSH_FAILURE_REASONS.includes(result.reason ?? "");
}

/**
 * Deterministic Stripe idempotency key for one price push: (tenant, "price-override", the new amount in
 * cents, the proration SENT, the override row version) plus the item's CURRENT Stripe price id. A retry of the
 * same change sends the same key; a later, different change differs in amount or version. The price id
 * (inline `price_data` mints a new Price on every update) keeps a retry that follows a corrective re-sync
 * from being swallowed as a replay of the first, since the revert changed the item's price.
 */
export function priceOverrideIdempotencyKey(parts: {
  tenantId: string;
  amountCents: number;
  proration: StripeProrationBehavior;
  version?: Date | string | null;
  itemPriceId?: string | null;
  /** A per-ATTEMPT nonce: Stripe replays a cached 5xx for 24 h under a repeated key, so a retry must differ. */
  attempt?: string;
}): string {
  const version =
    parts.version == null ? "v0" : `v${new Date(parts.version as string | Date).getTime()}`;
  return [
    parts.tenantId,
    "price-override",
    parts.amountCents,
    parts.proration,
    version,
    parts.itemPriceId ?? "-",
    ...(parts.attempt ? [parts.attempt] : []),
  ].join(":");
}

/**
 * The special price a back-office save leaves behind: `undefined` keeps the figure that counts on `savePlan`, `null` clears
 * it. A save that holds nothing leaves a price kept for ANOTHER plan alone (the form showed that plan's boxes empty). A row
 * that names a plan keeps naming one: an empty name would take the price along on a move that is already waiting.
 */
export function mergeOverride(
  existing: SpecialPriceRow | null | undefined,
  dto: { monthly?: number | null; annual?: number | null },
  savePlan: string | null,
  onPlan: string | null,
): ProposedOverride {
  const stored = proposedOf(existing);
  const kept =
    holdsPrice(existing) && samePlan(existing.priceOverridePlanKey ?? onPlan, savePlan)
      ? stored
      : null;
  const monthly = dto.monthly === undefined ? (kept?.monthly ?? null) : dto.monthly;
  const annual = dto.annual === undefined ? (kept?.annual ?? null) : dto.annual;
  if (monthly == null && annual == null) {
    return kept ? { monthly, annual, planKey: stored.planKey } : stored;
  }
  return {
    monthly,
    annual,
    planKey: stored.planKey == null && samePlan(savePlan, onPlan) ? null : currentName(savePlan),
  };
}

/** True when two reads (a Decimal row vs a number) hold the same fee for the same plan. */
export function sameOverride(
  a: SpecialPriceRow | null | undefined,
  b: SpecialPriceRow | null | undefined,
): boolean {
  const [x, y] = [proposedOf(a), proposedOf(b)];
  return x.monthly === y.monthly && x.annual === y.annual && samePlan(x.planKey, y.planKey);
}

/** The unit amount (cents) Stripe reports for one subscription item, or undefined when unreadable. */
export function itemUnitAmount(stripeSub: any, itemId: string): number | undefined {
  const item = stripeSub?.items?.data?.find((i: any) => i?.id === itemId);
  return typeof item?.price?.unit_amount === "number" ? item.price.unit_amount : undefined;
}

/**
 * The audit meta of one price-override change: the request (`monthly`/`annual`), the effective mode asked
 * for, the OLD and NEW resolved price, and what the Stripe push did. Actor and timestamp are the audit
 * row's own `userId` / `createdAt`.
 */
export function priceOverrideAudit(args: {
  dto: { monthly?: number | null; annual?: number | null };
  /** W-3058: the other plan the price was saved for; null = the plan the business is on. */
  forPlan: string | null;
  effective: PriceOverrideEffective;
  before: { monthly: number; annual: number; source: string } | null;
  after: { monthly: number; annual: number; source: string };
  sync: PricePushResult;
}): Record<string, unknown> {
  const price = (p: { monthly: number; annual: number; source: string } | null) =>
    p ? { monthly: p.monthly, annual: p.annual, source: p.source } : null;
  return {
    kind: "price_override",
    monthly: args.dto.monthly ?? null,
    annual: args.dto.annual ?? null,
    forPlan: args.forPlan,
    effective: args.effective,
    oldPrice: price(args.before),
    newPrice: price(args.after),
    sync: args.sync,
  };
}
