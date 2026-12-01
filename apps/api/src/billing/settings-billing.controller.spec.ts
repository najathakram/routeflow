import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { pinWallClock } from "../testing/pin-clock";
import { CardFirstFlagService } from "./card-first-flag.service";
import { CheckoutPlanPickDto, SettingsBillingController } from "./settings-billing.controller";
import { QuoteDto } from "./dto/quote.dto";

interface AuthUser {
  tenantId: string | null;
  sub?: string;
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
  } as any;
  const controller = new SettingsBillingController(
    subscription,
    proration,
    mutations,
    billing,
    {} as any,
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

    expect(result.change).toEqual(change);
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

describe("SettingsBillingController.createCheckout (WP3c, R2.9)", () => {
  const ORIGINAL_FRONTEND_URL = process.env.FRONTEND_URL;
  afterEach(() => {
    process.env.FRONTEND_URL = ORIGINAL_FRONTEND_URL;
  });

  it("starts a checkout session for the tenant's own pinned plan with no body and no return URLs (billing.service owns them)", async () => {
    process.env.FRONTEND_URL = "https://app.example.com";
    const { controller, billing } = make();
    const user: AuthUser = { tenantId: "t1", sub: "u1" };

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
    const user: AuthUser = { tenantId: "t1", sub: "u1" };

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

// ─── AUTOPAY-1 PR-1: the server names the route (CHECKOUT + firstChargeAt; the checkout's shown terms) ──────────
describe("AUTOPAY-1 PR-1: the quote names CHECKOUT and the checkout checks the shown terms", () => {
  // mid-month: the next checkout anchor is the 1st at 12:00 UTC, outside the 91-minute refusal (L-353)
  beforeEach(() => pinWallClock("2026-11-15T09:00:00Z"));
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const ANCHOR = new Date("2026-12-01T12:00:00.000Z");
  const SUBSCRIBE = {
    action: "SUBSCRIBE",
    proratedNow: null,
    effectiveAt: null,
    keepsRenewalAt: null,
    fromPlanKey: "STARTER",
    seatAckRequired: false,
  };
  const TRIAL_FACTS = {
    tenant: { status: "TRIAL", readOnlyReason: null },
    sub: { stripeSubId: null, externalPayment: false },
    linkPending: false,
  };

  /** The controller over mocks; `createCheckoutSession` runs the pick's gate first, as the real slot does. */
  function route(o: { cardFirst?: unknown; facts?: unknown; planMonthly?: number } = {}) {
    const opened: string[] = [];
    const proration = {
      quote: jest.fn().mockResolvedValue({
        subtotalMonthly: o.planMonthly ?? 99,
        lines: [{ type: "plan", key: "CORE", monthly: o.planMonthly ?? 99 }],
      }),
    } as any;
    const mutations = {
      planChangePreview: jest.fn().mockResolvedValue(SUBSCRIBE),
      planGateFacts: jest.fn().mockResolvedValue("facts" in o ? o.facts : TRIAL_FACTS),
    } as any;
    const subscription = {
      getSubscription: jest.fn().mockResolvedValue({
        planKey: "STARTER",
        selfPay: { eligible: false, reason: "trial_active" },
      }),
    } as any;
    const billing = {
      createCheckoutSession: jest.fn(async (_t: string, opts: any) => {
        await opts.pick?.gate();
        opened.push("cs_1");
        return {
          uiMode: "hosted",
          sessionId: "cs_1",
          checkoutUrl: "https://checkout.stripe.test/x",
        };
      }),
    } as any;
    const controller = new SettingsBillingController(
      subscription,
      proration,
      mutations,
      billing,
      {} as any,
      ("cardFirst" in o ? o.cardFirst : { isEnabled: async () => true }) as any,
    );
    return { controller, mutations, opened };
  }
  const quoteDto = { planKey: "CORE", cycle: "MONTHLY" } as QuoteDto;
  const t1 = { tenantId: "t1", sub: "u1" } as any;

  it("1.1 card-first ON: a TRIAL's quote returns change.action CHECKOUT and firstChargeAt = the checkout anchor", async () => {
    const { controller, mutations } = route();
    const res: any = await controller.quote(t1, quoteDto);
    expect({ action: res.change.action, firstChargeAt: res.change.firstChargeAt }).toEqual({
      action: "CHECKOUT",
      firstChargeAt: ANCHOR,
    });
    expect(res.change).toEqual({ ...SUBSCRIBE, action: "CHECKOUT", firstChargeAt: ANCHOR });
    expect(mutations.planGateFacts).toHaveBeenCalledWith("t1");
  });

  // an unrecognised stored value through the REAL flag service: only the literal "on" enables card-first
  const unknownFlag = new CardFirstFlagService({
    $queryRaw: jest.fn().mockResolvedValue([{ value: "maybe" }]),
  } as any);
  it.each([
    ["no flag service", undefined],
    ["the flag OFF", { isEnabled: async () => false }],
    ["an unknown stored value", unknownFlag],
    ["a non-boolean answer", { isEnabled: async () => "on" }],
  ])("1.2 card-first OFF or unknown (%s): the quote stays SUBSCRIBE", async (_n, cardFirst) => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { controller, mutations } = route({ cardFirst });
    const res: any = await controller.quote(t1, quoteDto);
    expect(res.change).toEqual(SUBSCRIBE);
    expect(mutations.planGateFacts).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a card payer",
      {
        ...TRIAL_FACTS,
        tenant: { status: "ACTIVE" },
        sub: { stripeSubId: "sub_1", externalPayment: false },
      },
    ],
    [
      "a manual-pay business",
      { ...TRIAL_FACTS, sub: { stripeSubId: null, externalPayment: true } },
    ],
    ["a payment in flight", { ...TRIAL_FACTS, linkPending: true }],
    ["a gone tenant", null],
  ])(
    "1.2 card-first ON, the gate does not say CHECKOUT (%s): the quote stays SUBSCRIBE",
    async (_n, facts) => {
      const { controller } = route({ facts });
      const res: any = await controller.quote(t1, quoteDto);
      expect(res.change).toEqual(SUBSCRIBE);
    },
  );

  it("1.3 checkout with shown terms that no longer hold returns 409 PAYMENT_TERMS_CHANGED and opens no session", async () => {
    const { controller, opened } = route({ planMonthly: 149 }); // the fee moved from 99 to 149
    const shown = { monthly: 99, firstChargeAt: ANCHOR.toISOString() };
    const out = await controller.createCheckout(t1, { planKey: "CORE", shown }).catch((e) => e);
    expect(out).toBeInstanceOf(ConflictException);
    expect((out as ConflictException).getResponse()).toMatchObject({
      code: API_ERROR_CODES.PAYMENT_TERMS_CHANGED,
    });
    expect(opened).toEqual([]);
  });

  it("1.3 a moved first charge date is a 409 too; terms that hold open the session", async () => {
    const moved = { monthly: 99, firstChargeAt: "2027-01-01T12:00:00.000Z" };
    const a = route();
    const out = await a.controller
      .createCheckout(t1, { planKey: "CORE", shown: moved })
      .catch((e) => e);
    expect((out as ConflictException).getResponse?.()).toMatchObject({
      code: API_ERROR_CODES.PAYMENT_TERMS_CHANGED,
    });
    expect(a.opened).toEqual([]);
    const b = route();
    const held = { monthly: 99, firstChargeAt: ANCHOR.toISOString() };
    await expect(
      b.controller.createCheckout(t1, { planKey: "CORE", shown: held }),
    ).resolves.toMatchObject({
      sessionId: "cs_1",
    });
    expect(b.opened).toEqual(["cs_1"]);
  });

  it("1.3 the body pipe accepts shown terms beside a planKey and refuses a half-filled one", async () => {
    const pipe = buildGlobalValidationPipe();
    const run = (body: unknown) =>
      pipe.transform(body, { type: "body", metatype: CheckoutPlanPickDto });
    const shown = { monthly: 99, firstChargeAt: ANCHOR.toISOString() };
    await expect(run({ planKey: "CORE", shown })).resolves.toMatchObject({
      planKey: "CORE",
      shown,
    });
    await expect(run({ planKey: "CORE", shown: { monthly: 99 } })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      route().controller.createCheckout(t1, { shown } as CheckoutPlanPickDto),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
