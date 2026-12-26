import { ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { FORBIDDEN_MESSAGE } from "@nestjs/core/guards/constants";
import { RolesGuard } from "../auth/guards/roles.guard";
import { NoImpersonationGuard } from "../auth/guards/no-impersonation.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { NoImpersonation } from "../auth/decorators/no-impersonation.decorator";
import { UserRole } from "@prisma/client";
import { assertRouteAdmission } from "./checkout-admission";
import { firstChargeAnchor } from "./checkout-anchor";
import { SettingsBillingController } from "./settings-billing.controller";
import { QuoteDto } from "./dto/quote.dto";
import { cardFirstUnavailable } from "./subscription-mutation.service";

interface AuthUser {
  tenantId: string | null;
  sub?: string;
  role?: string;
  impersonatedBy?: string;
}

/** Instantiate the controller with mocked proration + mutations (+ billing) only (no
 *  Nest module needed). */
function make(
  opts: {
    change?: any;
    checkoutResult?: any;
    planKey?: string;
    /** SA-1547: the server's Pay now verdict the checkout route reads (default: eligible). */
    selfPay?: { eligible: boolean; reason: string } | undefined;
    billing?: string;
    refusal?: { code: string; message: string } | null;
    /** SA-690: the tenant's status is TRIAL. */
    trial?: boolean;
    /** AUTOPAY-1 PR-1: the card-first switch (undefined = no service, which reads as OFF). */
    cardFirst?: boolean;
    /** AUTOPAY-1 W2.12: the tri-state read (PR-G); defaults to the boolean above. */
    cardFirstState?: "on" | "off" | "unknown";
    /** AUTOPAY-1 PR-1: selfServePlanGate's outcome for this tenant's pick (default CHECKOUT, a card-less TRIAL). */
    gate?: { kind: string; code?: string };
    /** AUTOPAY-1 PR-1 (C3): the monthly a pick session bills (BillingService.checkoutPickLines). */
    pickMonthly?: number;
    /** W2 fix round: the lines a pick session bills (checkoutPickLines); default the plan line only. */
    pickLines?: Array<{ name: string; quantity: number; monthly: number }>;
    /** W2 fix round: the lines a bodyless Pay now session bills (checkoutPayNowLines); default the plan line only. */
    payNowLines?: Array<{ name: string; quantity: number; monthly: number }>;
  } = {},
) {
  const subscription = {
    getSubscription: jest.fn().mockResolvedValue({
      planKey: opts.planKey ?? "STARTER",
      selfPay: "selfPay" in opts ? opts.selfPay : { eligible: true, reason: "trial_expired" },
    }),
  } as any;
  const proration = {
    quote: jest.fn().mockResolvedValue({ subtotalMonthly: 173, lines: [] }),
    prorationPreview: jest.fn().mockResolvedValue({ sku: "FORECASTING", proratedToday: 6.4 }),
  } as any;
  const mutations = {
    addonBillingMode: jest.fn().mockResolvedValue(opts.billing ?? "STRIPE"),
    addonEnableRefusal: jest.fn().mockResolvedValue(opts.refusal ?? null),
    isTrialTenant: jest.fn().mockResolvedValue(opts.trial ?? false),
    planChangePreview: jest
      .fn()
      .mockResolvedValue(opts.change ?? { action: "UPGRADE", proratedNow: 12.3 }),
  } as any;
  const billing = {
    createCheckoutSession: jest
      .fn()
      .mockResolvedValue(
        opts.checkoutResult ?? { checkoutUrl: "https://checkout.stripe.com/x", sessionId: "cs_1" },
      ),
    checkoutPickMonthly: jest.fn().mockResolvedValue(opts.pickMonthly ?? 99),
    // W2 fix round: the quote's CHECKOUT reads every line the session bills (here the plan line only)
    checkoutPickLines: jest.fn(async () => ({
      monthly: opts.pickMonthly ?? 99,
      lines: opts.pickLines ?? [{ name: "Core", quantity: 1, monthly: opts.pickMonthly ?? 99 }],
      total: opts.pickMonthly ?? 99,
      firstChargeAt: firstChargeAnchor(new Date()),
    })),
    checkoutPayNowLines: jest.fn(async () => ({
      monthly: 99,
      lines: opts.payNowLines ?? [{ name: "Starter", quantity: 1, monthly: 99 }],
      total: 99,
      firstChargeAt: firstChargeAnchor(new Date()),
    })),
  } as any;
  // AUTOPAY-1 PR-1: the card-first switch (absent = OFF) and the gate's outcome for a plan pick
  const cardFirst =
    opts.cardFirst === undefined
      ? undefined
      : {
          isEnabled: jest.fn().mockResolvedValue(opts.cardFirst),
          read: jest.fn().mockResolvedValue(opts.cardFirstState ?? (opts.cardFirst ? "on" : "off")),
        };
  mutations.planGateOutcome = jest.fn().mockResolvedValue(opts.gate ?? { kind: "CHECKOUT" });
  const controller = new SettingsBillingController(
    subscription,
    proration,
    mutations,
    billing,
    {} as any,
    cardFirst as any,
  );
  return { controller, subscription, proration, mutations, billing };
}

describe("SettingsBillingController.quote (REG-B58 T3)", () => {
  it("REG-B58 T3 carries the plan-change preview, spread over the quote", async () => {
    const change = {
      action: "UPGRADE",
      proratedNow: 123.45,
      keepsRenewalAt: new Date("2026-10-01T00:00:00.000Z"),
    };
    const { controller, proration, mutations } = make({ change });
    const dto: QuoteDto = { planKey: "BUSINESS", cycle: "MONTHLY" } as QuoteDto;
    const user: AuthUser = { tenantId: "t1", sub: "u1" };

    const result = await controller.quote(user as any, dto);

    // AUTOPAY-1 PR-1 (C2): every action but CHECKOUT carries monthly and firstChargeAt as null
    expect(result.change).toEqual({ ...change, monthly: null, firstChargeAt: null });
    expect(result.subtotalMonthly).toBe(173); // still the underlying quote, not replaced
    expect(mutations.planChangePreview).toHaveBeenCalledWith("t1", dto.planKey, dto.cycle);
    expect(proration.quote).toHaveBeenCalledWith(dto);
  });

  it("REG-B58 T3 (Amendment 2) no tenant context (SUPER_ADMIN) resolves 200 with change: null", async () => {
    const { controller, proration, mutations } = make();
    const dto: QuoteDto = { planKey: "BUSINESS", cycle: "MONTHLY" } as QuoteDto;
    const user: AuthUser = { tenantId: null };

    const result = await controller.quote(user as any, dto);

    // `change` must be an explicit null, not an absent key — otherwise `undefined` (today's
    // wrong value) would be indistinguishable from the contract the Amendment-2 row asks for.
    expect(Object.prototype.hasOwnProperty.call(result, "change")).toBe(true);
    expect(result.change).toBeNull();
    expect(mutations.planChangePreview).not.toHaveBeenCalled();
    expect(proration.quote).toHaveBeenCalledWith(dto);
  });
});

describe("AUTOPAY-1 PR-1: the server names the route on the quote", () => {
  const SUBSCRIBE = {
    action: "SUBSCRIBE",
    proratedNow: null,
    effectiveAt: null,
    keepsRenewalAt: null,
    fromPlanKey: "STARTER",
    seatAckRequired: false,
  };
  /** C2: every action but CHECKOUT carries the two CHECKOUT fields as null. */
  const plain = (change: object) => ({ ...change, monthly: null, firstChargeAt: null });
  const dto = { planKey: "CORE", cycle: "MONTHLY" } as QuoteDto;
  const user: AuthUser = { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" };
  afterEach(() => jest.useRealTimers());

  it("1.1 card-first ON: a TRIAL's quote returns change.action CHECKOUT and firstChargeAt = the checkout anchor", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-10T15:00:00.000Z") });
    const { controller, mutations } = make({ change: SUBSCRIBE, cardFirst: true });
    const result: any = await controller.quote(user as any, dto);
    expect(result.change).toMatchObject({ action: "CHECKOUT" });
    // the anchor the checkout session would use: the next 1st at 12:00 UTC
    expect(result.change.firstChargeAt).toEqual(new Date("2027-01-01T12:00:00.000Z"));
    expect(mutations.planGateOutcome).toHaveBeenCalledWith("t1", "subscribe");
  });

  it("1.1 (C3) the CHECKOUT monthly is the figure the pick session bills, never the catalog subtotalMonthly", async () => {
    // pinned 99 vs published 79 is pinned end to end in billing.checkout-plan-pick.spec.ts (checkoutPickLines)
    const { controller, billing } = make({ change: SUBSCRIBE, cardFirst: true, pickMonthly: 99 });
    const result: any = await controller.quote(user as any, dto);
    expect(result.subtotalMonthly).toBe(173);
    expect(result.change.monthly).toBe(99);
    expect(billing.checkoutPickLines).toHaveBeenCalledWith("t1", "CORE");
  });

  it("1.1 inside the 91 minutes before a 1st the quote still names CHECKOUT, with the anchor it reopens on", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-01T11:00:00.000Z") });
    const { controller } = make({ change: SUBSCRIBE, cardFirst: true });
    const result: any = await controller.quote(user as any, dto);
    expect(result.change).toMatchObject({ action: "CHECKOUT" });
    expect(result.change.firstChargeAt).toEqual(new Date("2027-01-01T12:00:00.000Z"));
  });

  it.each([
    ["OFF", false],
    ["unknown (no switch service)", undefined],
  ])("1.2 card-first %s: the quote stays SUBSCRIBE", async (_label, cardFirst) => {
    const { controller, mutations, billing } = make({ change: SUBSCRIBE, cardFirst });
    const result: any = await controller.quote(user as any, dto);
    expect(result.change).toEqual(plain(SUBSCRIBE));
    expect(mutations.planGateOutcome).not.toHaveBeenCalled();
    expect(billing.checkoutPickLines).not.toHaveBeenCalled();
  });

  it("1.2 card-first ON but the gate does not send this business to Checkout: the quote stays SUBSCRIBE", async () => {
    const { controller } = make({
      change: SUBSCRIBE,
      cardFirst: true,
      gate: { kind: "REFUSE", code: "CHECKOUT_PAYMENT_PROCESSING" },
    });
    const result: any = await controller.quote(user as any, dto);
    expect(result.change).toEqual(plain(SUBSCRIBE));
  });

  it("1.2 an UPGRADE is never renamed (a card payer keeps the instant switch)", async () => {
    const upgrade = { ...SUBSCRIBE, action: "UPGRADE", proratedNow: 12.3 };
    const { controller, mutations } = make({ change: upgrade, cardFirst: true });
    const result: any = await controller.quote(user as any, dto);
    expect(result.change).toEqual(plain(upgrade));
    expect(mutations.planGateOutcome).not.toHaveBeenCalled();
  });
});

describe("AUTOPAY-1 PR-1: checkout compares the terms the page showed", () => {
  const user: AuthUser = { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" };
  const selfPay = {
    eligible: true,
    reason: "trial_expired",
    monthly: 99,
    firstFullChargeAt: new Date("2027-01-01T12:00:00.000Z"),
  };
  const ANCHOR = "2027-01-01T12:00:00.000Z";
  /** The lines the default mocks say each session bills (the plan line only), so each 409 below is for its own reason. */
  const STARTER_LINE = { name: "Starter", quantity: 1, monthly: 99 };
  const CORE_199 = { name: "Core", quantity: 1, monthly: 199 };
  afterEach(() => jest.useRealTimers());

  it("1.3 checkout with shown terms that no longer hold returns 409 PAYMENT_TERMS_CHANGED and opens no session", async () => {
    const { controller, billing } = make({ selfPay } as any);
    const shown = { monthly: 79, firstFullChargeAt: ANCHOR, checkoutLines: [STARTER_LINE] };
    const err: any = await controller
      .createCheckout(user as any, { shown } as any)
      .catch((e: unknown) => e);
    expect(err?.getStatus?.()).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: "PAYMENT_TERMS_CHANGED" });
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("1.3 a moved first charge date is a change too", async () => {
    const { controller, billing } = make({ selfPay } as any);
    const shown = {
      monthly: 99,
      firstFullChargeAt: "2026-12-01T12:00:00.000Z",
      checkoutLines: [STARTER_LINE],
    };
    await expect(controller.createCheckout(user as any, { shown } as any)).rejects.toMatchObject({
      response: { code: "PAYMENT_TERMS_CHANGED" },
    });
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("1.3 terms that still hold open the session (the same instant in another ISO form is equal)", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-10T15:00:00.000Z") });
    const { controller, billing } = make({ selfPay } as any);
    const shown = {
      monthly: 99.0,
      firstFullChargeAt: "2027-01-01T12:00:00Z",
      checkoutLines: [STARTER_LINE],
    };
    await controller.createCheckout(user as any, { shown } as any);
    expect(billing.createCheckoutSession).toHaveBeenCalledWith("t1", {
      surface: "TENANT_SELF",
      verify: expect.any(Function),
    });
    // W1 (item 9): the recheck the session runs under its hold passes on the same pinned figure
    const [, opts] = billing.createCheckoutSession.mock.calls[0];
    await expect(opts.verify()).resolves.toBeUndefined();
    // fast compare + the recheck under the hold: the same one read, twice
    expect(billing.checkoutPayNowLines).toHaveBeenCalledTimes(2);
    expect(billing.checkoutPayNowLines).toHaveBeenLastCalledWith("t1");
  });

  it("W1 (item 9) the recheck under the hold is a 409 when the pinned figure moved after the fast compare", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-10T15:00:00.000Z") });
    const { controller, billing } = make({ selfPay } as any);
    // the fast compare reads 99; once the hold is taken the pinned figure reads 109
    billing.checkoutPayNowLines
      .mockResolvedValueOnce({
        monthly: 99,
        lines: [STARTER_LINE],
        total: 99,
        firstChargeAt: new Date(ANCHOR),
      })
      .mockResolvedValue({
        monthly: 109,
        lines: [{ ...STARTER_LINE, monthly: 109 }],
        total: 109,
        firstChargeAt: new Date(ANCHOR),
      });
    await controller.createCheckout(
      user as any,
      {
        shown: { monthly: 99, firstFullChargeAt: ANCHOR, checkoutLines: [STARTER_LINE] },
      } as any,
    );
    const [, opts] = billing.createCheckoutSession.mock.calls[0];
    await expect(opts.verify()).rejects.toMatchObject({
      response: { code: "PAYMENT_TERMS_CHANGED" },
    });
  });

  /** The session as it runs: the recheck under the hold first, then (only if it holds) a session is listed and created. */
  const sessionRunsVerify = (billing: any) => {
    const created = jest.fn();
    billing.createCheckoutSession.mockImplementation(async (_t: string, o: any) => {
      await o.verify?.();
      created();
      return { url: "https://checkout.test/s" };
    });
    return created;
  };

  it("F6 bodyless Pay now: an add-on line added between the gate and the hold is a 409, with no session listed or created", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-10T15:00:00.000Z") });
    const { controller, billing } = make({ selfPay } as any);
    const ADDON = { name: "Forecasting", quantity: 1, monthly: 25 };
    // the gate's fast compare reads the plan line only; once the hold is taken an add-on line has been added
    billing.checkoutPayNowLines
      .mockResolvedValueOnce({ monthly: 99, lines: [STARTER_LINE], total: 99 })
      .mockResolvedValue({ monthly: 99, lines: [STARTER_LINE, ADDON], total: 124 });
    const created = sessionRunsVerify(billing);
    const err: any = await controller
      .createCheckout(
        user as any,
        {
          shown: { monthly: 99, firstFullChargeAt: ANCHOR, checkoutLines: [STARTER_LINE] },
        } as any,
      )
      .catch((e: unknown) => e);
    expect(err?.getResponse?.()).toMatchObject({ code: "PAYMENT_TERMS_CHANGED" });
    expect(created).not.toHaveBeenCalled();
  });

  it("F7 bodyless Pay now: the anchor moves between the gate and the hold (clock across the 1st) is a 409", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-20T15:00:00.000Z") });
    const { controller, billing } = make({ selfPay } as any);
    const created = jest.fn();
    billing.createCheckoutSession.mockImplementation(async (_t: string, o: any) => {
      jest.setSystemTime(new Date("2027-01-05T15:00:00.000Z")); // the hold is taken after the 1st
      await o.verify?.();
      created();
      return { url: "https://checkout.test/s" };
    });
    const err: any = await controller
      .createCheckout(
        user as any,
        {
          shown: { monthly: 99, firstFullChargeAt: ANCHOR, checkoutLines: [STARTER_LINE] },
        } as any,
      )
      .catch((e: unknown) => e);
    expect(err?.getResponse?.()).toMatchObject({ code: "PAYMENT_TERMS_CHANGED" });
    expect(created).not.toHaveBeenCalled();
  });

  it("W1 (item 9) a bodyless request with no shown terms passes no recheck", async () => {
    const { controller, billing } = make({ selfPay } as any);
    await controller.createCheckout(user as any, undefined);
    expect(billing.createCheckoutSession).toHaveBeenCalledWith("t1", { surface: "TENANT_SELF" });
    expect(billing.checkoutPayNowLines).not.toHaveBeenCalled();
  });

  /** A pick hands the gate to the session (it runs under the hold, before any session is listed or opened): run it. */
  const pickGate = async (o: { pickMonthly?: number }, shown: unknown) => {
    const h = make({ selfPay, cardFirst: true, ...o } as any);
    await h.controller.createCheckout(user as any, { planKey: "CORE", shown } as any);
    const [, opts] = h.billing.createCheckoutSession.mock.calls[0];
    return { ...h, run: opts.pick.gate as () => Promise<void> };
  };

  it("1.3 (C5) a pick compares too: the quote's monthly that no longer holds is a 409 from the gate", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-10T15:00:00.000Z") });
    const { run, billing } = await pickGate(
      { pickMonthly: 199 },
      { monthly: 179, firstFullChargeAt: ANCHOR, checkoutLines: [CORE_199] },
    );
    await expect(run()).rejects.toMatchObject({ response: { code: "PAYMENT_TERMS_CHANGED" } });
    // the fresh figure is the pick's own read, never selfPay.monthly (the plan the business is on)
    expect(billing.checkoutPickLines).toHaveBeenCalledWith("t1", "CORE");
  });

  it("1.3 (C5) a pick whose date moved is a 409; a pick whose terms hold passes", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-10T15:00:00.000Z") });
    const moved = await pickGate(
      { pickMonthly: 199 },
      { monthly: 199, firstFullChargeAt: "2026-12-01T12:00:00Z", checkoutLines: [CORE_199] },
    );
    await expect(moved.run()).rejects.toMatchObject({
      response: { code: "PAYMENT_TERMS_CHANGED" },
    });
    const holds = await pickGate(
      { pickMonthly: 199 },
      { monthly: 199, firstFullChargeAt: ANCHOR, checkoutLines: [CORE_199] },
    );
    await expect(holds.run()).resolves.toBeUndefined();
  });

  it("no shown terms = no precondition (one release, like payment-due/pay): no compare read", async () => {
    const { run, billing } = await pickGate({ pickMonthly: 199 }, undefined);
    await expect(run()).resolves.toBeUndefined();
    expect(billing.checkoutPickLines).not.toHaveBeenCalled();
    expect(billing.checkoutPayNowLines).not.toHaveBeenCalled();
  });
});

describe("SettingsBillingController.createCheckout (WP3c, R2.9)", () => {
  const ORIGINAL_FRONTEND_URL = process.env.FRONTEND_URL;
  afterEach(() => {
    process.env.FRONTEND_URL = ORIGINAL_FRONTEND_URL;
  });

  it("starts a checkout session for the tenant's own pinned plan with no body and no return URLs (billing.service owns them)", async () => {
    process.env.FRONTEND_URL = "https://app.example.com";
    const { controller, billing } = make();
    const user: AuthUser = { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" };

    const result = await controller.createCheckout(user as any);

    expect(billing.createCheckoutSession).toHaveBeenCalledWith("t1", {
      surface: "TENANT_SELF",
    });
    expect(result).toEqual({ checkoutUrl: "https://checkout.stripe.com/x", sessionId: "cs_1" });
  });

  // R2.9, amended by SA-1547 PR-5: the endpoint takes ONE optional input, a plan KEY (the whitelist is pinned in
  // settings-billing.self-pay.spec.ts); a caller still cannot direct checkout at a price, an interval or an add-on.
  it("R2.9 the route's only client input is the optional plan-key body", () => {
    expect(SettingsBillingController.prototype.createCheckout.length).toBe(2);
  });

  // SA-1547: the REG-6 kill switch (INVITE_ONLY_PLAN_SELF_SERVE_CHECKOUT) now lives in the eligibility helper; its own
  // spec pins "LITE with the lever off is not eligible". Here: a refused verdict is a refusal, even called directly.
  it("REG-6 refuses checkout when the server's verdict is not eligible, even called directly", async () => {
    const { controller, billing } = make({
      planKey: "LITE",
      selfPay: { eligible: false, reason: "not_self_pay_state" },
    });
    const user: AuthUser = { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" };

    await expect(controller.createCheckout(user as any)).rejects.toThrow(/not available/i);
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });
});

// #2189 / SA-389a: the controller passes subscribe()'s 409 body through unchanged, so the web can
// offer "plan changed — retry" off the code (Nest serializes getResponse() as the JSON body).
describe("SettingsBillingController.subscribe — PLAN_CHANGED_DURING_SUBSCRIBE reaches the response", () => {
  it("rethrows the 409 with its code, retryable flag and message intact", async () => {
    const { ConflictException } = jest.requireActual("@nestjs/common");
    const { controller, mutations } = make();
    const body = {
      code: "PLAN_CHANGED_DURING_SUBSCRIBE",
      retryable: true,
      message: "Your plan changed while this was being processed — please try again.",
    };
    mutations.subscribe = jest.fn().mockRejectedValue(new ConflictException(body));
    const err = await controller
      .subscribe({ tenantId: "t1", sub: "u1" } as any, { planKey: "TEAM", cycle: "MONTHLY" } as any)
      .catch((e: any) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual(body);
  });
});

describe("SettingsBillingController.prorationPreview — says how the add-on is billed", () => {
  it("a Stripe-billed tenant: billing STRIPE / billed true next to the estimate", async () => {
    const { controller, mutations } = make({ billing: "STRIPE" });
    const res: any = await controller.prorationPreview({ tenantId: "t1" } as any, "FORECASTING");
    expect(res).toMatchObject({ proratedToday: 6.4, billing: "STRIPE", billed: true });
    expect(mutations.addonBillingMode).toHaveBeenCalledWith("t1");
  });

  it("a manually-invoiced tenant: billing MANUAL, still billed (it appears on the next invoice)", async () => {
    const { controller } = make({ billing: "MANUAL" });
    const res: any = await controller.prorationPreview({ tenantId: "t1" } as any, "FORECASTING");
    expect(res).toMatchObject({ billing: "MANUAL", billed: true });
  });

  it("a free pilot: billing UNBILLED / billed false, so the sheet says it is included at no charge", async () => {
    const { controller } = make({ billing: "UNBILLED" });
    const res: any = await controller.prorationPreview({ tenantId: "t1" } as any, "FORECASTING");
    expect(res).toMatchObject({ billing: "UNBILLED", billed: false });
  });

  it("a free pilot (billed false) carries NO proratedToday: there is nothing to charge", async () => {
    const { controller } = make({ billing: "UNBILLED" });
    const res: any = await controller.prorationPreview({ tenantId: "t1" } as any, "FORECASTING");
    expect(res.proratedToday).toBeNull();
    expect(res.refusal).toBeNull();
  });

  it("billed tenants keep the estimate and carry no refusal (additive field, unchanged otherwise)", async () => {
    for (const billing of ["STRIPE", "MANUAL"]) {
      const { controller } = make({ billing });
      const res: any = await controller.prorationPreview({ tenantId: "t1" } as any, "FORECASTING");
      expect(res).toMatchObject({ proratedToday: 6.4, billing, billed: true, refusal: null });
    }
  });

  describe("SA-690 — `trial` says the tenant is still on its trial (the add-on is billed at the card checkout)", () => {
    it("a TRIAL tenant: trial true, on every shape of the answer", async () => {
      for (const billing of ["UNBILLED", "STRIPE", "MANUAL"]) {
        const { controller, mutations } = make({ billing, trial: true });
        const res: any = await controller.prorationPreview(
          { tenantId: "t1" } as any,
          "FORECASTING",
        );
        expect(res.trial).toBe(true);
        expect(mutations.isTrialTenant).toHaveBeenCalledWith("t1");
      }
    });

    it("a tenant that is not on its trial: trial false", async () => {
      const { controller } = make({ billing: "STRIPE", trial: false });
      const res: any = await controller.prorationPreview({ tenantId: "t1" } as any, "FORECASTING");
      expect(res.trial).toBe(false);
    });

    it("a refused enable still carries trial (the confirm sheet reads it either way)", async () => {
      const { controller } = make({
        trial: true,
        refusal: {
          code: "ADDON_INCLUDED_IN_PLAN",
          message: "Forecasting is already included in your plan.",
        },
      });
      const res: any = await controller.prorationPreview({ tenantId: "t1" } as any, "FORECASTING");
      expect(res).toMatchObject({ billing: "REFUSED", trial: true });
    });
  });

  it.each([
    [
      "annual (the enable 409)",
      "ADDON_ANNUAL_NOT_SUPPORTED",
      "Add-ons can't be added to an annual plan online yet. Please contact support.",
    ],
    [
      "plan-included (the F3 refusal)",
      "ADDON_INCLUDED_IN_PLAN",
      "Forecasting is already included in your plan.",
    ],
  ])(
    "a refused enable (%s): REFUSED / billed false, the SAME code, no charge figure",
    async (_l, code, message) => {
      // The mode is still STRIPE underneath: the refusal, not the mode, must win.
      const { controller, mutations } = make({ billing: "STRIPE", refusal: { code, message } });
      const res: any = await controller.prorationPreview({ tenantId: "t1" } as any, "FORECASTING");
      expect(res).toMatchObject({
        sku: "FORECASTING",
        billing: "REFUSED",
        billed: false,
        proratedToday: null,
        refusal: { code, message },
      });
      expect(mutations.addonEnableRefusal).toHaveBeenCalledWith("t1", "FORECASTING");
    },
  );
});

// AUTOPAY-1 PR-A1: an ACTIVE business with no card may pay the plan it holds once billing.activeNoCardPayNow is on (the
// verdict turns eligible, reason active_no_card). Picking a plan stays refused: the pick is not part of A1.
describe("AUTOPAY-1 PR-A1: the checkout gate for an ACTIVE business with no card", () => {
  const ACTIVE_NO_CARD = (eligible: boolean) => ({ eligible, reason: "active_no_card" });
  const caught = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as any;
    }
    throw new Error("expected a rejection");
  };

  it("A1.8 card-first on, switch on, ACTIVE no card, a planKey: refused PLAN_PICK_ASK_FOR_LINK (a coded 409)", async () => {
    const { controller, billing } = make({ selfPay: ACTIVE_NO_CARD(true), cardFirst: true });
    await controller.createCheckout(
      { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" } as any,
      { planKey: "CORE" } as any,
    );
    const gate = billing.createCheckoutSession.mock.calls[0][1].pick.gate as () => Promise<void>;
    const e = await caught(gate());
    expect(e.getStatus()).toBe(409);
    expect(e.getResponse()).toMatchObject({ code: "PLAN_PICK_ASK_FOR_LINK" });
  });

  it("A1.8 the same business with no planKey (bodyless Pay now) opens its session, marked Pay now (fix 1, A1.13)", async () => {
    const { controller, billing } = make({ selfPay: ACTIVE_NO_CARD(true), cardFirst: true });
    await controller.createCheckout({ tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" } as any);
    expect(billing.createCheckoutSession).toHaveBeenCalledWith("t1", {
      surface: "TENANT_SELF",
      payNow: "active_no_card",
    });
  });

  it("A1.13 guard: a trial-ended bodyless Pay now carries no marker (the call is today's)", async () => {
    const { controller, billing } = make({ selfPay: { eligible: true, reason: "trial_expired" } });
    await controller.createCheckout({ tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" } as any);
    expect(billing.createCheckoutSession).toHaveBeenCalledWith("t1", { surface: "TENANT_SELF" });
  });

  it("A1.5 guard: switch off, bodyless checkout for an ACTIVE business with no card stays 403 active_no_card", async () => {
    const { controller, billing } = make({ selfPay: ACTIVE_NO_CARD(false) });
    const e = await caught(
      controller.createCheckout({ tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" } as any),
    );
    expect(e.getStatus()).toBe(403);
    expect(e.getResponse()).toMatchObject({ reason: "active_no_card" });
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });
});

// AUTOPAY-1 W2 item 9 (SA ruling on R-644): the quote names CHECKOUT only where checkout would admit the pick. It asks
// checkout's own admission (`checkoutGate`), so a business the gate sends to Stripe but checkout refuses gets that refusal
// on the quote, with no figure and no date, instead of "pay $X" followed by a 403.
describe("W2.11: the quote's CHECKOUT asks checkout's own admission first", () => {
  const SUBSCRIBE = {
    action: "SUBSCRIBE",
    proratedNow: null,
    effectiveAt: null,
    keepsRenewalAt: null,
    fromPlanKey: "STARTER",
    seatAckRequired: false,
  };
  const dto = { planKey: "CORE", cycle: "MONTHLY" } as QuoteDto;
  const user: AuthUser = { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" };
  const quoteFor = (selfPay: { eligible: boolean; reason: string }) =>
    make({ change: SUBSCRIBE, cardFirst: true, selfPay });

  it.each(["not_reinstatable", "live_subscription"])(
    "a %s business gets checkout's own refusal, no figure, no pick-price read",
    async (reason) => {
      const { controller, billing } = quoteFor({ eligible: false, reason });
      await expect(controller.quote(user as any, dto)).rejects.toMatchObject({
        response: expect.objectContaining({ reason }),
      });
      expect(billing.checkoutPickLines).not.toHaveBeenCalled();
    },
  );

  it.each(["live_payments_off", "no_price", "coupon_full", "not_paying_row"])(
    "a %s business is refused on the quote the way checkout refuses it",
    async (reason) => {
      const { controller, billing } = quoteFor({ eligible: false, reason });
      await expect(controller.quote(user as any, dto)).rejects.toMatchObject({
        response: expect.objectContaining({ reason }),
      });
      expect(billing.checkoutPickLines).not.toHaveBeenCalled();
    },
  );

  it("an ACTIVE business with no card gets the coded ask-us refusal checkout gives", async () => {
    const { controller, billing } = quoteFor({ eligible: false, reason: "active_no_card" });
    await expect(controller.quote(user as any, dto)).rejects.toMatchObject({
      response: expect.objectContaining({ code: "PLAN_PICK_ASK_FOR_LINK" }),
    });
    expect(billing.checkoutPickLines).not.toHaveBeenCalled();
  });

  it.each([
    { eligible: false, reason: "trial_active" },
    { eligible: true, reason: "trial_expired" },
  ])(
    "a business checkout admits ($reason) still gets CHECKOUT with its figure",
    async (selfPay) => {
      const { controller, billing } = quoteFor(selfPay);
      const result = await controller.quote(user as any, dto);
      expect(result.change).toMatchObject({ action: "CHECKOUT", monthly: 99 });
      expect(billing.checkoutPickLines).toHaveBeenCalledWith("t1", "CORE");
    },
  );
});

// AUTOPAY-1 W2.12 (lead 7307505375): the quote reads the card-first switch once. Unreadable and the pick would go to
// Checkout: PR-G's 503 through its one thrower, and nothing else is read. Unreadable and anything else: the quote is
// exactly the flag-off one.
describe("W2.12: the quote with an unreadable card-first switch", () => {
  const SUBSCRIBE = {
    action: "SUBSCRIBE",
    proratedNow: null,
    effectiveAt: null,
    keepsRenewalAt: null,
    fromPlanKey: "STARTER",
    seatAckRequired: false,
  };
  const dto = { planKey: "CORE", cycle: "MONTHLY" } as QuoteDto;
  const user: AuthUser = { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" };

  it("unknown + CHECKOUT: the 503 CARD_FIRST_UNAVAILABLE, no pick read and no checkout admission read", async () => {
    const { controller, billing, subscription } = make({
      change: SUBSCRIBE,
      cardFirst: true,
      cardFirstState: "unknown",
      gate: { kind: "CHECKOUT" },
    });
    await expect(controller.quote(user as any, dto)).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ code: "CARD_FIRST_UNAVAILABLE" }),
    });
    expect(billing.checkoutPickLines).not.toHaveBeenCalled();
    expect(subscription.getSubscription).not.toHaveBeenCalled();
  });

  it("unknown + PROCEED: the same quote as with the flag off", async () => {
    const unknown = make({
      change: SUBSCRIBE,
      cardFirst: true,
      cardFirstState: "unknown",
      gate: { kind: "PROCEED" },
    });
    const off = make({ change: SUBSCRIBE, cardFirst: false });
    expect(await unknown.controller.quote(user as any, dto)).toEqual(
      await off.controller.quote(user as any, dto),
    );
  });

  it("the 503's words are the one thrower's (SA-C), never a second copy", () => {
    const err = cardFirstUnavailable();
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toEqual({
      code: "CARD_FIRST_UNAVAILABLE",
      message: "Couldn't change your plan right now. Nothing was changed. Try again in a moment.",
    });
  });
});

// AUTOPAY-1 W2 fix round: the quote's CHECKOUT answer is checkout's own admission. Whoever createCheckout's guards refuse
// gets that same refusal from the quote, before any figure is read. createCheckout's refusal is taken from its real guards:
// Nest runs the class guards then the route's, and a guard that returns false becomes ForbiddenException(FORBIDDEN_MESSAGE).
describe("W2 fix round: quote admission aligned with checkout", () => {
  const SUBSCRIBE = {
    action: "SUBSCRIBE",
    proratedNow: null,
    effectiveAt: null,
    keepsRenewalAt: null,
    fromPlanKey: "STARTER",
    seatAckRequired: false,
  };
  const dto = { planKey: "CORE", cycle: "MONTHLY" } as QuoteDto;
  const reflector = new Reflector();
  const contextFor = (user: object) =>
    ({
      getHandler: () => SettingsBillingController.prototype.createCheckout,
      getClass: () => SettingsBillingController,
      switchToHttp: () => ({
        getRequest: () => ({ user, method: "POST", url: "/api/v1/billing/subscription/checkout" }),
      }),
    }) as any;
  const checkoutRefusal = async (user: object): Promise<any> => {
    if (!(await new RolesGuard(reflector).canActivate(contextFor(user))))
      return new ForbiddenException(FORBIDDEN_MESSAGE);
    try {
      await new NoImpersonationGuard(reflector, { log: jest.fn() } as any).canActivate(
        contextFor(user),
      );
    } catch (e) {
      return e;
    }
    return null;
  };
  const refusalOf = (p: Promise<unknown>): Promise<any> =>
    p.then(
      () => null,
      (e) => e,
    );

  it.each([
    ["an OPERATOR", { tenantId: "t1", sub: "u1", role: "OPERATOR" }],
    [
      "an admin in a support session",
      { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN", impersonatedBy: "sa-1" },
    ],
  ])("%s gets the same refusal from the quote as from createCheckout", async (_who, user) => {
    const want = await checkoutRefusal(user);
    expect(want).toBeInstanceOf(ForbiddenException);
    const { controller, billing } = make({
      change: SUBSCRIBE,
      cardFirst: true,
      selfPay: { eligible: true, reason: "trial_expired" },
    });
    const got = await refusalOf(controller.quote(user as any, dto));
    expect({ status: got?.getStatus?.(), body: got?.getResponse?.() }).toEqual({
      status: want.getStatus(),
      body: want.getResponse(),
    });
    expect(billing.checkoutPickLines).not.toHaveBeenCalled();
  });

  it("the admission is read from the route's own decorators, never a copy", () => {
    class Probe {
      @Roles(UserRole.OPERATOR)
      wide() {}
      @Roles(UserRole.TENANT_ADMIN)
      @NoImpersonation("billing")
      narrow() {}
    }
    const operator = { role: "OPERATOR" };
    expect(() => assertRouteAdmission(operator, Probe.prototype.wide)).not.toThrow();
    expect(() => assertRouteAdmission(operator, Probe.prototype.narrow)).toThrow(FORBIDDEN_MESSAGE);
    expect(() =>
      assertRouteAdmission(
        { role: "TENANT_ADMIN", impersonatedBy: "sa-1" },
        Probe.prototype.narrow,
      ),
    ).toThrow(ForbiddenException);
    // a route with no @Roles admits nobody, as RolesGuard
    expect(() => assertRouteAdmission({ role: "TENANT_ADMIN" }, {})).toThrow(FORBIDDEN_MESSAGE);
  });

  it("a workspace admin outside a support session is admitted by both", async () => {
    const admin = { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" };
    expect(await checkoutRefusal(admin)).toBeNull();
    const { controller } = make({
      change: SUBSCRIBE,
      cardFirst: true,
      selfPay: { eligible: true, reason: "trial_expired" },
    });
    const result: any = await controller.quote(admin as any, dto);
    expect(result.change).toMatchObject({ action: "CHECKOUT" });
  });
});

// AUTOPAY-1 W2 fix round (lead, after R-666): the checkout's verify compares the LINES the confirm showed with the lines the
// session would bill (plan and add-ons), for both confirms: the plan pick (W2) and the bodyless Pay now (W1). And the anchor
// half of verify is pinned on its own: everything else holds, only the first charge day moved.
describe("W2 fix round: verify compares the confirm's lines and pins the anchor", () => {
  const user: AuthUser = { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" };
  const ANCHOR = "2027-01-01T12:00:00.000Z";
  const MOVED = "2026-12-01T12:00:00.000Z";
  const selfPay = {
    eligible: true,
    reason: "trial_expired",
    monthly: 99,
    firstFullChargeAt: new Date(ANCHOR),
  };
  const PLAN = { name: "Core", quantity: 1, monthly: 99 };
  const ADDON = { name: "Forecasting", quantity: 2, monthly: 50 };
  const STARTER = { name: "Starter", quantity: 1, monthly: 99 };
  beforeEach(() => jest.useFakeTimers({ now: new Date("2026-12-10T15:00:00.000Z") }));
  afterEach(() => jest.useRealTimers());

  /** A pick hands the gate to the session (it runs under the hold): run it. */
  const pickRun = async (o: object, shown: unknown) => {
    const h = make({ selfPay, cardFirst: true, ...o } as any);
    await h.controller.createCheckout(user as any, { planKey: "CORE", shown } as any);
    const [, opts] = h.billing.createCheckoutSession.mock.calls[0];
    return { ...h, run: opts.pick.gate as () => Promise<void> };
  };
  const conflict = { response: expect.objectContaining({ code: "PAYMENT_TERMS_CHANGED" }) };

  it("plan pick: a confirm that left out an add-on line the session bills is a 409", async () => {
    const { run } = await pickRun(
      { pickLines: [PLAN, ADDON] },
      { monthly: 99, firstFullChargeAt: ANCHOR, checkoutLines: [PLAN] },
    );
    await expect(run()).rejects.toMatchObject(conflict);
  });

  it("plan pick: a confirm whose add-on amount moved is a 409", async () => {
    const { run } = await pickRun(
      { pickLines: [PLAN, ADDON] },
      { monthly: 99, firstFullChargeAt: ANCHOR, checkoutLines: [PLAN, { ...ADDON, monthly: 40 }] },
    );
    await expect(run()).rejects.toMatchObject(conflict);
  });

  it("Pay now: a confirm that left out an add-on line the session bills is a 409, no session", async () => {
    const { controller, billing } = make({ selfPay, payNowLines: [STARTER, ADDON] } as any);
    await expect(
      controller.createCheckout(
        user as any,
        {
          shown: { monthly: 99, firstFullChargeAt: ANCHOR, checkoutLines: [STARTER] },
        } as any,
      ),
    ).rejects.toMatchObject(conflict);
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("anchor pin, plan pick: every line and the monthly hold, only the first charge day moved: 409", async () => {
    const { run } = await pickRun(
      { pickLines: [PLAN, ADDON] },
      { monthly: 99, firstFullChargeAt: MOVED, checkoutLines: [PLAN, ADDON] },
    );
    await expect(run()).rejects.toMatchObject(conflict);
  });

  it("anchor pin, Pay now: every line and the monthly hold, only the first charge day moved: 409", async () => {
    const { controller, billing } = make({ selfPay, payNowLines: [STARTER, ADDON] } as any);
    await expect(
      controller.createCheckout(
        user as any,
        {
          shown: { monthly: 99, firstFullChargeAt: MOVED, checkoutLines: [STARTER, ADDON] },
        } as any,
      ),
    ).rejects.toMatchObject(conflict);
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("everything the confirm showed holds: both shapes open their session", async () => {
    const pick = await pickRun(
      { pickLines: [PLAN, ADDON] },
      { monthly: 99, firstFullChargeAt: ANCHOR, checkoutLines: [PLAN, ADDON] },
    );
    await expect(pick.run()).resolves.toBeUndefined();
    const payNow = make({ selfPay, payNowLines: [STARTER, ADDON] } as any);
    await payNow.controller.createCheckout(
      user as any,
      {
        shown: { monthly: 99, firstFullChargeAt: ANCHOR, checkoutLines: [STARTER, ADDON] },
      } as any,
    );
    // W1 (item 9): a bodyless Pay now with shown terms also re-checks them under the hold
    expect(payNow.billing.createCheckoutSession).toHaveBeenCalledWith("t1", {
      surface: "TENANT_SELF",
      verify: expect.any(Function),
    });
  });
});
