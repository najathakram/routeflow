import { BillingService } from "./billing.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { pinWallClock } from "../testing/pin-clock";

// W-1338: the checkout slot runs under the tenant-price lock (a pass-through here, no database).
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

/**
 * SA-733 D6 / M6 at the service boundary: what `createCheckoutSession` sends to Stripe. Stripe is MOCKED (the
 * `client.checkout.sessions.create` jest.fn); nothing here can reach a real account.
 */

const ONLY_DATE: any[] = [
  "nextTick",
  "setImmediate",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
  "clearImmediate",
  "queueMicrotask",
  "performance",
  "hrtime",
];

function make(
  opts: {
    addonSkus?: string[];
    sub?: Record<string, unknown>;
    /** SA-832 / 453: the tenant's status + readOnlyReason (default: an ordinary ACTIVE tenant). */
    tenant?: Record<string, unknown>;
  } = {},
) {
  const create = jest.fn().mockResolvedValue({ id: "cs_1", url: "https://pay.test" });
  const stripe: any = {
    isConfigured: true,
    client: { checkout: { sessions: { create, list: jest.fn().mockResolvedValue({ data: [] }) } } },
    getSubscription: jest.fn(),
  };
  const prisma: any = {
    tenant: {
      findUnique: jest.fn(async () => ({
        id: "t1",
        slug: "acme",
        class: "PRODUCTION",
        name: "Acme",
        status: "ACTIVE",
        readOnlyReason: null,
        ...opts.tenant,
        subscription: { stripeCustomerId: "cus_1" },
        config: { businessName: "Acme" },
      })),
    },
    auditLog: { findMany: jest.fn(async () => []) }, // W-2917: no card end was recorded
    tenantSubscription: {
      findUnique: jest.fn(async () => ({
        stripeSubId: null,
        externalPayment: false,
        catchupState: null,
        ...opts.sub,
      })),
    },
  };
  const mutations: any = {
    checkoutAddonLines: jest.fn(async () => ({
      lineItems: (opts.addonSkus ?? []).map((sku) => ({ price_data: { sku }, quantity: 1 })),
      skus: opts.addonSkus ?? [],
    })),
  };
  const pricing: any = {
    scheduledPrice: jest.fn(async () => null),
    resolveTenantPricing: jest.fn().mockResolvedValue({ planKey: "STARTER" }),
    checkoutPriceData: jest.fn(async (_t: string, interval: string) => ({
      currency: "usd",
      product_data: { name: "RouteFlow Starter" },
      unit_amount: 9900,
      recurring: { interval },
    })),
  };
  const billing = new BillingService(
    prisma,
    stripe,
    { send: jest.fn() } as any,
    { invalidate: jest.fn() } as any,
    { emit: jest.fn() } as any,
    pricing,
    {} as any,
    {} as any,
    mutations,
  );
  return { billing, create, stripe, mutations };
}

const sent = (h: ReturnType<typeof make>) => h.create.mock.calls[0][0];
const at = (iso: string) => Date.parse(iso) / 1000;

// L-353: every case runs on a pinned mid-month day; the dated cases below pin their own. Unpinned, the cases that
// never set a date went red 10:29Z-12:00Z on the 1st (the checkout pause).
beforeEach(() => pinWallClock());
afterEach(() => jest.useRealTimers());

describe("SA-733 D6 / M6 — createCheckoutSession anchors every new subscription", () => {
  it.each([
    ["Oct 15", "2026-10-15T09:00:00Z", "2026-11-01T12:00:00Z"],
    ["Oct 31 23:00Z", "2026-10-31T23:00:00Z", "2026-11-01T12:00:00Z"],
    ["Dec 15 (year roll)", "2026-12-15T09:00:00Z", "2027-01-01T12:00:00Z"],
    [
      "on the 1st (afternoon): never an omitted anchor",
      "2026-11-01T15:00:00Z",
      "2026-12-01T12:00:00Z",
    ],
  ])("%s: billing_cycle_anchor + create_prorations", async (_n, now, anchor) => {
    jest.useFakeTimers({ now: new Date(now), doNotFake: ONLY_DATE });
    const h = make();
    await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    expect(sent(h).mode).toBe("subscription");
    expect(sent(h).subscription_data).toEqual({
      billing_cycle_anchor: at(anchor),
      proration_behavior: "create_prorations",
    });
  });

  it("B-1: with no caller URLs the session returns to the Billing page, never to a /billing/success page", async () => {
    jest.useFakeTimers({ now: new Date("2026-10-15T09:00:00Z"), doNotFake: ONLY_DATE });
    const h = make();
    await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    expect(new URL(sent(h).success_url).pathname + new URL(sent(h).success_url).search).toBe(
      "/settings/billing?checkout=success",
    );
    expect(new URL(sent(h).cancel_url).pathname + new URL(sent(h).cancel_url).search).toBe(
      "/settings/billing?checkout=cancelled",
    );
  });

  it("Oct 31 23:00Z: the session expires BEFORE the anchor (<= 11:00Z), so it cannot complete after it", async () => {
    jest.useFakeTimers({ now: new Date("2026-10-31T23:00:00Z"), doNotFake: ONLY_DATE });
    const h = make();
    await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    expect(sent(h).expires_at).toBeLessThanOrEqual(at("2026-11-01T11:00:00Z"));
    expect(sent(h).expires_at).toBeGreaterThan(at("2026-10-31T23:00:00Z") + 30 * 60);
  });

  it("F1: every session says Managed Payments is OFF and never enables automatic tax", async () => {
    jest.useFakeTimers({ now: new Date("2026-10-15T09:00:00Z"), doNotFake: ONLY_DATE });
    const h = make({ addonSkus: ["FORECASTING"] });
    await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    expect(sent(h).managed_payments).toEqual({ enabled: false });
    expect(sent(h).automatic_tax?.enabled).not.toBe(true);
  });

  describe("R1 (SA-1037 r3 PR-1): BILLING_CHECKOUT_PAYMENT_METHODS", () => {
    const KEY = "BILLING_CHECKOUT_PAYMENT_METHODS";
    const prior = process.env[KEY];
    afterEach(() => {
      if (prior === undefined) delete process.env[KEY];
      else process.env[KEY] = prior;
    });

    it("card_and_bank: a trial tenant session offers card and us_bank_account", async () => {
      process.env[KEY] = "card_and_bank";
      const h = make();
      await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
      expect(sent(h).payment_method_types).toEqual(["card", "us_bank_account"]);
    });

    it("unset: the field is absent (the Dashboard decides, as today)", async () => {
      delete process.env[KEY];
      const h = make();
      await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
      expect(sent(h)).not.toHaveProperty("payment_method_types");
    });
  });

  it("Oct 15: the session lives the plain 23 h", async () => {
    jest.useFakeTimers({ now: new Date("2026-10-15T09:00:00Z"), doNotFake: ONLY_DATE });
    const h = make();
    await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    expect(sent(h).expires_at).toBe(at("2026-10-16T08:00:00Z"));
  });

  it("add-on SKUs still ride subscription_data.metadata beside the anchor", async () => {
    jest.useFakeTimers({ now: new Date("2026-10-15T09:00:00Z"), doNotFake: ONLY_DATE });
    const h = make({ addonSkus: ["FORECASTING"] });
    await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    expect(sent(h).subscription_data).toEqual({
      billing_cycle_anchor: at("2026-11-01T12:00:00Z"),
      proration_behavior: "create_prorations",
      metadata: { tenantId: "t1", addonSkus: "FORECASTING" },
    });
  });

  it("never sends the combinations Checkout rejects: no trial with an anchor, no one-time line with proration none", async () => {
    jest.useFakeTimers({ now: new Date("2026-10-15T09:00:00Z"), doNotFake: ONLY_DATE });
    const h = make();
    await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    const sd = sent(h).subscription_data;
    expect(sd).not.toHaveProperty("trial_end");
    expect(sd).not.toHaveProperty("trial_period_days");
    expect(sd.proration_behavior).not.toBe("none");
    for (const li of sent(h).line_items) expect(li.price_data.recurring).toBeDefined();
  });

  it("F3: inside the window before the 1st 12:00Z the checkout is refused (409 CHECKOUT_ANCHOR_WINDOW + retryAt), before any Stripe call", async () => {
    jest.useFakeTimers({ now: new Date("2026-11-01T10:45:00Z"), doNotFake: ONLY_DATE });
    const h = make();
    const err: any = await h.billing
      .createCheckoutSession("t1", { surface: "ADMIN_LINK" })
      .catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({
      code: API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW,
      retryAt: "2026-11-01T12:01:00.000Z",
    });
    expect(h.create).not.toHaveBeenCalled();
  });

  it("annual is refused (monthly only) with its own code, before any customer or session is created", async () => {
    const h = make();
    const err: any = await h.billing
      .createCheckoutSession("t1", { interval: "year", surface: "ADMIN_LINK" })
      .catch((e) => e);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toMatchObject({
      code: API_ERROR_CODES.CHECKOUT_ANNUAL_NOT_SUPPORTED,
    });
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe("ordinary checkout gates (Opus B1 + ruling item 8)", () => {
  it.each([
    ["SESSION_OPEN", API_ERROR_CODES.CATCHUP_SESSION_OPEN],
    ["AWAITING_FIRST_PAYMENT", API_ERROR_CODES.CATCHUP_PENDING],
    ["RELEASING", API_ERROR_CODES.CATCHUP_PENDING],
  ])(
    "a held catch-up claim (%s) refuses an ordinary checkout with its coded 409",
    async (state, code) => {
      const h = make({ sub: { catchupState: state } });
      const err: any = await h.billing
        .createCheckoutSession("t1", { surface: "ADMIN_LINK" })
        .catch((e) => e);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code });
      expect(h.create).not.toHaveBeenCalled();
    },
  );

  it("an externalPayment (manual-pay) tenant is routed to the catch-up: 409 EXTERNAL_PAYMENT_USE_CATCHUP, nothing created", async () => {
    const h = make({ sub: { externalPayment: true } });
    const err: any = await h.billing
      .createCheckoutSession("t1", { surface: "ADMIN_LINK" })
      .catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.mutations.checkoutAddonLines).not.toHaveBeenCalled(); // refused before any add-on read
  });

  it("a non-externalPayment tenant still checks out normally", async () => {
    const h = make({ sub: { externalPayment: false } });
    await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    expect(h.create).toHaveBeenCalledTimes(1);
  });
});

// SA-832 row 453: checkout CREATION refuses an admin-locked tenant with a coded 409, so the platform never takes money
// it will not honour (the completion would leave the tenant locked). The same predicate as the completion and subscribe().
describe("SA-832 / 453: checkout creation refuses an admin-locked tenant", () => {
  it.each([
    ["READ_ONLY(admin_set)", { status: "READ_ONLY", readOnlyReason: "admin_set" }],
    ["READ_ONLY(no reason: a legacy admin write)", { status: "READ_ONLY", readOnlyReason: null }],
    ["SUSPENDED(admin_set)", { status: "SUSPENDED", readOnlyReason: "admin_set" }],
    [
      "CANCELLED (legacy row, no reason: refused until a backfill classifies it)",
      { status: "CANCELLED", readOnlyReason: null },
    ],
    ["CANCELLED by an admin", { status: "CANCELLED", readOnlyReason: "admin_set" }],
  ])(
    "%s: 409 TENANT_ADMIN_LOCKED, no add-on read, no customer, no Stripe session",
    async (_n, tenant) => {
      const h = make({ tenant });
      const err: any = await h.billing
        .createCheckoutSession("t1", { surface: "ADMIN_LINK" })
        .catch((e) => e);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.TENANT_ADMIN_LOCKED });
      expect(h.create).not.toHaveBeenCalled();
      expect(h.mutations.checkoutAddonLines).not.toHaveBeenCalled();
      expect(h.stripe.getSubscription).not.toHaveBeenCalled();
    },
  );

  it("the refusal copy never names the cause (a customer is not told an admin locked them)", async () => {
    const h = make({ tenant: { status: "READ_ONLY", readOnlyReason: "admin_set" } });
    const err: any = await h.billing
      .createCheckoutSession("t1", { surface: "ADMIN_LINK" })
      .catch((e) => e);
    expect(String(err.getResponse().message)).not.toMatch(/admin_set|administrator/i);
  });

  it.each([
    ["ACTIVE", { status: "ACTIVE", readOnlyReason: null }],
    ["TRIAL", { status: "TRIAL", readOnlyReason: null }],
    ["READ_ONLY(trial_expired)", { status: "READ_ONLY", readOnlyReason: "trial_expired" }],
    ["READ_ONLY(payment_overdue)", { status: "READ_ONLY", readOnlyReason: "payment_overdue" }],
    ["SUSPENDED by billing", { status: "SUSPENDED", readOnlyReason: null }],
    // SA-832b: the back-office win-back link for a Stripe-churned tenant (POST /platform-admin/tenants/:id/billing/checkout)
    ["CANCELLED by a Stripe churn", { status: "CANCELLED", readOnlyReason: "stripe_cancelled" }],
  ])("control: %s checks out normally", async (_n, tenant) => {
    const h = make({ tenant });
    await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    expect(h.create).toHaveBeenCalledTimes(1);
  });
});

describe("SA-1139 PR-1: the tenant's own subscription checkout x BILLING_CHECKOUT_UI", () => {
  const UI = "BILLING_CHECKOUT_UI";
  const prior = process.env[UI];
  // What the service builds on its own (it takes no caller URLs); only used as the expected values.
  const EXPECTED_RETURNS = {
    successUrl: "https://app.test/settings/billing?checkout=success",
    cancelUrl: "https://app.test/settings/billing?checkout=cancelled",
  };
  const priorWeb = process.env.WEB_URL;
  beforeEach(() => {
    delete process.env[UI];
    process.env.WEB_URL = "https://app.test"; // the web base an embedded return_url must sit on (SA-1154)
  });
  afterEach(() => {
    if (prior === undefined) delete process.env[UI];
    else process.env[UI] = prior;
    if (priorWeb === undefined) delete process.env.WEB_URL;
    else process.env.WEB_URL = priorWeb;
  });

  /** Like Stripe's own embedded Session: it echoes the return_url it was created with. */
  const echoEmbedded = (h: ReturnType<typeof make>, id = "cs_e", secret = "cs_e_secret_test") =>
    h.create.mockImplementation(async (p: { return_url?: string }) => ({
      id,
      url: null,
      ui_mode: "embedded_page",
      client_secret: secret,
      return_url: p.return_url,
    }));

  /** Today's params, key for key (the guard of case 1; also the hosted reference of case 7). */
  async function hostedParams(addonSkus: string[] = []) {
    const h = make({ addonSkus });
    await h.billing.createCheckoutSession("t1", { surface: "TENANT_SELF" });
    return sent(h);
  }

  it("case 1: switch unset -> hosted params exactly as today, and a hosted start", async () => {
    const h = make();
    const out = await h.billing.createCheckoutSession("t1", {
      surface: "TENANT_SELF",
    });
    const p = sent(h);
    expect(p.success_url).toBe(EXPECTED_RETURNS.successUrl);
    expect(p.cancel_url).toBe(EXPECTED_RETURNS.cancelUrl);
    expect(p.mode).toBe("subscription");
    for (const k of ["ui_mode", "return_url", "redirect_on_completion"]) {
      expect(p).not.toHaveProperty(k);
    }
    expect(out).toEqual({
      uiMode: "hosted",
      sessionId: "cs_1",
      checkoutUrl: "https://pay.test",
      clientSecret: null,
      returnPath: null,
    });
  });

  it("case 2: switch embedded, TENANT_SELF -> embedded params, a client secret, no checkoutUrl", async () => {
    process.env[UI] = "embedded";
    const h = make();
    echoEmbedded(h);
    const out = await h.billing.createCheckoutSession("t1", {
      surface: "TENANT_SELF",
    });
    const p = sent(h);
    expect(p.ui_mode).toBe("embedded_page");
    expect(p.redirect_on_completion).toBe("if_required");
    expect(p.return_url).toBe(`${EXPECTED_RETURNS.successUrl}&session_id={CHECKOUT_SESSION_ID}`);
    expect(p).not.toHaveProperty("success_url");
    expect(p).not.toHaveProperty("cancel_url");
    expect(out).toEqual({
      uiMode: "embedded",
      sessionId: "cs_e",
      checkoutUrl: null,
      clientSecret: "cs_e_secret_test",
      // O1: the plan checkout's own session says where it returns (SA-1154); no web caller names a path
      returnPath: "/settings/billing?checkout=success",
    });
  });

  it("case 2: the clientSecret is never written to a log line", async () => {
    process.env[UI] = "embedded";
    const h = make();
    echoEmbedded(h);
    const spies = (["log", "warn", "error", "debug", "verbose"] as const).map((m) =>
      jest.spyOn((h.billing as any).logger, m).mockImplementation(() => undefined),
    );
    await h.billing.createCheckoutSession("t1", { surface: "TENANT_SELF" });
    for (const s of spies) expect(JSON.stringify(s.mock.calls)).not.toContain("secret");
  });

  it("case 5: switch embedded, the platform admin's link (ADMIN_LINK) -> hosted with a url", async () => {
    process.env[UI] = "embedded";
    const h = make();
    const out = await h.billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
    expect(sent(h)).not.toHaveProperty("ui_mode");
    expect(out).toMatchObject({
      uiMode: "hosted",
      checkoutUrl: "https://pay.test",
      clientSecret: null,
      returnPath: null, // O8: never an embedded start, so nothing for the web to push
    });
  });

  it("case 9: no surface (a JS caller) -> throws before any Stripe create; surface is never defaulted", async () => {
    process.env[UI] = "embedded";
    for (const arg of [undefined, "month", {}]) {
      const h = make();
      await expect(
        (h.billing.createCheckoutSession as (t: string, o?: unknown) => Promise<unknown>).call(
          h.billing,
          "t1",
          arg,
        ),
      ).rejects.toThrow(/surface/);
      expect(h.create).not.toHaveBeenCalled();
    }
  });

  it("case 6: switch embedded -> managed_payments off, payment_method_types as hosted", async () => {
    process.env[UI] = "embedded";
    process.env.BILLING_CHECKOUT_PAYMENT_METHODS = "card_and_bank";
    try {
      const h = make();
      echoEmbedded(h, "cs_e", "s");
      await h.billing.createCheckoutSession("t1", { surface: "TENANT_SELF" });
      expect(sent(h).managed_payments).toEqual({ enabled: false });
      expect(sent(h).payment_method_types).toEqual(["card", "us_bank_account"]);
    } finally {
      delete process.env.BILLING_CHECKOUT_PAYMENT_METHODS;
    }
  });

  it("case 7: a trial tenant with add-ons -> subscription_data, expires_at and line items identical to the hosted params", async () => {
    const hosted = await hostedParams(["FORECASTING"]);
    process.env[UI] = "embedded";
    const h = make({ addonSkus: ["FORECASTING"] });
    echoEmbedded(h, "cs_e", "s");
    await h.billing.createCheckoutSession("t1", { surface: "TENANT_SELF" });
    const emb = sent(h);
    expect(emb.ui_mode).toBe("embedded_page");
    for (const k of [
      "subscription_data",
      "expires_at",
      "line_items",
      "metadata",
      "customer",
      "mode",
    ]) {
      // W-1338: the slot's terms hash carries the ui mode, so an embedded session never reuses a hosted one.
      const strip = (v: any) => (k === "metadata" ? { ...v, termsHash: undefined } : v);
      expect(strip(emb[k])).toEqual(strip(hosted[k]));
    }
    expect(emb.metadata.termsHash).not.toBe(hosted.metadata.termsHash);
    expect(emb.subscription_data.metadata).toBeDefined();
    expect(emb.line_items).toHaveLength(2);
  });
});

// AUTOPAY-1 PR-A1 fix 1 (A1.13): a Pay now opened under the active_no_card verdict is marked in its metadata AND its
// terms (so the slot never reuses an unmarked session for it, or the other way round). Any other session is unchanged.
describe("AUTOPAY-1 PR-A1 fix 1: the Pay now marker on the session (A1.13)", () => {
  // the hash both surfaces produce at fb0e11c40b on the pinned clock (hosted mode): an unmarked session is byte-for-byte today's
  const UNMARKED_HASH = "e5d57ca3481ad5b93c008b2fcd6cc7a9";

  it("a marked TENANT_SELF session carries rfPayNow and terms that differ from the unmarked ones", async () => {
    const marked = make();
    await marked.billing.createCheckoutSession("t1", {
      surface: "TENANT_SELF",
      payNow: "active_no_card",
    } as any);
    const plain = make();
    await plain.billing.createCheckoutSession("t1", { surface: "TENANT_SELF" });
    expect(sent(marked).metadata.rfPayNow).toBe("active_no_card");
    expect(sent(marked).metadata.termsHash).not.toBe(sent(plain).metadata.termsHash);
  });

  it.each(["TENANT_SELF", "ADMIN_LINK"] as const)(
    "an unmarked %s session carries no marker and today's metadata and terms",
    async (surface) => {
      const h = make();
      await h.billing.createCheckoutSession("t1", { surface });
      expect(sent(h).metadata).toEqual({
        tenantId: "t1",
        slug: "acme",
        planKey: "STARTER",
        interval: "month",
        termsHash: UNMARKED_HASH,
      });
    },
  );
});
