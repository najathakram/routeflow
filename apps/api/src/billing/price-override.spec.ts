import {
  isPricePushFailure,
  lacksPrice,
  markAfterMove,
  mergeOverride,
  monthlyStep,
  onArrival,
  afterOwnMove,
  stepsDown,
  itemUnitAmount,
  overrideOn,
  priceOverrideAudit,
  priceOverrideIdempotencyKey,
  priceOverrideOf,
  prorationAllowedFor,
  prorationBehaviorFor,
  sameOverride,
  setAsidePrice,
} from "./price-override";
import { isLiveStripeSubscriptionStatus } from "./stripe-period";

describe("price-override helpers (SA-733 D8 / M7)", () => {
  it("maps the effective mode to the Stripe proration behavior", () => {
    expect(prorationBehaviorFor("next_cycle")).toBe("none");
    expect(prorationBehaviorFor("now_prorated")).toBe("create_prorations");
  });

  it("pushes to every live status including past_due / unpaid, never canceled / incomplete*", () => {
    // The one live-status rule (stripe-period.ts): the price push no longer keeps its own copy of the list.
    for (const live of ["active", "past_due", "trialing", "unpaid"]) {
      expect(isLiveStripeSubscriptionStatus(live)).toBe(true);
    }
    for (const dead of ["canceled", "incomplete", "incomplete_expired", "paused"]) {
      expect(isLiveStripeSubscriptionStatus(dead)).toBe(false);
    }
    expect(prorationAllowedFor("active")).toBe(true);
    expect(prorationAllowedFor("trialing")).toBe(false); // lead R2: nothing is prorated during a trial
    expect(prorationAllowedFor("past_due")).toBe(false);
    expect(prorationAllowedFor("unpaid")).toBe(false);
  });

  it("only Stripe errors are push failures; a benign skip is not", () => {
    expect(isPricePushFailure({ synced: false, reason: "stripe_update_failed" })).toBe(true);
    expect(isPricePushFailure({ synced: false, reason: "stripe_retrieve_failed" })).toBe(true);
    expect(isPricePushFailure({ synced: false, reason: "stripe_product_create_failed" })).toBe(
      true,
    );
    // a database failure under the price read also stops a Stripe-first write
    expect(isPricePushFailure({ synced: false, reason: "pricing_lookup_failed" })).toBe(true);
    expect(isPricePushFailure({ synced: false, reason: "no_active_stripe_subscription" })).toBe(
      false,
    );
    expect(isPricePushFailure({ synced: false, reason: "subscription_not_active_canceled" })).toBe(
      false,
    );
    // Item 8: a live stripeSubId whose Stripe side cannot be repriced REFUSES the change.
    for (const reason of ["no_subscription_item", "no_base_item", "stripe_not_configured"]) {
      expect(isPricePushFailure({ synced: false, reason })).toBe(true);
    }
    expect(isPricePushFailure({ synced: false, reason: "price_unresolvable" })).toBe(false);
    expect(isPricePushFailure({ synced: true })).toBe(false);
  });

  it("builds a deterministic idempotency key from tenant, cents, mode, version and item price", () => {
    const base = {
      tenantId: "t1",
      amountCents: 1999,
      proration: "none" as const,
      version: new Date(5000),
      itemPriceId: "price_1",
    };
    expect(priceOverrideIdempotencyKey(base)).toBe("t1:price-override:1999:none:v5000:price_1");
    expect(priceOverrideIdempotencyKey({ ...base })).toBe(priceOverrideIdempotencyKey(base));
    const others = [
      { ...base, amountCents: 2000 },
      { ...base, proration: "create_prorations" as const },
      { ...base, version: new Date(6000) },
      { ...base, itemPriceId: "price_2" },
      { ...base, tenantId: "t2" },
    ].map(priceOverrideIdempotencyKey);
    expect(new Set([priceOverrideIdempotencyKey(base), ...others]).size).toBe(6);
    expect(priceOverrideIdempotencyKey({ tenantId: "t1", amountCents: 1, proration: "none" })).toBe(
      "t1:price-override:1:none:v0:-",
    );
  });

  const row = (monthly: unknown, annual: unknown = null, plan: string | null = null) => ({
    priceOverrideMonthly: monthly,
    priceOverrideAnnual: annual,
    priceOverridePlanKey: plan,
  });
  const none = { monthly: null, annual: null, planKey: null };

  it("mergeOverride: undefined keeps the stored column, null clears it, a number sets it", () => {
    const merge = (r: ReturnType<typeof row> | null, dto: { monthly?: any; annual?: any }) =>
      mergeOverride(r, dto, "GROWTH", "GROWTH");
    const existing = row("150.00");
    expect(merge(existing, {})).toEqual({ ...none, monthly: 150 });
    expect(merge(existing, { monthly: null })).toEqual(none);
    expect(merge(existing, { annual: 1400 })).toEqual({ ...none, monthly: 150, annual: 1400 });
    expect(merge(null, { monthly: 99 })).toEqual({ ...none, monthly: 99 });
  });

  it("W-3058 mergeOverride: the price is for the plan it is saved for, and the other plan's price is not mixed in", () => {
    const kept = row(100, 900, "GROWTH");
    // on Scale, saved for Scale: Growth's yearly figure is not carried over
    expect(mergeOverride(kept, { monthly: 400 }, "SCALE", "SCALE")).toEqual({
      ...none,
      monthly: 400,
      planKey: "SCALE",
    });
    // on Scale, saved for Growth
    expect(mergeOverride(row(null), { monthly: 100 }, "GROWTH", "SCALE")).toEqual({
      ...none,
      monthly: 100,
      planKey: "GROWTH",
    });
    // on Scale, the empty form saved: the price kept for Growth stays; cleared for Growth it goes
    const nothing = { monthly: null, annual: null };
    expect(mergeOverride(kept, nothing, "SCALE", "SCALE")).toEqual({
      monthly: 100,
      annual: 900,
      planKey: "GROWTH",
    });
    expect(mergeOverride(kept, nothing, "GROWTH", "SCALE")).toEqual({ ...none, planKey: "GROWTH" });
    // the first price after its own move was scheduled: the name that move left stays
    expect(mergeOverride(row(null, null, "SCALE"), { monthly: 400 }, "SCALE", "SCALE")).toEqual({
      ...none,
      monthly: 400,
      planKey: "SCALE",
    });
    // the price of the plan the business is on, whose mark is empty, is not another plan's
    expect(mergeOverride(row(400, 4000), { monthly: 100 }, "GROWTH", "SCALE")).toEqual({
      ...none,
      monthly: 100,
      planKey: "GROWTH",
    });
  });

  it("W-3058 overrideOn: a price counts on its own plan under any of its names, and on every plan when none is named", () => {
    expect(overrideOn(row(100, null, "TEAM"), "GROWTH")).toEqual({ monthly: 100, annual: null });
    expect(overrideOn(row(100, null, "GROWTH"), "TEAM")).toEqual({ monthly: 100, annual: null });
    expect(overrideOn(row(100, null, "GROWTH"), "SCALE")).toBeNull();
    expect(overrideOn(row(null, 900, "GROWTH"), "SCALE")).toBeNull();
    expect(overrideOn(row(100), "SCALE")).toEqual({ monthly: 100, annual: null });
    expect(overrideOn(row(null, null, "GROWTH"), "GROWTH")).toBeNull();
    expect(priceOverrideOf(row(0, null, "GROWTH"), "GROWTH")).toBe(0);
    expect(setAsidePrice(row(100, null, "GROWTH"), "SCALE")).toEqual({
      ...none,
      monthly: 100,
      planKey: "GROWTH",
    });
    expect(setAsidePrice(row(100, null, "GROWTH"), "GROWTH")).toBeNull();
    expect(setAsidePrice(row(100), "SCALE")).toBeNull();
  });

  it.each([
    // [row, from, to, staysBehind, mark after]
    ["its own move, first", row(100), "GROWTH", "SCALE", true, "GROWTH"],
    ["its own move, yearly only", row(null, 900), "GROWTH", "SCALE", true, "GROWTH"],
    ["its own move, second", row(100, null, "GROWTH"), "SCALE", "ALL_IN", true, "GROWTH"],
    ["its own move, and back", row(100, null, "GROWTH"), "SCALE", "GROWTH", true, "GROWTH"],
    ["its own move, old plan name", row(100), "TEAM", "SCALE", true, "GROWTH"],
    ["its own move, no price", row(null), "GROWTH", "SCALE", true, null],
    ["the same plan", row(100), "GROWTH", "TEAM", true, null],
    ["the back office", row(100), "GROWTH", "SCALE", false, null],
    [
      "the back office, on the price's own plan",
      row(100, null, "GROWTH"),
      "TEAM",
      "SCALE",
      false,
      null,
    ],
    [
      "the back office, kept for another",
      row(100, null, "GROWTH"),
      "SCALE",
      "ALL_IN",
      false,
      "GROWTH",
    ],
  ] as const)("W-3058 markAfterMove: %s", (_n, r, from, to, staysBehind, mark) => {
    expect(markAfterMove(r, { from, to, staysBehind })).toBe(mark);
  });

  it.each([
    // [row, own move, mark after a move that waits for the renewal from Scale to Growth]
    ["its own, no price yet", row(null), true, "SCALE"],
    ["its own, no price, an old name", row(null, null, "ALL_IN"), true, "SCALE"],
    ["its own, a price", row(100), true, "SCALE"],
    ["its own, a price kept for another plan", row(100, null, "ALL_IN"), true, "ALL_IN"],
    [
      "the back office, no price, the name its own move left",
      row(null, null, "SCALE"),
      false,
      null,
    ],
    ["the back office, a price", row(100, null, "SCALE"), false, null],
    ["the back office, a price kept for another plan", row(100, null, "ALL_IN"), false, "ALL_IN"],
  ] as const)("W-3058 markAfterMove, scheduled: %s", (_n, r, staysBehind, mark) => {
    const move = { from: "SCALE", to: "GROWTH", staysBehind, scheduled: true };
    expect(markAfterMove(r, move)).toBe(mark);
    // whether the target has a list price is judged on the day
    expect(markAfterMove(r, { ...move, toHasNoPrice: true })).toBe(mark);
  });

  it("W-3058 onArrival: no list price on the day (or no such plan) takes the price along, $0 is a price", () => {
    const kept = row(100, null, "SCALE");
    for (const def of [{ monthlyPrice: null }, undefined])
      expect(onArrival(kept, def)).toEqual(row(100));
    for (const def of [{ monthlyPrice: 0 }, { monthlyPrice: 99 }])
      expect(onArrival(kept, def)).toBe(kept);
  });

  it("W-3058 afterOwnMove: only the plan the price is for changes", () => {
    const paying = { ...row(100), planKey: "GROWTH" };
    expect(afterOwnMove(paying, { from: "GROWTH", to: "SCALE" })).toEqual({
      ...paying,
      priceOverridePlanKey: "GROWTH",
    });
  });

  it("W-3058 markAfterMove: a target with no list price takes the price along, whatever it was set for", () => {
    const move = { from: "SCALE", to: "ENTERPRISE", staysBehind: false, toHasNoPrice: true };
    expect(markAfterMove(row(100, null, "GROWTH"), move)).toBeNull();
  });

  it("W-3058 markAfterMove: staying on a plan with no list price, the price is for that plan and stays there", () => {
    const stay = { from: "CORE", to: "CORE", staysBehind: false, toHasNoPrice: true };
    expect(markAfterMove(row(100, null, "CORE"), stay)).toBe("CORE");
    expect(markAfterMove(row(100, null, "GROWTH"), stay)).toBe("CORE");
    expect(markAfterMove(row(100), stay)).toBeNull();
    // saved for the plan of the waiting move: it goes along there
    expect(markAfterMove(row(50, null, "STARTER"), { ...stay, waiting: "STARTER" })).toBeNull();
    expect(markAfterMove(row(100, null, "CORE"), { ...stay, waiting: "STARTER" })).toBe("CORE");
  });

  it("W-3058 lacksPrice: on sale with no list price; Enterprise's price is agreed, and $0 is a price", () => {
    const plans = [
      { isCustom: false, monthlyPrice: null },
      { isCustom: true, monthlyPrice: null },
      { isCustom: false, monthlyPrice: 0 },
      undefined,
    ];
    expect(plans.map((def) => lacksPrice(def))).toEqual([true, false, false, false]);
  });

  it.each([
    // [fee before, fee after, what an instant upgrade from $249 to $499 steps by, is it a step down]
    ["no special price", null, null, 250, false],
    ["the price stays behind", 100, null, 399, false],
    ["the price goes along", 100, 100, 0, false],
    ["a price above Scale's list stays behind: nothing to pay or give back", 700, null, 0, true],
    ["the price is found again", null, 100, 0, true],
  ])("W-3058 monthlyStep: %s", (_n, before, after, step, down) => {
    const list = { before: 249, after: 499 };
    expect(monthlyStep({ before, after }, list)).toBe(step);
    expect(stepsDown({ before, after }, list)).toBe(down);
  });

  it("sameOverride compares by value across Decimal-ish and number reads, and by plan", () => {
    expect(sameOverride(row("150.00"), row(150))).toBe(true);
    expect(sameOverride(row(150), row(149.99))).toBe(false);
    expect(sameOverride(null, row(null))).toBe(true);
    expect(sameOverride(null, row(1))).toBe(false);
    expect(sameOverride(row(100, null, "GROWTH"), row(100))).toBe(false);
    expect(sameOverride(row(100, null, "TEAM"), row(100, null, "GROWTH"))).toBe(true);
  });

  it("itemUnitAmount reads one item's cents from a subscription, or undefined", () => {
    const sub = { items: { data: [{ id: "si_1", price: { unit_amount: 1999 } }, { id: "si_2" }] } };
    expect(itemUnitAmount(sub, "si_1")).toBe(1999);
    expect(itemUnitAmount(sub, "si_2")).toBeUndefined();
    expect(itemUnitAmount(sub, "si_9")).toBeUndefined();
    expect(itemUnitAmount(null, "si_1")).toBeUndefined();
  });

  it("the audit meta carries the request, effective mode, OLD and NEW price and the push", () => {
    const sync = { synced: true, oldAmount: 100, newAmount: 80, proration: "none" as const };
    const meta = priceOverrideAudit({
      dto: { monthly: 80 },
      forPlan: "GROWTH",
      effective: "next_cycle",
      before: { monthly: 100, annual: 1000, source: "override" },
      after: { monthly: 80, annual: 800, source: "override" },
      sync,
    });
    expect(meta).toEqual({
      kind: "price_override",
      monthly: 80,
      annual: null,
      forPlan: "GROWTH",
      effective: "next_cycle",
      oldPrice: { monthly: 100, annual: 1000, source: "override" },
      newPrice: { monthly: 80, annual: 800, source: "override" },
      sync: { synced: true, oldAmount: 100, newAmount: 80, proration: "none" },
    });
  });
});
