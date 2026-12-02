import { ConflictException, ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { NO_IMPERSONATION_KEY } from "../auth/guards/no-impersonation.guard";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { PLAN_PICK_ASK_FOR_LINK_MESSAGE } from "./self-serve-plan-gate";
import { CheckoutPlanPickDto, SettingsBillingController } from "./settings-billing.controller";
import { SELF_PAY_REASONS } from "./self-checkout-eligibility";

/**
 * SA-1547 PR-3 (ruling 2026-11-26, section 2): the checkout route is driven by the eligibility the server already
 * computed (`selfPay`), not by the plan key alone. R1 (TRIAL with days left gets no session), R2 (a trial-expired
 * business gets one), R4 (the wire carries `selfPay`), R5 (an operator or a support session never sees Pay now).
 */
const SELF_PAY_OK = {
  eligible: true,
  reason: "trial_expired",
  planKey: "STARTER",
  planName: "Starter",
  monthly: 99,
  addons: [],
  firstFullChargeAt: new Date("2026-12-01T12:00:00.000Z"),
};
const PAY_NOW_LINES = [{ name: "Starter", quantity: 1, monthly: 99 }];
const SELF_PAY_TRIAL = { ...SELF_PAY_OK, eligible: false, reason: "trial_active" };

function make(selfPay: unknown, planKey = "STARTER", cardFirst?: boolean) {
  const subscription = {
    getSubscription: jest.fn().mockResolvedValue({ planKey, selfPay }),
  } as any;
  const billing = {
    createCheckoutSession: jest
      .fn()
      .mockResolvedValue({ uiMode: "hosted", checkoutUrl: "https://checkout.stripe.test/x" }),
    checkoutPayNowLines: jest
      .fn()
      .mockResolvedValue({ monthly: 99, lines: PAY_NOW_LINES, total: 99 }),
  } as any;
  const controller = new SettingsBillingController(
    subscription,
    {} as any,
    {} as any,
    billing,
    {} as any,
    cardFirst === undefined ? undefined : ({ isEnabled: async () => cardFirst } as any),
  );
  return { controller, subscription, billing };
}

describe("SettingsBillingController.createCheckout: Pay now follows selfPay (R1, R2)", () => {
  it("R1: a TRIAL business with days left calls the route and is refused; no session is opened", async () => {
    const { controller, billing } = make(SELF_PAY_TRIAL);
    await expect(
      controller.createCheckout({ tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" } as any),
    ).rejects.toThrow();
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("R2: a trial-expired business opens a TENANT_SELF session for its own pinned plan", async () => {
    const { controller, billing } = make(SELF_PAY_OK);
    const out = await controller.createCheckout({
      tenantId: "t1",
      sub: "u1",
      role: "TENANT_ADMIN",
    } as any);
    expect(billing.createCheckoutSession).toHaveBeenCalledWith("t1", { surface: "TENANT_SELF" });
    expect(out).toEqual({ uiMode: "hosted", checkoutUrl: "https://checkout.stripe.test/x" });
  });

  it("a view with no selfPay (an unreadable state) is refused, never allowed by default", async () => {
    const { controller, billing } = make(undefined);
    await expect(
      controller.createCheckout({ tenantId: "t1", role: "TENANT_ADMIN" } as any),
    ).rejects.toThrow();
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("the refusal names the coded reason so a client can print the right sentence", async () => {
    const { controller } = make(SELF_PAY_TRIAL);
    await expect(
      controller.createCheckout({ tenantId: "t1", role: "TENANT_ADMIN" } as any),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ reason: "trial_active" }),
    });
  });

  it("a bodyless request is passed through exactly as before (no pick)", async () => {
    const { controller, billing } = make(SELF_PAY_OK);
    await controller.createCheckout(
      { tenantId: "t1", sub: "u1", role: "TENANT_ADMIN" } as any,
      {} as any,
    );
    expect(billing.createCheckoutSession).toHaveBeenCalledWith("t1", { surface: "TENANT_SELF" });
  });
});

describe("SettingsBillingController.getSubscription: selfPay on the wire (R4, R5)", () => {
  it("R4: a TENANT_ADMIN gets selfPay whole: plan name, price, add-ons, the anchor", async () => {
    const { controller } = make(SELF_PAY_OK);
    const view: any = await controller.getSubscription({
      tenantId: "t1",
      role: "TENANT_ADMIN",
    } as any);
    // AUTOPAY-1 W2: an eligible view also carries the Pay now confirm's lines, from the checkout's own builder.
    expect(view.selfPay).toEqual({
      ...SELF_PAY_OK,
      checkoutLines: PAY_NOW_LINES,
      checkoutTotal: 99,
    });
  });

  it("R5: an OPERATOR never sees eligible true", async () => {
    const { controller } = make(SELF_PAY_OK);
    const view: any = await controller.getSubscription({ tenantId: "t1", role: "OPERATOR" } as any);
    expect(view.selfPay.eligible).toBe(false);
  });

  it("R5: an impersonating super admin never sees eligible true", async () => {
    const { controller } = make(SELF_PAY_OK);
    const view: any = await controller.getSubscription({
      tenantId: "t1",
      role: "TENANT_ADMIN",
      impersonatedBy: "sa1",
    } as any);
    expect(view.selfPay.eligible).toBe(false);
  });
});

describe("the checkout route's guards (R5 guard: already true on master)", () => {
  const reflector = new Reflector();
  const handler = SettingsBillingController.prototype.createCheckout;
  it("is TENANT_ADMIN only and refused in a support session", () => {
    expect(reflector.get(ROLES_KEY, handler)).toEqual(["TENANT_ADMIN"]);
    expect(reflector.get(NO_IMPERSONATION_KEY, handler)).toBe("billing");
  });
});

const rejects = async (p: Promise<unknown>): Promise<any> => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
};

describe("SA-1547 PR-5a: the checkout route says ask-for-a-link for an ACTIVE business with no card", () => {
  const ACTIVE_NO_CARD = { ...SELF_PAY_OK, eligible: false, reason: "active_no_card" };
  const call = (selfPay: unknown, flag?: boolean) => {
    const { controller, billing } = make(selfPay, "STARTER", flag);
    return {
      billing,
      run: () => controller.createCheckout({ tenantId: "t1", role: "TENANT_ADMIN" } as any),
    };
  };

  it("flag ON: a coded 409 PLAN_PICK_ASK_FOR_LINK, not a bare 403; no session is opened", async () => {
    const { run, billing } = call(ACTIVE_NO_CARD, true);
    const e = await rejects(run());
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toEqual({
      code: API_ERROR_CODES.PLAN_PICK_ASK_FOR_LINK,
      message: PLAN_PICK_ASK_FOR_LINK_MESSAGE,
    });
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("flag OFF or absent: the 403 it is today, reason kept", async () => {
    for (const flag of [false, undefined]) {
      const e = await rejects(call(ACTIVE_NO_CARD, flag).run());
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.getResponse()).toMatchObject({ reason: "active_no_card" });
    }
  });

  it("every other ineligible reason keeps its 403 and reason, flag ON or OFF", async () => {
    // in-lane MINOR: every reason but active_no_card, so a new reason cannot silently change its 403
    for (const reason of SELF_PAY_REASONS.filter((r) => r !== "active_no_card")) {
      for (const flag of [true, false]) {
        const e = await rejects(call({ ...SELF_PAY_OK, eligible: false, reason }, flag).run());
        expect(e).toBeInstanceOf(ForbiddenException);
        expect(e.getResponse()).toMatchObject({ reason });
      }
    }
  });

  it("an eligible business opens its session as before, flag ON or OFF", async () => {
    for (const flag of [true, false]) {
      const { run, billing } = call(SELF_PAY_OK, flag);
      await run();
      expect(billing.createCheckoutSession).toHaveBeenCalledWith("t1", { surface: "TENANT_SELF" });
    }
  });
});

describe("SA-1547 PR-5 R7: the checkout body takes a planKey and nothing else", () => {
  const pipe = buildGlobalValidationPipe();
  const run = (body: unknown) =>
    pipe.transform(body, { type: "body", metatype: CheckoutPlanPickDto });

  it("accepts no body and a planKey, and the route reads the DTO class from its metadata", async () => {
    await expect(run({})).resolves.toEqual({});
    await expect(run({ planKey: "CORE" })).resolves.toMatchObject({ planKey: "CORE" });
    const types = Reflect.getMetadata(
      "design:paramtypes",
      SettingsBillingController.prototype,
      "createCheckout",
    );
    expect(types[1]).toBe(CheckoutPlanPickDto);
  });

  it.each([
    ["a price", { planKey: "CORE", price: 1 }],
    ["an interval", { planKey: "CORE", interval: "year" }],
    ["add-ons", { planKey: "CORE", addons: ["MSRP"] }],
    ["a field and no planKey", { amount: 5 }],
    ["a planKey that is not text", { planKey: 5 }],
    ["an empty planKey", { planKey: "" }],
  ])("%s is a 400", async (_n, body) => {
    const e = await rejects(run(body));
    expect(e.getStatus()).toBe(400);
  });

  // AUTOPAY-1 PR-1 (C5): the one other key is a confirm's `shown` terms, a nested DTO (compared, never priced from).
  it("accepts the shown terms, nulls included", async () => {
    const shown = {
      monthly: 99,
      firstFullChargeAt: "2027-01-01T12:00:00.000Z",
      checkoutLines: [{ name: "Starter", quantity: 1, monthly: 99 }],
    };
    await expect(run({ shown })).resolves.toMatchObject({ shown });
    const empty = { monthly: null, firstFullChargeAt: null, checkoutLines: [] };
    await expect(run({ shown: empty })).resolves.toMatchObject({ shown: empty });
  });

  it.each([
    ["shown with an extra field", { shown: { monthly: 99, firstFullChargeAt: null, price: 1 } }],
    ["a negative shown monthly", { shown: { monthly: -1, firstFullChargeAt: null } }],
    ["a shown monthly past cents", { shown: { monthly: 99.001, firstFullChargeAt: null } }],
    ["a shown date that is not ISO", { shown: { monthly: 99, firstFullChargeAt: "Jan 1" } }],
    ["a shown monthly that is text", { shown: { monthly: "99", firstFullChargeAt: null } }],
    ["shown missing a key", { shown: { monthly: 99 } }],
    ["shown that is not an object", { shown: "99" }],
  ])("%s is a 400", async (_n, body) => {
    const e = await rejects(run(body));
    expect(e.getStatus()).toBe(400);
  });
});

describe("SA-1547 PR-5: a plan pick is forwarded with a gate that decides who may pick", () => {
  const gateOf = async (selfPay: unknown, flag?: boolean) => {
    const { controller, billing } = make(selfPay, "STARTER", flag);
    await controller.createCheckout({ tenantId: "t1", role: "TENANT_ADMIN" } as any, {
      planKey: "CORE",
    });
    const [tenantId, opts] = billing.createCheckoutSession.mock.calls[0];
    expect(tenantId).toBe("t1");
    expect(opts).toMatchObject({ surface: "TENANT_SELF", pick: { planKey: "CORE" } });
    return opts.pick.gate as () => Promise<void>;
  };

  it("an eligible (trial-expired) business passes the gate, flag on", async () => {
    await expect((await gateOf(SELF_PAY_OK, true))()).resolves.toBeUndefined();
  });

  it("SA-1325 Q1: card-first OFF (or no service), a trial-expired pick is a 403 plan_pick_off; the pick is dark", async () => {
    for (const flag of [false, undefined]) {
      const e = await rejects((await gateOf(SELF_PAY_OK, flag))());
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.getResponse()).toMatchObject({ reason: "plan_pick_off" });
    }
  });

  it("SA-1325 Q1: card-first OFF, a bodyless trial-expired request still opens its own plan's session", async () => {
    const { controller, billing } = make(SELF_PAY_OK, "STARTER", false);
    await controller.createCheckout({ tenantId: "t1", role: "TENANT_ADMIN" } as any);
    expect(billing.createCheckoutSession).toHaveBeenCalledWith("t1", { surface: "TENANT_SELF" });
  });

  it("a TRIAL business picking a plan, flag ON, passes (it pays now); flag OFF the pick is refused (plan_pick_off)", async () => {
    await expect((await gateOf(SELF_PAY_TRIAL, true))()).resolves.toBeUndefined();
    for (const flag of [false, undefined]) {
      const e = await rejects((await gateOf(SELF_PAY_TRIAL, flag))());
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.getResponse()).toMatchObject({ reason: "plan_pick_off" });
    }
  });

  it("ACTIVE with no card: the 5a refusal on the pick path too (flag ON a coded 409, OFF the plan_pick_off 403)", async () => {
    const noCard = { ...SELF_PAY_OK, eligible: false, reason: "active_no_card" };
    const e = await rejects((await gateOf(noCard, true))());
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.PLAN_PICK_ASK_FOR_LINK });
    expect((await rejects((await gateOf(noCard, false))())).getResponse()).toMatchObject({
      reason: "plan_pick_off",
    });
  });

  it("a TRIAL business with no plan pick is still refused with flag ON (no session during a trial)", async () => {
    const { controller, billing } = make(SELF_PAY_TRIAL, "STARTER", true);
    const e = await rejects(
      controller.createCheckout({ tenantId: "t1", role: "TENANT_ADMIN" } as any, {} as any),
    );
    expect(e).toBeInstanceOf(ForbiddenException);
    expect(billing.createCheckoutSession).not.toHaveBeenCalled();
  });
});
