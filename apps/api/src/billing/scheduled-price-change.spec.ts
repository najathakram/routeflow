/**
 * Lead ruling R1 (option B): a scheduled downgrade's price reaches Stripe BEFORE the renewal invoice - on the
 * `invoice.upcoming` webhook, with an hourly backup sweep for the last 48 h - and never after the period end.
 * ONE idempotent function under the tenant-price lock; Stripe's own base amount is the "applied" marker.
 * Stripe is a stateful fake (no network).
 */
const mockLockQueues = new Map<string, Promise<unknown>>();
const mockWithAdvisoryLock = jest.fn(
  async (opts: { family: string; key: string }, fn: () => Promise<unknown>) => {
    const id = `${opts.family}:${opts.key}`;
    const prior = mockLockQueues.get(id) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    mockLockQueues.set(
      id,
      prior.then(() => done),
    );
    await prior;
    try {
      return { acquired: true as const, value: await fn() };
    } finally {
      release();
    }
  },
);
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: mockWithAdvisoryLock,
  LockTimeoutError: class LockTimeoutError extends Error {},
  LockUnavailableError: class LockUnavailableError extends Error {},
}));

import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { BillingService } from "./billing.service";
import {
  SCHEDULED_PRICE_TENANT_REFUSED,
  ScheduledPriceChangeService,
  SCHEDULED_PRICE_LEAD_MS,
} from "./scheduled-price-change";
import { fakeStripeSubscription } from "../testing/fake-stripe-subscription";
import { STRIPE_CHECKOUT_LINKED_ACTION } from "./config-snapshot-audit.constants";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-10-28T12:00:00.000Z");
const at = (hoursFromNow: number) => new Date(NOW.getTime() + hoursFromNow * HOUR);
const epoch = (d: Date) => Math.floor(d.getTime() / 1000);

const CATALOG = {
  id: "v7",
  definitions: [
    { planKey: "STARTER", name: "Starter", monthlyPrice: 59, annualPrice: null },
    { planKey: "BUSINESS", name: "Business", monthlyPrice: 349, annualPrice: null },
  ],
  addonSkus: [],
};

const baseItem = (over: Record<string, unknown> = {}, recurring: any = { interval: "month" }) => ({
  id: "si_base",
  quantity: 1,
  current_period_start: epoch(at(-24 * 28)),
  current_period_end: epoch(at(48)),
  price: { unit_amount: 34900, currency: "usd", recurring, product: "prod_business", ...over },
});

interface SubRow {
  tenantId: string;
  planKey: string;
  planVersionId: string;
  stripeSubId: string | null;
  priceOverrideMonthly: number | null;
  priceOverrideAnnual: number | null;
  downgradeToPlanKey: string | null;
  downgradeEffectiveAt: Date | null;
  tenant: { status: string; deletedAt: Date | null };
}

function row(over: Partial<SubRow> = {}): SubRow {
  return {
    tenantId: "t1",
    planKey: "BUSINESS",
    planVersionId: "v7",
    stripeSubId: "sub_1",
    priceOverrideMonthly: null,
    priceOverrideAnnual: null,
    downgradeToPlanKey: "STARTER",
    downgradeEffectiveAt: at(48),
    tenant: { status: "ACTIVE", deletedAt: null },
    ...over,
  };
}

function make(
  rows: SubRow[] = [row()],
  items: any[] = [baseItem()],
  tenantClass: string | null = "PRODUCTION",
) {
  const prisma: any = {
    // W-1464: the live-payments wall reads the business class (PRODUCTION unless a case says otherwise).
    tenant: { findUnique: jest.fn(async () => ({ class: tenantClass })) },
    tenantSubscription: {
      findUnique: jest.fn(
        async ({ where }: any) => rows.find((r) => r.tenantId === where.tenantId) ?? null,
      ),
      // honours the sweep's window so "T-48h / after the period end" is tested through the real filter
      findMany: jest.fn(async ({ where }: any) =>
        rows
          .filter(
            (r) =>
              r.stripeSubId &&
              r.downgradeToPlanKey &&
              r.downgradeEffectiveAt &&
              r.downgradeEffectiveAt > where.downgradeEffectiveAt.gt &&
              r.downgradeEffectiveAt <= where.downgradeEffectiveAt.lte &&
              r.tenant.status === "ACTIVE",
          )
          .map((r) => ({ tenantId: r.tenantId })),
      ),
    },
    tenantAddon: { findMany: jest.fn().mockResolvedValue([]) },
    // W-1523: the link-pending read (isLinkPending). No marker by default: the link is not pending.
    auditLog: { findFirst: jest.fn(async () => null) },
  };
  const stripe = fakeStripeSubscription(items);
  const catalog: any = {
    getVersionForTenant: jest.fn().mockResolvedValue(CATALOG),
    getPublishedVersion: jest.fn().mockResolvedValue(null),
  };
  const svc = new ScheduledPriceChangeService(prisma, stripe as any, catalog);
  return { svc, prisma, stripe, catalog, rows };
}

beforeEach(() => {
  mockLockQueues.clear();
  mockWithAdvisoryLock.mockClear();
});

/**
 * W-1523 (SA-1332 follow-up): the subscription is link-pending: a LINKED marker, with no UNLINKED or APPLIED after it.
 * `isLinkPending` is read for real; only its audit rows are faked. `pendingLink(prisma, false)` ends the link.
 */
function pendingLink(prisma: any, pending = true) {
  prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
    pending && where?.action === STRIPE_CHECKOUT_LINKED_ACTION
      ? { meta: { sessionId: "cs_pending" }, createdAt: new Date("2026-11-01T00:00:00Z") }
      : null,
  );
}

describe("W-1523: the scheduled price writers skip a link-pending subscription", () => {
  it("apply: while the link is pending, the pre-renewal push is skipped with subscription_link_pending, before any Stripe read [the base item rewritten]", async () => {
    const { svc, stripe, prisma } = make();
    pendingLink(prisma);
    const out = await svc.apply("t1", NOW);
    expect(out).toEqual({ applied: false, reason: "subscription_link_pending" });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    expect(stripe.getSubscription).not.toHaveBeenCalled();
    expect(stripe.amountOf("si_base")).toBe(34900);
  });

  it("apply: the skip is retried: once the link ends, the next run pushes the scheduled price", async () => {
    const { svc, stripe, prisma } = make();
    pendingLink(prisma);
    await svc.apply("t1", NOW);
    pendingLink(prisma, false);
    const out = await svc.apply("t1", NOW);
    expect(out).toMatchObject({ applied: true, amountCents: 5900 });
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
  });

  it("applyDue (R-396 MINOR b): a link-pending skip is counted and logged as held [pushed 0, held 0, silent]", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { svc, stripe, prisma } = make();
    pendingLink(prisma);
    const out = await svc.applyDue(NOW);
    expect(out).toEqual({ pushed: 0, held: 1 });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain(
      "subscription_link_pending",
    );
    warn.mockRestore();
  });

  it("restoreAfterScheduleCleared: while the link is pending, the base item is not put back [rewritten to the kept price]", async () => {
    const { svc, stripe, prisma } = make(
      [row({ downgradeToPlanKey: null, downgradeEffectiveAt: null })],
      [baseItem({ unit_amount: 5900 })],
    );
    pendingLink(prisma);
    await svc.restoreAfterScheduleCleared("t1", "STARTER");
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    expect(stripe.amountOf("si_base")).toBe(5900);
  });
});

describe("applyScheduledPriceChange (ScheduledPriceChangeService.apply)", () => {
  it("pushes the scheduled target price ONCE, proration none, with the (sub, effectiveAt, version) key", async () => {
    const { svc, stripe } = make();
    const out = await svc.apply("t1", NOW);

    expect(out).toMatchObject({ applied: true, amountCents: 5900, priorAmountCents: 34900 });
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
    const [subId, params, opts] = stripe.updateSubscription.mock.calls[0];
    expect(subId).toBe("sub_1");
    expect(params.proration_behavior).toBe("none");
    expect(params.items).toEqual([
      {
        id: "si_base",
        price_data: {
          currency: "usd",
          unit_amount: 5900,
          recurring: { interval: "month" },
          product: "rf_plan_starter",
        },
      },
    ]);
    // ends in a per-apply() nonce (a key that repeats across requests replays a cached 5xx for 24 h)
    expect(opts.idempotencyKey).toMatch(
      new RegExp(
        `^sub_1:scheduled-price:${at(48).toISOString()}:v7:STARTER:34900-5900:-:[0-9a-f-]{36}$`,
      ),
    );
    expect(stripe.amountOf("si_base")).toBe(5900);
  });

  it("runs under the tenant-price lock, re-reading the row under it (the family the upgrade and the override take)", async () => {
    const { svc, prisma } = make();
    await svc.apply("t1", NOW);
    expect(mockWithAdvisoryLock).toHaveBeenCalledWith(
      { family: "tenant-price", key: "t1", mode: "wait", waitMs: 20_000 },
      expect.any(Function),
    );
    expect(mockWithAdvisoryLock.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.tenantSubscription.findUnique.mock.invocationCallOrder[0],
    );
  });

  it("the tenant's custom fee WINS over the target plan's price", async () => {
    const { svc, stripe } = make([row({ priceOverrideMonthly: 180 })]);
    await svc.apply("t1", NOW);
    expect(stripe.updateSubscription.mock.calls[0][1].items[0].price_data.unit_amount).toBe(18000);
  });

  it("a replay (a second call, or the same webhook redelivered) is a no-op: Stripe already bills the target", async () => {
    const { svc, stripe } = make();
    await svc.apply("t1", NOW);
    const second = await svc.apply("t1", NOW);

    expect(second).toEqual({ applied: false, reason: "already_applied" });
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
  });

  it("two concurrent calls serialise on the lock: exactly ONE push (no double push)", async () => {
    const { svc, stripe } = make();
    const [a, b] = await Promise.all([svc.apply("t1", NOW), svc.apply("t1", NOW)]);

    expect([a.applied, b.applied].sort()).toEqual([false, true]);
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
  });

  it("a lock collision is a coded 409 and NOTHING is read or sent", async () => {
    const { LockTimeoutError } = jest.requireMock("../common/db-locks");
    mockWithAdvisoryLock.mockRejectedValueOnce(new LockTimeoutError());
    const { svc, stripe } = make();

    const err: any = await svc.apply("t1", NOW).catch((e) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().code).toBe("CONCURRENT_UPDATE");
    expect(stripe.getSubscription).not.toHaveBeenCalled();
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("a custom-fee tenant whose price does not change needs no push at all", async () => {
    const { svc, stripe } = make([row({ priceOverrideMonthly: 349 })]);
    expect(await svc.apply("t1", NOW)).toEqual({ applied: false, reason: "already_applied" });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    expect(stripe.client.products.create).not.toHaveBeenCalled();
  });

  it("NEVER after the period end: nothing is read or sent once the downgrade's date has passed", async () => {
    const { svc, stripe } = make([row({ downgradeEffectiveAt: at(-1) })]);
    expect(await svc.apply("t1", NOW)).toEqual({ applied: false, reason: "period_ended" });
    expect(stripe.getSubscription).not.toHaveBeenCalled();
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("... and Stripe's own period end is honoured too (the renewal is already behind us)", async () => {
    const { svc, stripe } = make([row()], [baseItem({}, { interval: "month" })]);
    stripe.state.items[0].current_period_end = epoch(at(-1));
    expect(await svc.apply("t1", NOW)).toEqual({ applied: false, reason: "period_ended" });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ["no Stripe subscription (manual-pay)", { stripeSubId: null }],
    ["no scheduled downgrade", { downgradeToPlanKey: null, downgradeEffectiveAt: null }],
    ["an inactive tenant", { tenant: { status: "SUSPENDED", deletedAt: null } }],
  ])("a tenant with %s is a no-op that never touches Stripe", async (_l, over) => {
    const { svc, stripe } = make([row(over as Partial<SubRow>)]);
    const out = await svc.apply("t1", NOW);
    expect(out.applied).toBe(false);
    expect(stripe.getSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ["an ANNUAL item", { interval: "year" }],
    [
      "a monthly item billed every 3 months (interval_count 3)",
      { interval: "month", interval_count: 3 },
    ],
  ])("%s is REFUSED with a coded error and nothing is sent", async (_l, recurring) => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { svc, stripe } = make([row()], [baseItem({}, recurring)]);

    const err: any = await svc.apply("t1", NOW).catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse().code).toBe("SCHEDULED_PRICE_CHANGE_REFUSED");
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("an unreadable Stripe is a 503 and nothing is sent", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { svc, stripe } = make();
    stripe.getSubscription.mockRejectedValueOnce(new Error("stripe down"));
    await expect(svc.apply("t1", NOW)).rejects.toMatchObject({ status: 503 });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("a paused / cancelled Stripe subscription is left alone", async () => {
    const { svc, stripe } = make();
    stripe.state.status = "canceled";
    expect((await svc.apply("t1", NOW)).applied).toBe(false);
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });
});

describe("W-3027: the price goes on only for a renewal on or after the change's date", () => {
  const D = (iso: string) => new Date(iso);
  const card = (renewal: Date, over: Record<string, unknown> = {}) => ({
    ...baseItem(over),
    current_period_end: epoch(renewal),
  });
  const on = (change: string, renewal: string) =>
    make([row({ downgradeEffectiveAt: D(change) })], [card(D(renewal))]);

  it.each([
    ["five months away", "2027-04-01T12:00:00Z", "2026-11-01T12:00:00Z"],
    ["mid-month, two weeks after the renewal", "2026-11-15T12:00:00Z", "2026-11-01T12:00:00Z"],
    ["mid-month, two days after the renewal", "2026-11-17T12:00:00Z", "2026-11-15T12:00:00Z"],
  ])("too early (%s): a named no-op, the card keeps its price [5900]", async (_l, change, ren) => {
    const { svc, stripe } = on(change, ren);
    expect(await svc.apply("t1", NOW)).toEqual({
      applied: false,
      reason: "renewal_before_change",
    });
    expect(stripe.amountOf("si_base")).toBe(34900);
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("too early for a trial at Stripe and for an annual card too: nothing sent, nothing refused", async () => {
    const trial = on("2027-04-01T12:00:00Z", "2026-11-01T12:00:00Z");
    trial.stripe.state.status = "trialing";
    const annual = make(
      [row({ downgradeEffectiveAt: D("2027-04-01T12:00:00Z") })],
      [{ ...baseItem({}, { interval: "year" }), current_period_end: epoch(at(96)) }],
    );
    for (const m of [trial, annual]) {
      expect(await m.svc.apply("t1", NOW)).toMatchObject({ reason: "renewal_before_change" });
      expect(m.stripe.updateSubscription).not.toHaveBeenCalled();
    }
  });

  it.each([
    [
      "the 1st, renewal at 00:00 and change at 23:30",
      "2026-11-01T23:30:00Z",
      "2026-11-01T00:00:00Z",
    ],
    ["both within a day of the 1st at noon", "2026-11-02T11:00:00Z", "2026-10-31T13:00:00Z"],
    ["the 1st, renewal after the change", "2026-11-01T00:00:00Z", "2026-11-01T23:30:00Z"],
    ["mid-month, a renewal five hours before", "2026-11-15T17:00:00Z", "2026-11-15T12:00:00Z"],
  ])("the same day (%s): the webhook and the sweep both reach it", async (_l, change, ren) => {
    const hook = on(change, ren);
    expect(await hook.svc.apply("t1", NOW)).toMatchObject({ applied: true, amountCents: 5900 });
    const sweep = on(change, ren);
    const hourBefore = new Date(D(ren).getTime() - HOUR);
    const tick = hourBefore < D(change) ? hourBefore : new Date(D(change).getTime() - HOUR);
    expect(await sweep.svc.applyDue(tick)).toEqual({ pushed: 1, held: 0 });
    expect(sweep.stripe.amountOf("si_base")).toBe(5900);
  });

  it("five months away: each earlier renewal is left alone, then the last webhook (or the sweep) sets it", async () => {
    const { svc, stripe } = on("2027-04-01T12:00:00Z", "2026-11-01T12:00:00Z");
    for (const ren of ["2026-11-01", "2026-12-01", "2027-01-01", "2027-02-01", "2027-03-01"]) {
      const renewal = D(`${ren}T12:00:00Z`);
      stripe.state.items[0].current_period_end = epoch(renewal);
      const week = new Date(renewal.getTime() - 7 * 24 * HOUR);
      expect(await svc.apply("t1", week)).toMatchObject({ reason: "renewal_before_change" });
    }
    stripe.state.items[0].current_period_end = epoch(D("2027-04-01T12:00:00Z"));
    expect(await svc.applyDue(D("2027-03-30T11:00:00Z"))).toEqual({ pushed: 0, held: 0 });
    expect(stripe.amountOf("si_base")).toBe(34900);
    expect(await svc.applyDue(D("2027-03-30T13:00:00Z"))).toEqual({ pushed: 1, held: 0 });
    expect(stripe.amountOf("si_base")).toBe(5900);
  });

  it("a change between two renewals: the sweep sets it once the earlier renewal is behind", async () => {
    const { svc, stripe } = on("2026-11-15T12:00:00Z", "2026-11-14T06:00:00Z");
    expect(await svc.applyDue(D("2026-11-13T18:00:00Z"))).toEqual({ pushed: 0, held: 0 });
    expect(stripe.amountOf("si_base")).toBe(34900);
    stripe.state.items[0].current_period_end = epoch(D("2026-12-14T06:00:00Z"));
    expect(await svc.applyDue(D("2026-11-14T07:00:00Z"))).toEqual({ pushed: 1, held: 0 });
    expect(stripe.amountOf("si_base")).toBe(5900);
  });

  it("a card that already carries a too early price is not repaired in silence", async () => {
    const { svc, stripe } = make(
      [row({ downgradeEffectiveAt: D("2027-04-01T12:00:00Z") })],
      [card(D("2026-11-01T12:00:00Z"), { unit_amount: 5900 })],
    );
    expect(await svc.apply("t1", NOW)).toMatchObject({ reason: "renewal_before_change" });
    expect(stripe.amountOf("si_base")).toBe(5900);
  });
});

describe("W-3027: the undo knows the amount it pushed", () => {
  const keep = (r: SubRow) =>
    Object.assign(r, { downgradeToPlanKey: null, downgradeEffectiveAt: null });
  const priced = (starter: number) => ({
    ...CATALOG,
    definitions: CATALOG.definitions.map((d) =>
      d.planKey === "STARTER" ? { ...d, monthlyPrice: starter } : d,
    ),
  });

  it("the target's catalog price edited after the push: keeping the plan still puts its price back [5900]", async () => {
    const { svc, stripe, catalog, rows } = make();
    await svc.apply("t1", NOW);
    catalog.getVersionForTenant.mockResolvedValue(priced(69));
    keep(rows[0]);
    await svc.restoreAfterScheduleCleared("t1", "STARTER");
    expect(stripe.amountOf("si_base")).toBe(34900);
    expect(stripe.state.metadata).toEqual({}); // the note goes with the push it describes
  });

  it("pushed for one plan, re-pointed at another by a door that doesn't undo first, then kept: back [5900]", async () => {
    const { svc, stripe, catalog, rows } = make();
    catalog.getVersionForTenant.mockResolvedValue({
      ...CATALOG,
      definitions: [
        ...CATALOG.definitions,
        { planKey: "GROWTH", name: "Growth", monthlyPrice: 149 },
      ],
    });
    await svc.apply("t1", NOW);
    keep(rows[0]);
    await svc.restoreAfterScheduleCleared("t1", "GROWTH");
    expect(stripe.amountOf("si_base")).toBe(34900);
  });

  it("an amount set by hand after the push is never overwritten", async () => {
    const { svc, stripe, catalog, rows } = make();
    await svc.apply("t1", NOW);
    catalog.getVersionForTenant.mockResolvedValue(priced(69));
    stripe.state.items[0].price.unit_amount = 12345;
    keep(rows[0]);
    await svc.restoreAfterScheduleCleared("t1", "STARTER");
    expect(stripe.amountOf("si_base")).toBe(12345);
  });

  it("a note left from a change that happened (the business is on another plan now) undoes nothing", async () => {
    const { svc, stripe, catalog, rows } = make();
    await svc.apply("t1", NOW);
    Object.assign(rows[0], { planKey: "STARTER" });
    keep(rows[0]);
    catalog.getVersionForTenant.mockResolvedValue({
      ...priced(69),
      definitions: [...priced(69).definitions, { planKey: "LITE", name: "Lite", monthlyPrice: 29 }],
    });
    await svc.restoreAfterScheduleCleared("t1", "LITE");
    expect(stripe.amountOf("si_base")).toBe(5900);
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
  });
});

describe("restoreAfterScheduleCleared (Keep current plan after the lower price was pushed)", () => {
  // The tenant kept BUSINESS (349); STARTER (59) had been pushed for the renewal.
  const kept = (over: Partial<SubRow> = {}) =>
    row({ downgradeToPlanKey: null, downgradeEffectiveAt: null, ...over });

  it("puts Stripe back on the kept plan's price (proration none) when it still bills the cleared target", async () => {
    const { svc, stripe } = make([kept()], [baseItem({ unit_amount: 5900 })]);
    await svc.restoreAfterScheduleCleared("t1", "STARTER");

    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
    const [, params, opts] = stripe.updateSubscription.mock.calls[0];
    expect(params.proration_behavior).toBe("none");
    expect(params.items[0].price_data.unit_amount).toBe(34900);
    expect(opts.idempotencyKey).toContain("scheduled-price-restore");
    expect(stripe.amountOf("si_base")).toBe(34900);
  });

  it("leaves Stripe alone when it was never pushed (still the kept price), or when something else moved it", async () => {
    const never = make([kept()], [baseItem()]); // 34900 already
    await never.svc.restoreAfterScheduleCleared("t1", "STARTER");
    const other = make([kept()], [baseItem({ unit_amount: 12345 })]);
    await other.svc.restoreAfterScheduleCleared("t1", "STARTER");
    expect(never.stripe.updateSubscription).not.toHaveBeenCalled();
    expect(other.stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("does nothing while a (re-)scheduled downgrade exists, and for a custom fee whose price never moved", async () => {
    const resched = make(
      [kept({ downgradeToPlanKey: "STARTER", downgradeEffectiveAt: at(48) })],
      [baseItem({ unit_amount: 5900 })],
    );
    await resched.svc.restoreAfterScheduleCleared("t1", "STARTER");
    const fee = make([kept({ priceOverrideMonthly: 200 })], [baseItem({ unit_amount: 20000 })]);
    await fee.svc.restoreAfterScheduleCleared("t1", "STARTER");
    expect(resched.stripe.updateSubscription).not.toHaveBeenCalled();
    expect(fee.stripe.updateSubscription).not.toHaveBeenCalled();
  });

  // W-1464 R-305 m3: a wall refusal is a hold (one held row), not a drift to reconcile.
  it("a wall refusal is recorded as HELD, not as needs_reconcile, and nothing is pushed", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { svc, stripe, prisma } = make([kept()], [baseItem({ unit_amount: 5900 })], "TEST");
    prisma.auditLog = { ...prisma.auditLog, create: jest.fn().mockResolvedValue({}) };
    await expect(svc.restoreAfterScheduleCleared("t1", "STARTER")).resolves.toBeUndefined();
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    expect(error.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("needs_reconcile");
    const actions = prisma.auditLog.create.mock.calls.map((c: any[]) => c[0].data.action);
    expect(actions).toEqual(["LIVE_PAYMENTS_HELD"]);
    expect(warn).toHaveBeenCalled();
    error.mockRestore();
    warn.mockRestore();
  });

  it("a failure is ALERTED and never thrown to the tenant whose resume already committed", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { svc, stripe } = make([kept()], [baseItem({ unit_amount: 5900 })]);
    stripe.getSubscription.mockRejectedValueOnce(new Error("stripe down"));
    await expect(svc.restoreAfterScheduleCleared("t1", "STARTER")).resolves.toBeUndefined();
    expect(error.mock.calls.map((c) => String(c[0])).join("\n")).toContain("needs_reconcile");
    error.mockRestore();
  });
});

describe("the idempotency key names the state it moves between (review)", () => {
  it("push -> restore -> re-push of the SAME schedule goes out under a DIFFERENT key (Stripe never replays the first)", async () => {
    const { svc, stripe, rows } = make();
    await svc.apply("t1", NOW); // 34900 -> 5900
    const firstKey = stripe.updateSubscription.mock.calls[0][2].idempotencyKey;

    // The tenant keeps its plan: the schedule is cleared and Stripe is put back (34900)...
    const schedule = { to: rows[0].downgradeToPlanKey, at: rows[0].downgradeEffectiveAt };
    rows[0].downgradeToPlanKey = null;
    rows[0].downgradeEffectiveAt = null;
    await svc.restoreAfterScheduleCleared("t1", "STARTER");
    expect(stripe.amountOf("si_base")).toBe(34900);

    // ... and later schedules the very same downgrade again (same effective date).
    rows[0].downgradeToPlanKey = schedule.to;
    rows[0].downgradeEffectiveAt = schedule.at;
    await svc.apply("t1", NOW);

    const last = stripe.updateSubscription.mock.calls.at(-1)!;
    expect(last[1].items[0].price_data.unit_amount).toBe(5900);
    expect(last[2].idempotencyKey).not.toBe(firstKey);
    expect(stripe.amountOf("si_base")).toBe(5900);
  });
});

describe("one attempt = one idempotency key, computed before the call and reused by its retry (review)", () => {
  it("a lost response (Stripe applied it, the reply failed, Stripe unreadable) is retried under the SAME key and replayed - applied exactly once", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { svc, stripe } = make();
    const apply = stripe.updateSubscription.getMockImplementation()!;
    stripe.updateSubscription.mockImplementationOnce(async (...a: any[]) => {
      await (apply as any)(...a); // Stripe commits...
      throw new Error("socket hang up"); // ...the reply is lost
    });
    // the first read (the attempt's state) works; the verify re-read after the failure does not
    const read = stripe.getSubscription.getMockImplementation()!;
    stripe.getSubscription
      .mockImplementationOnce(read)
      .mockRejectedValueOnce(new Error("stripe unreadable"));

    const out = await svc.apply("t1", NOW);

    expect(out).toMatchObject({ applied: true, amountCents: 5900 });
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(2);
    const [k1, k2] = stripe.updateSubscription.mock.calls.map((c: any[]) => c[2].idempotencyKey);
    expect(k2).toBe(k1); // the retry REUSES the attempt's key - never recomputed
    expect(out.applied && out.key).toBe(k1);
    expect(stripe.state.prices).toBe(1); // Stripe replayed the second send: ONE price minted, not two
    expect(stripe.amountOf("si_base")).toBe(5900);
    warn.mockRestore();
  });

  it("a lost response whose re-read shows it landed is simply done: no second send at all", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { svc, stripe } = make();
    const apply = stripe.updateSubscription.getMockImplementation()!;
    stripe.updateSubscription.mockImplementationOnce(async (...a: any[]) => {
      await (apply as any)(...a);
      throw new Error("socket hang up");
    });
    await svc.apply("t1", NOW);
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
    expect(stripe.amountOf("si_base")).toBe(5900);
    warn.mockRestore();
  });

  it("an update that did NOT land is retried once under the same key and applies; a second failure is a 503", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const ok = make();
    ok.stripe.updateSubscription.mockRejectedValueOnce(new Error("timeout"));
    await ok.svc.apply("t1", NOW);
    const keys = ok.stripe.updateSubscription.mock.calls.map((c: any[]) => c[2].idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(ok.stripe.amountOf("si_base")).toBe(5900);

    const bad = make();
    bad.stripe.updateSubscription.mockRejectedValue(new Error("down"));
    await expect(bad.svc.apply("t1", NOW)).rejects.toMatchObject({ status: 503 });
    expect(bad.stripe.updateSubscription).toHaveBeenCalledTimes(2);
    warn.mockRestore();
    error.mockRestore();
  });
});

describe("a failed push is never replayed by the NEXT request (per-apply nonce)", () => {
  it("Stripe caches a failed key for 24 h: two separate apply() calls after a failure go out under DIFFERENT keys, and the second applies", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { svc, stripe } = make();
    const apply = stripe.updateSubscription.getMockImplementation()!;
    const failedKeys = new Set<string>();
    let outage = true;
    stripe.updateSubscription.mockImplementation(async (id: any, params: any, opts: any) => {
      // Stripe idempotency: a key whose first result was a 5xx replays that 5xx for 24 h
      if (failedKeys.has(opts.idempotencyKey)) throw new Error("cached 500 for this key");
      if (outage) {
        failedKeys.add(opts.idempotencyKey);
        throw new Error("500 api_error");
      }
      return (apply as any)(id, params, opts);
    });

    await expect(svc.apply("t1", NOW)).rejects.toMatchObject({ status: 503 });
    const first = stripe.updateSubscription.mock.calls.map((c: any[]) => c[2].idempotencyKey);
    expect(first).toHaveLength(2);
    expect(first[1]).toBe(first[0]); // the in-attempt retry still reuses its key

    outage = false; // Stripe is back; the hourly sweep / a second webhook calls apply() again
    const out = await svc.apply("t1", NOW);
    const second = stripe.updateSubscription.mock.calls.at(-1)![2].idempotencyKey;
    expect(second).not.toBe(first[0]);
    expect(out).toMatchObject({ applied: true, amountCents: 5900 });
    expect(stripe.amountOf("si_base")).toBe(5900); // not the old price at renewal
    warn.mockRestore();
    error.mockRestore();
  });
});

describe("isDowngradePricePushed (what the plan-price fan-out asks, under the lock)", () => {
  it("true only when the live base item already bills the downgrade target's price", async () => {
    expect(
      await make([row()], [baseItem({ unit_amount: 5900 })]).svc.isDowngradePricePushed("t1"),
    ).toBe(true);
    // Scheduled but not pushed yet: Stripe still bills the current plan's price.
    expect(await make([row()], [baseItem()]).svc.isDowngradePricePushed("t1")).toBe(false);
  });

  it("false when there is nothing to protect: no schedule, no Stripe subscription, or a custom fee that never moved", async () => {
    expect(
      await make(
        [row({ downgradeToPlanKey: null, downgradeEffectiveAt: null })],
        [baseItem({ unit_amount: 5900 })],
      ).svc.isDowngradePricePushed("t1"),
    ).toBe(false);
    expect(
      await make(
        [row({ stripeSubId: null })],
        [baseItem({ unit_amount: 5900 })],
      ).svc.isDowngradePricePushed("t1"),
    ).toBe(false);
    expect(
      await make(
        [row({ priceOverrideMonthly: 200 })],
        [baseItem({ unit_amount: 20000 })],
      ).svc.isDowngradePricePushed("t1"),
    ).toBe(false);
  });

  it("an unreadable Stripe answers true: the fan-out leaves it alone rather than revert blind", async () => {
    const { svc, stripe } = make();
    stripe.getSubscription.mockRejectedValueOnce(new Error("stripe down"));
    expect(await svc.isDowngradePricePushed("t1")).toBe(true);
  });
});

describe("restoreIfPushedLocked (the caller holds the lock and is about to prorate)", () => {
  const kept = (over: Partial<SubRow> = {}) => row({ ...over });

  it("LOW: an unresolvable price THROWS a coded error for a caller that is about to prorate (it must not go on blind)", async () => {
    const { svc, stripe, catalog } = make([kept()], [baseItem({ unit_amount: 5900 })]);
    catalog.getVersionForTenant.mockResolvedValue({
      ...CATALOG,
      definitions: [{ planKey: "BUSINESS", name: "Business", monthlyPrice: null }],
    });
    const err: any = await svc
      .restoreIfPushedLocked("t1", "STARTER", { mustBeCleared: false })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse().code).toBe("SCHEDULED_PRICE_CHANGE_REFUSED");
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("N4: the refusal a TENANT sees (default audience) has no operator wording; an ADMIN keeps 'Resolve the plan's price first'", async () => {
    const unresolvable = () => {
      const m = make([kept()], [baseItem({ unit_amount: 5900 })]);
      m.catalog.getVersionForTenant.mockResolvedValue({
        ...CATALOG,
        definitions: [{ planKey: "BUSINESS", name: "Business", monthlyPrice: null }],
      });
      return m.svc;
    };
    const tenantErr: any = await unresolvable()
      .restoreIfPushedLocked("t1", "STARTER", { mustBeCleared: false })
      .catch((e) => e);
    expect(tenantErr.getResponse().code).toBe("SCHEDULED_PRICE_CHANGE_REFUSED");
    expect(tenantErr.getResponse().message).toBe(SCHEDULED_PRICE_TENANT_REFUSED);
    expect(tenantErr.getResponse().message).not.toMatch(/stripe|resolve|verified/i);

    const adminErr: any = await unresolvable()
      .restoreIfPushedLocked("t1", "STARTER", { mustBeCleared: false, audience: "admin" })
      .catch((e) => e);
    expect(adminErr.getResponse().code).toBe("SCHEDULED_PRICE_CHANGE_REFUSED");
    expect(adminErr.getResponse().message).toContain("Resolve the plan's price first");
  });

  it("... but a best-effort caller (resume / cancel, already committed) just returns", async () => {
    const { svc, catalog } = make(
      [kept({ downgradeToPlanKey: null, downgradeEffectiveAt: null })],
      [baseItem({ unit_amount: 5900 })],
    );
    catalog.getVersionForTenant.mockResolvedValue({
      ...CATALOG,
      definitions: [{ planKey: "BUSINESS", name: "Business", monthlyPrice: null }],
    });
    await expect(
      svc.restoreIfPushedLocked("t1", "STARTER", { mustBeCleared: true }),
    ).resolves.toBeUndefined();
  });

  it("LOW: a target a grandfathered pin predates is priced from the published catalog (as apply() does) and restored", async () => {
    // The pinned version has no LITE; the published one prices it at 59. Stripe holds the pushed 5900.
    const { svc, stripe, catalog } = make(
      [kept({ downgradeToPlanKey: "LITE" })],
      [baseItem({ unit_amount: 5900 })],
    );
    catalog.getPublishedVersion.mockResolvedValue({
      ...CATALOG,
      definitions: [
        ...CATALOG.definitions,
        { planKey: "LITE", name: "Lite", monthlyPrice: 59, annualPrice: null },
      ],
    });
    await svc.restoreIfPushedLocked("t1", "LITE", { mustBeCleared: false });
    expect(stripe.amountOf("si_base")).toBe(34900);
  });
});

describe("restoreAfterScheduleCleared under a lock collision", () => {
  it("NIT: a lock timeout is ALERTED (needs_reconcile), nothing is sent, and the lock is tried exactly once (no retry)", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { LockTimeoutError } = jest.requireMock("../common/db-locks");
    mockWithAdvisoryLock.mockRejectedValueOnce(new LockTimeoutError());
    const { svc, stripe } = make(
      [row({ downgradeToPlanKey: null, downgradeEffectiveAt: null })],
      [baseItem({ unit_amount: 5900 })],
    );

    await expect(svc.restoreAfterScheduleCleared("t1", "STARTER")).resolves.toBeUndefined();

    expect(mockWithAdvisoryLock).toHaveBeenCalledTimes(1);
    expect(stripe.getSubscription).not.toHaveBeenCalled();
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    expect(error.mock.calls.map((c) => String(c[0])).join("\n")).toContain("needs_reconcile");
    error.mockRestore();
  });
});

describe("the backup sweep (applyDue)", () => {
  it("pushes at T-48h when the webhook was missed", async () => {
    const { svc, stripe } = make([row({ downgradeEffectiveAt: at(48) })]);
    expect(await svc.applyDue(NOW)).toEqual({ pushed: 1, held: 0 });
    expect(stripe.amountOf("si_base")).toBe(5900);
  });

  it("does nothing yet earlier than 48 h before the period end", async () => {
    const { svc, stripe } = make([row({ downgradeEffectiveAt: at(49) })]);
    expect(await svc.applyDue(NOW)).toEqual({ pushed: 0, held: 0 });
    expect(stripe.getSubscription).not.toHaveBeenCalled();
    expect(SCHEDULED_PRICE_LEAD_MS).toBe(48 * HOUR);
  });

  it("NEVER after the period end: a past-due date is not even a candidate", async () => {
    const { svc, stripe } = make([row({ downgradeEffectiveAt: at(-1) })]);
    expect(await svc.applyDue(NOW)).toEqual({ pushed: 0, held: 0 });
    expect(stripe.getSubscription).not.toHaveBeenCalled();
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("is idempotent across ticks and with the webhook that already did the job", async () => {
    const { svc, stripe } = make();
    await svc.apply("t1", NOW); // the webhook
    expect(await svc.applyDue(NOW)).toEqual({ pushed: 0, held: 0 });
    expect(await svc.applyDue(NOW)).toEqual({ pushed: 0, held: 0 });
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
  });

  it("one tenant that cannot be pushed is held back and never stops the next", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { svc, stripe } = make(
      [row(), row({ tenantId: "t2", stripeSubId: "sub_2" })],
      [baseItem()],
    );
    stripe.getSubscription.mockRejectedValueOnce(new Error("stripe down"));
    expect(await svc.applyDue(NOW)).toEqual({ pushed: 1, held: 1 });
    error.mockRestore();
  });

  // W-1464 R-305 m4: a business the wall holds is expected, not a fault: logged at warn, never at error.
  it("a held (non-PRODUCTION) business is logged at warn, not error, and counted held", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { svc, stripe } = make([row({ downgradeEffectiveAt: at(48) })], [baseItem()], "TEST");
    expect(await svc.applyDue(NOW)).toEqual({ pushed: 0, held: 1 });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("held back");
    error.mockRestore();
    warn.mockRestore();
  });
});

describe("the invoice.upcoming webhook", () => {
  // The webhook path calls apply(tenantId) with no `now`, so it reads the real clock; the fixtures
  // (baseItem's current_period_end = NOW + 48h) are relative to NOW. Freeze Date alone at NOW: the
  // path awaits promises and the lock queue, so nextTick / setImmediate / timers stay real.
  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function wire(
    rows: SubRow[] = [row()],
    items: any[] = [baseItem()],
    tenantClass: string | null = "PRODUCTION",
  ) {
    const m = make(rows, items, tenantClass);
    const billingPrisma: any = {
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      tenantSubscription: {
        findFirst: jest.fn(async ({ where }: any) => {
          const r = rows.find((x) => x.stripeSubId === where.stripeSubId);
          return r
            ? {
                ...r,
                stripeCustomerId: "cus_1",
                tenant: { id: r.tenantId, slug: "acme", name: "Acme" },
              }
            : null;
        }),
      },
    };
    const billing = new BillingService(
      billingPrisma,
      m.stripe as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      m.svc,
    );
    const evt = (over: Record<string, unknown> = {}) => ({
      id: "evt_up_1",
      type: "invoice.upcoming",
      data: {
        object: {
          customer: "cus_1",
          parent: { subscription_details: { subscription: "sub_1" } },
          ...over,
        },
      },
    });
    return { ...m, billing, evt };
  }

  // W-1464 R-305 M1: through the real webhook entry point (not svc.apply), a business the wall holds must be
  // acknowledged (the handler resolves, so the controller answers 200), leave a held row, and charge nothing.
  it.each([["TEST"], ["DEMO"], ["INTERNAL"], [null], ["SOMETHING_NEW"]])(
    "invoice.upcoming for a %s business is held and acknowledged, never thrown to Stripe",
    async (cls) => {
      const { billing, evt, stripe } = wire([row()], [baseItem()], cls as string | null);
      await expect(billing.handleWebhookEvent(evt())).resolves.toBeUndefined();
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
      const audit = (billing as any).prisma.auditLog.create;
      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit.mock.calls[0][0].data.action).toBe("LIVE_PAYMENTS_HELD");
      // n2: the Stripe event id, with the subscription id in meta (the upcoming invoice has no id yet)
      expect(audit.mock.calls[0][0].data.entityId).toBe("evt_up_1");
      expect(audit.mock.calls[0][0].data.meta.stripeSubId).toBe("sub_1");
    },
  );

  it("a scheduled downgrade is pushed once when Stripe announces the renewal", async () => {
    const { billing, evt, stripe } = wire();
    await billing.handleWebhookEvent(evt());
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
    expect(stripe.amountOf("si_base")).toBe(5900);
  });

  it("W-3027: a renewal before the change's date is acknowledged and leaves the card alone [5900]", async () => {
    const { billing, evt, stripe } = wire([
      row({ downgradeEffectiveAt: new Date("2027-04-01T12:00:00Z") }),
    ]);
    await expect(billing.handleWebhookEvent(evt())).resolves.toBeUndefined();
    expect(stripe.amountOf("si_base")).toBe(34900);
  });

  it("the same event delivered again is a no-op (the push itself is idempotent)", async () => {
    const { billing, evt, stripe } = wire();
    await billing.handleWebhookEvent(evt());
    await billing.handleWebhookEvent(evt());
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
  });

  it("an invoice for another customer or subscription is ignored", async () => {
    const { billing, evt, stripe } = wire();
    await billing.handleWebhookEvent(evt({ customer: "cus_other" }));
    await billing.handleWebhookEvent(
      evt({ parent: { subscription_details: { subscription: "sub_nope" } } }),
    );
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("a refusal (an annual item) is alerted and ACKNOWLEDGED - a redelivery could never succeed", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { billing, evt, stripe } = wire([row()], [baseItem({}, { interval: "year" })]);
    await expect(billing.handleWebhookEvent(evt())).resolves.toBeUndefined();
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    expect(error.mock.calls.map((c) => String(c[0])).join("\n")).toContain("cannot be applied");
    error.mockRestore();
  });

  it("a lock collision FAILS the webhook (Stripe redelivers) and pushes nothing", async () => {
    const { LockTimeoutError } = jest.requireMock("../common/db-locks");
    mockWithAdvisoryLock.mockRejectedValueOnce(new LockTimeoutError());
    const { billing, evt, stripe } = wire();
    await expect(billing.handleWebhookEvent(evt())).rejects.toBeInstanceOf(ConflictException);
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("without the scheduled-price service the event is acknowledged and ignored (older wiring)", async () => {
    const billing = new BillingService(
      { tenantSubscription: { findFirst: jest.fn() } } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await expect(
      billing.handleWebhookEvent({ id: "e", type: "invoice.upcoming", data: { object: {} } }),
    ).resolves.toBeUndefined();
  });
});

// W-1464 R-282 M2: pushing or restoring a scheduled price changes what the subscription charges.
describe("the live-payments wall (W-1464)", () => {
  it.each(["TEST", "DEMO", "INTERNAL", null])(
    "class %p: apply() is refused with the coded 409 before any Stripe write",
    async (tenantClass) => {
      const { svc, stripe } = make([row()], [baseItem()], tenantClass);
      await expect(svc.apply("t1", NOW)).rejects.toMatchObject({
        status: 409,
        response: { code: "LIVE_PAYMENTS_OFF" },
      });
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
    },
  );

  it.each(["TEST", "DEMO", "INTERNAL", null])(
    "class %p: the restore of an earlier push is refused with the coded 409 before any Stripe write",
    async (tenantClass) => {
      const { svc, stripe } = make(
        [row({ downgradeToPlanKey: null, downgradeEffectiveAt: null })],
        [baseItem({ unit_amount: 5900 })],
        tenantClass,
      );
      await expect(
        svc.restoreIfPushedLocked("t1", "STARTER", { mustBeCleared: true }),
      ).rejects.toMatchObject({ status: 409, response: { code: "LIVE_PAYMENTS_OFF" } });
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
    },
  );
});
