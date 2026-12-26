import { BadRequestException } from "@nestjs/common";
import { SubscriptionService } from "./subscription.service";
import { pinWallClock } from "../testing/pin-clock";
import { billingStatusOf } from "./billing-status";

/**
 * SA-1547 PR-3 R4 (the wire carries what the confirm prints): `getSubscription` returns `selfPay` with the plan
 * name, the server price, the add-on lines and the anchor the slot would use. Every figure is server-made; the
 * web does no arithmetic.
 */
const PINNED = "2026-11-15T09:00:00Z";

function build(opts: {
  status?: string;
  readOnlyReason?: string | null;
  trialEndsAt?: Date | null;
  planKey?: string;
  stripeSubId?: string | null;
  priceOverrideMonthly?: number | null;
  addonPrice?: number;
  addonQty?: number;
  pricing?: { resolveTenantPricing: jest.Mock };
  /** AUTOPAY-1 PR-A1: billing.activeNoCardPayNow as the switch service reads it; absent = no service wired. */
  activeNoCard?: "on" | "off" | "unknown";
  /** AUTOPAY-1 PR-A1: an OPEN RouteFlow invoice is on file for the tenant. */
  openRfInvoice?: boolean;
}) {
  const catalog = {
    getVersionForTenant: jest.fn().mockResolvedValue({
      definitions: [{ planKey: "STARTER", monthlyPrice: 99, annualPrice: 990, isCustom: false }],
      addonSkus: [{ sku: "FORECASTING", name: "Forecasting", monthlyPrice: opts.addonPrice ?? 25 }],
    }),
  } as any;
  const prisma = {
    tenant: { findUnique: jest.fn().mockResolvedValue({ class: "PRODUCTION", deletedAt: null }) },
    tenantSubscription: {
      findUnique: jest.fn().mockResolvedValue({
        stripeSubId: opts.stripeSubId ?? null,
        externalPayment: false,
        couponFull: false,
        priceOverrideMonthly: opts.priceOverrideMonthly ?? null,
      }),
    },
    tenantAddon: {
      findMany: jest.fn().mockResolvedValue([
        {
          sku: "FORECASTING",
          addonKey: "FORECASTING",
          quantity: opts.addonQty ?? 2,
          isComp: false,
          active: true,
        },
      ]),
    },
    auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    billingNotificationLog: { findFirst: jest.fn().mockResolvedValue(null) }, // nobody asked it to pay
    rfInvoice: {
      findFirst: jest.fn().mockResolvedValue(opts.openRfInvoice ? { id: "rfi_1" } : null),
    },
  } as any;
  const entitlements = {
    resolve: jest.fn().mockResolvedValue({
      planKey: opts.planKey ?? "STARTER",
      planName: "Starter",
      status: opts.status ?? "READ_ONLY",
      readOnlyReason: opts.readOnlyReason === undefined ? "trial_expired" : opts.readOnlyReason,
      planVersionId: "v7",
      trialEndsAt: opts.trialEndsAt ?? null,
    }),
  } as any;
  const activeNoCard = opts.activeNoCard
    ? {
        read: jest.fn().mockResolvedValue(opts.activeNoCard),
        isEnabled: jest.fn().mockResolvedValue(opts.activeNoCard === "on"),
      }
    : undefined;
  // the switch service is the constructor's last optional seam (cast: the red commit predates the parameter)
  const svc = new (SubscriptionService as any)(
    prisma,
    catalog,
    entitlements,
    {} as any,
    undefined,
    undefined,
    undefined,
    undefined,
    opts.pricing &&
      ({ priceAt: (t: string) => opts.pricing!.resolveTenantPricing(t), ...opts.pricing } as any),
    activeNoCard,
  ) as SubscriptionService;
  return Object.assign(svc, { prismaMock: prisma, activeNoCardMock: activeNoCard });
}

describe("SubscriptionService.getSubscription: selfPay (R4)", () => {
  beforeEach(() => pinWallClock(PINNED));
  afterEach(() => jest.useRealTimers());

  it("a trial-expired business: eligible, with plan name, server price, add-on lines and the anchor", async () => {
    const view = await build({}).getSubscription("t1");
    expect(view.selfPay).toEqual({
      eligible: true,
      reason: "trial_expired",
      planKey: "STARTER",
      planName: "Starter",
      monthly: 99,
      addons: [{ name: "Forecasting", monthly: 50 }],
      firstFullChargeAt: new Date("2026-12-01T12:00:00.000Z"),
    });
  });

  it("a custom fee is the price the confirm prints (the quoted fee, never the catalog figure)", async () => {
    const view = await build({ priceOverrideMonthly: 79 }).getSubscription("t1");
    expect(view.selfPay?.monthly).toBe(79);
  });

  it("M2: every money value on the wire is rounded once (an add-on line of 0.1 x 3 is 0.3, not 0.30000000000000004)", async () => {
    const view = await build({ addonPrice: 0.1, addonQty: 3 }).getSubscription("t1");
    expect(view.selfPay?.addons).toEqual([{ name: "Forecasting", monthly: 0.3 }]);
  });

  it("L3: the price printed is the one checkout bills (resolveTenantPricing), not a re-derivation", async () => {
    const pricing = {
      resolveTenantPricing: jest.fn().mockResolvedValue({ monthly: 88.005, planKey: "STARTER" }),
    };
    const view = await build({ pricing }).getSubscription("t1");
    expect(pricing.resolveTenantPricing).toHaveBeenCalledWith("t1");
    expect(view.selfPay?.monthly).toBe(88.01);
  });

  it("L3: a business the resolver cannot price (a business refusal) is not eligible: no_price", async () => {
    const pricing = {
      resolveTenantPricing: jest.fn().mockRejectedValue(new BadRequestException("no price")),
    };
    const view = await build({ pricing }).getSubscription("t1");
    expect(view.selfPay).toMatchObject({ eligible: false, reason: "no_price", monthly: null });
  });

  it("L3: a business that cannot pay anyway (ACTIVE) never calls the resolver", async () => {
    const pricing = { resolveTenantPricing: jest.fn() };
    await build({ pricing, status: "ACTIVE", readOnlyReason: null }).getSubscription("t1");
    expect(pricing.resolveTenantPricing).not.toHaveBeenCalled();
  });

  it("R1: a TRIAL business with days left gets selfPay.eligible false", async () => {
    const view = await build({ status: "TRIAL", readOnlyReason: null }).getSubscription("t1");
    expect(view.selfPay).toMatchObject({ eligible: false, reason: "trial_active" });
  });

  // AUTOPAY-1 PR-E: a TRIAL whose end has passed while the rollout pause holds the expiry (status still TRIAL).
  const trialEndingAt = (msBeforeNow: number) =>
    build({
      status: "TRIAL",
      readOnlyReason: null,
      trialEndsAt: new Date(new Date(PINNED).getTime() - msBeforeNow),
    });

  it("TRIAL 1h past end -> trial_expired eligible", async () => {
    const view = await trialEndingAt(60 * 60 * 1000).getSubscription("t1");
    expect(view.selfPay).toMatchObject({ eligible: true, reason: "trial_expired" });
  });

  it("at the exact millisecond of the end it is eligible, and billing-status agrees (one rule: end <= now)", async () => {
    const view = await trialEndingAt(0).getSubscription("t1");
    expect(view.selfPay).toMatchObject({ eligible: true, reason: "trial_expired" });
    const status = billingStatusOf({
      subscription: view,
      paymentDue: { due: false, cardNeeded: false } as any,
      now: new Date(PINNED),
      timeZone: "America/Chicago",
      isAdmin: true,
    });
    expect(status).toMatchObject({ state: "trial_ended", action: { kind: "pay_now" } });
  });

  it("one millisecond before the end it is still a trial with days left: a card can be added, charged after it (W-2917 P3)", async () => {
    const view = await trialEndingAt(-1).getSubscription("t1");
    expect(view.selfPay).toMatchObject({ eligible: true, reason: "trial_active" });
  });

  it("a business with a Stripe subscription id is not eligible", async () => {
    const view = await build({ stripeSubId: "sub_1" }).getSubscription("t1");
    expect(view.selfPay).toMatchObject({ eligible: false, reason: "live_subscription" });
  });

  it("inside the 91-minute window the anchor shown is the one the slot will use once it reopens (the 1st after)", async () => {
    jest.useRealTimers();
    pinWallClock("2026-12-01T11:00:00Z");
    const view = await build({}).getSubscription("t1");
    expect(view.selfPay?.firstFullChargeAt).toEqual(new Date("2027-01-01T12:00:00.000Z"));
  });

  // AUTOPAY-1 PR-A1: an ACTIVE business with no card (no Stripe subscription id).
  const activeNoCard = (o: { activeNoCard?: "on" | "off" | "unknown"; openRfInvoice?: boolean }) =>
    build({ status: "ACTIVE", readOnlyReason: null, ...o });

  it("A1.5 switch off: ACTIVE no card -> {eligible:false, reason:'active_no_card'}", async () => {
    const view = await activeNoCard({ activeNoCard: "off" }).getSubscription("t1");
    expect(view.selfPay).toMatchObject({ eligible: false, reason: "active_no_card" });
  });

  it("A1.5 switch unknown (a read error) or no switch service: still refused active_no_card", async () => {
    for (const s of ["unknown", undefined] as const) {
      const view = await activeNoCard({ activeNoCard: s }).getSubscription("t1");
      expect(view.selfPay).toMatchObject({ eligible: false, reason: "active_no_card" });
    }
  });

  it("A1.5 switch on: ACTIVE no card is eligible active_no_card at the plan it holds", async () => {
    const view = await activeNoCard({ activeNoCard: "on" }).getSubscription("t1");
    expect(view.selfPay).toMatchObject({
      eligible: true,
      reason: "active_no_card",
      planKey: "STARTER",
      monthly: 99,
    });
  });

  it("A1.5 switch on, an OPEN RouteFlow invoice: refused invoiced (one findFirst, id only)", async () => {
    const svc = activeNoCard({ activeNoCard: "on", openRfInvoice: true });
    const view = await svc.getSubscription("t1");
    expect(view.selfPay).toMatchObject({ eligible: false, reason: "invoiced" });
    expect((svc as any).prismaMock.rfInvoice.findFirst).toHaveBeenCalledWith({
      where: { tenantId: "t1", status: "OPEN" },
      select: { id: true },
    });
  });

  it("A1.5 a row that is not ACTIVE-with-no-card reads neither the switch nor the invoices", async () => {
    for (const svc of [
      build({ activeNoCard: "on" }),
      build({ activeNoCard: "on", status: "ACTIVE", readOnlyReason: null, stripeSubId: "sub_1" }),
    ]) {
      await svc.getSubscription("t1");
      expect((svc as any).activeNoCardMock.isEnabled).not.toHaveBeenCalled();
      expect((svc as any).activeNoCardMock.read).not.toHaveBeenCalled();
      expect((svc as any).prismaMock.rfInvoice.findFirst).not.toHaveBeenCalled();
    }
  });
});
