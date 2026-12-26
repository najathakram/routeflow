/**
 * W-3011: the Billing page says what is true right after something changed. The stored Stripe answers (and the 30 s
 * entitlement answer) are dropped on our own writes, on any Stripe message about the business and on a fresh read;
 * a payment service that can't be asked says so with its own code, never "check what you entered".
 */
import { of, throwError, firstValueFrom, type Observable } from "rxjs";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { BillingService } from "./billing.service";
import { ForgetBillingAnswers } from "./forget-billing-answers.interceptor";
import { SettingsBillingController } from "./settings-billing.controller";
import { SubscriptionBillingExtras } from "./subscription-billing-extras";

const SUB = { stripeCustomerId: "cus_1", stripeSubId: "sub_1", periodEnd: new Date("2027-01-01") };

function makeExtras() {
  const prisma = {
    user: { findMany: jest.fn().mockResolvedValue([]) },
    tenantConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    tenantSubscription: { findFirst: jest.fn().mockResolvedValue({ tenantId: "t1" }) },
  } as any;
  const stripe = {
    isConfigured: true,
    getDefaultCardSummary: jest.fn().mockResolvedValue(null),
    previewNextInvoice: jest.fn().mockResolvedValue({ amount_due: 9900 }),
    listOpenCustomerInvoices: jest.fn().mockResolvedValue({ rows: [], hasMore: false }),
  } as any;
  const authority = { invalidate: jest.fn() };
  const extras = new SubscriptionBillingExtras(prisma, stripe, authority as any);
  return { extras, stripe, authority };
}

describe("stored billing answers", () => {
  it.each([
    ["an add-on changed (subscription event)", { object: "subscription", customer: "cus_1" }],
    ["a new card (customer event)", { object: "customer", id: "cus_1" }],
    ["a finished checkout", { object: "checkout.session", metadata: { tenantId: "t1" } }],
  ])("a Stripe message drops them: %s", async (_name, object) => {
    const { extras, stripe, authority } = makeExtras();
    await extras.read("t1", SUB);
    await extras.read("t1", SUB);
    expect(stripe.previewNextInvoice).toHaveBeenCalledTimes(1);
    // through the webhook's own entry point, for an event no handler knows about
    await BillingService.prototype.handleWebhookEvent.call(
      { dispatchWebhookEvent: async () => undefined, extras } as any,
      { type: "any.event", data: { object } },
    );
    await extras.read("t1", SUB);
    expect(stripe.previewNextInvoice).toHaveBeenCalledTimes(2);
    expect(stripe.listOpenCustomerInvoices).toHaveBeenCalledTimes(2);
    expect(authority.invalidate).toHaveBeenCalledWith("t1");
  });

  it("a read already running when they are dropped does not store its old answer", async () => {
    const { extras, stripe } = makeExtras();
    let answer!: (v: unknown) => void;
    stripe.previewNextInvoice.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const slow = extras.read("t1", SUB);
    await new Promise(setImmediate);
    extras.forget("t1");
    answer({ amount_due: 9900 });
    await slow;
    stripe.previewNextInvoice.mockResolvedValue({ amount_due: 11900 });
    expect((await extras.read("t1", SUB)).nextCharge?.amount).toBe(119);
  });

  it("a second return within seconds reuses the answer; a Stripe message still drops it", async () => {
    const { extras, stripe } = makeExtras();
    const reads = () => stripe.previewNextInvoice.mock.calls.length;
    extras.forgetOnReturn("t1");
    await extras.read("t1", SUB);
    extras.forgetOnReturn("t1");
    await extras.read("t1", SUB);
    expect(reads()).toBe(1);
    await extras.forgetForStripeEvent({ data: { object: { metadata: { tenantId: "t1" } } } });
    await extras.read("t1", SUB);
    expect(reads()).toBe(2);
  });

  const run = async (method: string, handle: Observable<unknown>) => {
    const forget = jest.fn();
    const context = {
      switchToHttp: () => ({ getRequest: () => ({ method, user: { tenantId: "t1" } }) }),
    } as any;
    const out = new ForgetBillingAnswers({ forget } as any).intercept(context, {
      handle: () => handle,
    });
    await firstValueFrom(out).catch(() => undefined);
    return forget;
  };

  it("a write, and a refused write, drop them; a read (every poll) does not", async () => {
    expect(await run("POST", of(1))).toHaveBeenCalledWith("t1");
    expect(
      await run(
        "POST",
        throwError(() => new Error("409")),
      ),
    ).toHaveBeenCalledWith("t1");
    expect(await run("GET", of(1))).not.toHaveBeenCalled();
  });
});

describe("Continue while the payment service can't be reached", () => {
  const selfPay = { eligible: true, reason: "trial_expired", monthly: 99 };
  const post = (createCheckoutSession: (...a: any[]) => Promise<unknown>) =>
    new SettingsBillingController(
      { getSubscription: async () => ({ selfPay }) } as any,
      {} as any,
      {} as any,
      { createCheckoutSession } as any,
      {} as any,
    ).createCheckout({ tenantId: "t1", role: "TENANT_ADMIN" } as any);
  const unreachable = {
    status: 503,
    response: { code: API_ERROR_CODES.PAYMENT_SERVICE_UNREACHABLE },
  };

  it("no Stripe key: a coded 503, not a 400", async () => {
    const billing = {
      stripe: { isConfigured: false },
      prisma: { tenant: { findUnique: async () => ({ status: "ACTIVE" }) } },
    };
    await expect(
      post((...a) =>
        BillingService.prototype.createCheckoutSession.apply(billing as any, a as any),
      ),
    ).rejects.toMatchObject(unreachable);
  });

  it.each(["StripeConnectionError", "StripeAPIError"])(
    "a key, but %s: the same coded 503",
    async (type) => {
      const err = Object.assign(new Error("timed out"), { type });
      await expect(post(async () => Promise.reject(err))).rejects.toMatchObject({
        ...unreachable,
        cause: err, // the logs and the error report still name Stripe's own error
      });
    },
  );

  it("a card or input error keeps its own words", async () => {
    const err = Object.assign(new Error("Your card was declined."), { type: "StripeCardError" });
    await expect(post(async () => Promise.reject(err))).rejects.toBe(err);
  });
});
