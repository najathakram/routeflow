/**
 * SA-733r [M7]: the Stripe half of every price-moving plan write, tested at the StripeService boundary (a
 * mock — no live Stripe). Covers the shapes `upgrade()` / `updatePlan` / a future caller would share:
 * `create_prorations` for an upgrade, `none` for a downgrade, the override beating the plan price, fail-closed
 * before any write, and the needsReconcile flag (SA-733r3 N4: armed BEFORE the Stripe write, cleared after the
 * local one).
 */
jest.mock("./needs-reconcile", () =>
  require("../testing/needs-reconcile-mock").needsReconcileMock(),
);
import { fakeStripeProducts } from "../testing/fake-stripe-products";
import { fakeStripeSubscription } from "../testing/fake-stripe-subscription";
import {
  BadGatewayException,
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { armNeedsReconcile, clearNeedsReconcile, markNeedsReconcile } from "./needs-reconcile";
import {
  PLAN_CHANGE_NEEDS_SUPPORT,
  PLAN_CHANGE_SUBSCRIPTION_INACTIVE,
  pushPlanChange,
  revertPlanChange,
} from "./plan-change-stripe";
import { planChangeArgs, runStripeFirstPlanChange } from "./plan-change-flow";

const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

/** The catalog display names a healed product is created with (the production resolver reads the catalog). */
const CATALOG_NAMES: Record<string, Record<string, string>> = {
  plan: { GROWTH: "Growth", STARTER: "Starter" },
  addon: { SMS_PACK: "SMS Pack" },
};
const names = async (kind: "plan" | "addon", key: string) =>
  CATALOG_NAMES[kind][key.toUpperCase()] ?? null;

const BASE = {
  id: "si_base",
  price: {
    unit_amount: 34900,
    currency: "usd",
    recurring: { interval: "month" },
    product: "prod_growth",
  },
};

function stripeWith(sub: any = { status: "active", items: { data: [BASE] } }) {
  return {
    isConfigured: true,
    getSubscription: jest.fn().mockResolvedValue(sub),
    updateSubscription: jest.fn().mockResolvedValue({}),
    client: { products: fakeStripeProducts([{ id: "prod_growth", active: true }]).products },
  };
}

const args = (over: Record<string, unknown> = {}) => ({
  tenantId: "t1",
  stripeSubId: "sub_1",
  targetPlanKey: "GROWTH",
  targetPlanVersionId: "v8",
  planName: "Growth",
  price: { monthly: 249, annual: 2490 },
  proration: "none" as const,
  knownAddonItemIds: new Set<string>(),
  deleteItems: [],
  ...over,
});

beforeEach(() => jest.clearAllMocks());

/** A PRODUCTION business: the live-payments wall (W-1464) reads the class through `deps.prisma`, which pushPlanChange requires. */
const PROD_PRISMA = {
  tenant: { findUnique: jest.fn(async () => ({ class: "PRODUCTION" })) },
} as any;

it("W-3027: a plan change drops the scheduled price's note, so it can't undo an amount set by hand later", async () => {
  const stripe = fakeStripeSubscription([BASE]);
  stripe.state.metadata = { scheduledPrice: "GROWTH:9900", other: "kept" };
  await pushPlanChange({ stripe: stripe as any, logger, prisma: PROD_PRISMA }, args());
  expect(stripe.amountOf("si_base")).toBe(24900);
  expect(stripe.state.metadata).toEqual({ other: "kept" });
});

describe("pushPlanChange", () => {
  it("a scheduled downgrade pushes the downgraded price with proration_behavior none", async () => {
    const stripe = stripeWith();
    const push = await pushPlanChange({ stripe, logger, prisma: PROD_PRISMA }, args());

    expect(push.pushed).toBe(true);
    const [, params] = stripe.updateSubscription.mock.calls[0];
    expect(params.proration_behavior).toBe("none");
    expect(params.items).toEqual([
      {
        id: "si_base",
        price_data: {
          currency: "usd",
          unit_amount: 24900,
          recurring: { interval: "month" },
          product: "rf_plan_growth",
        },
      },
    ]);
  });

  it("amounts are whole cents via toCents: 19.99 -> 1999, 0.1 + 0.2 -> 30, 1.005 -> 101", async () => {
    for (const [dollars, cents] of [
      [19.99, 1999],
      [0.1 + 0.2, 30],
      [1.005, 101],
    ] as const) {
      const stripe = stripeWith();
      await pushPlanChange(
        { stripe, logger, prisma: PROD_PRISMA },
        args({ price: { monthly: dollars, annual: 0 } }),
      );
      expect(stripe.updateSubscription.mock.calls[0][1].items[0].price_data.unit_amount).toBe(
        cents,
      );
    }
  });

  it("an annual item is priced with the ANNUAL amount", async () => {
    const annual = {
      ...BASE,
      price: { ...BASE.price, recurring: { interval: "year" }, unit_amount: 249000 },
    };
    const stripe = stripeWith({ status: "active", items: { data: [annual] } });
    await pushPlanChange(
      { stripe, logger, prisma: PROD_PRISMA },
      args({ price: { monthly: 100, annual: 1000 } }),
    );
    const pd = stripe.updateSubscription.mock.calls[0][1].items[0].price_data;
    expect(pd).toMatchObject({ unit_amount: 100000, recurring: { interval: "year" } });
  });

  it("skips (no write) without a subscription id, with Stripe off, and for a cancelled subscription", async () => {
    const a = stripeWith();
    expect(
      (
        await pushPlanChange(
          { stripe: a, logger, prisma: PROD_PRISMA },
          args({ stripeSubId: null }),
        )
      ).pushed,
    ).toBe(false);
    const off = { ...stripeWith(), isConfigured: false };
    expect(
      (await pushPlanChange({ stripe: off, logger, prisma: PROD_PRISMA }, args())).pushed,
    ).toBe(false);
    const dead = stripeWith({ status: "canceled", items: { data: [BASE] } });
    expect(
      (await pushPlanChange({ stripe: dead, logger, prisma: PROD_PRISMA }, args())).pushed,
    ).toBe(false);
    for (const s of [a, off, dead]) expect(s.updateSubscription).not.toHaveBeenCalled();
  });

  it("fails closed BEFORE any write: unreadable Stripe, a base price it cannot restore, no resolvable price", async () => {
    const unreadable = stripeWith();
    unreadable.getSubscription.mockRejectedValue(new Error("boom"));
    await expect(
      pushPlanChange({ stripe: unreadable, logger, prisma: PROD_PRISMA }, args()),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    const noPrice = stripeWith({
      status: "active",
      items: { data: [{ id: "si_base", price: { currency: "usd" } }] },
    });
    await expect(
      pushPlanChange({ stripe: noPrice, logger, prisma: PROD_PRISMA }, args()),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    const free = stripeWith();
    await expect(
      pushPlanChange({ stripe: free, logger, prisma: PROD_PRISMA }, args({ price: null })),
    ).rejects.toBeInstanceOf(BadRequestException);
    for (const s of [unreadable, noPrice, free])
      expect(s.updateSubscription).not.toHaveBeenCalled();
  });

  it("an add-on item whose price Stripe cannot give back is refused (it could not be restored)", async () => {
    const addon = { id: "si_a", quantity: 1, price: { currency: "usd" } };
    const stripe = stripeWith({ status: "active", items: { data: [BASE, addon] } });
    await expect(
      pushPlanChange(
        { stripe, logger, prisma: PROD_PRISMA },
        args({
          knownAddonItemIds: new Set(["si_a"]),
          deleteItems: [{ itemId: "si_a", rowId: "r1" }],
        }),
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("revert replays the prior base price with the SAME proration and the :revert key", async () => {
    const stripe = stripeWith();
    const push = await pushPlanChange(
      { stripe, logger, prisma: PROD_PRISMA },
      args({ proration: "create_prorations" }),
    );
    await revertPlanChange({ stripe, logger, resolveName: names }, push);

    const [, params, opts] = stripe.updateSubscription.mock.calls[1];
    expect(params.proration_behavior).toBe("create_prorations");
    expect(params.items[0]).toMatchObject({ id: "si_base", price_data: { unit_amount: 34900 } });
    expect(opts.idempotencyKey).toBe(`${push.key}:revert`);
  });
});

describe("revertPlanChange - W-832 a prior product that went inactive cannot strand the revert", () => {
  const harness = (priorProduct: string, seed: any[]) => {
    const fake = fakeStripeProducts(seed);
    const base = { ...BASE, price: { ...BASE.price, product: priorProduct } };
    const stripe = {
      ...stripeWith({ status: "active", items: { data: [base] } }),
      client: { products: fake.products },
    };
    stripe.updateSubscription.mockImplementation(async (_id: string, params: any) => {
      for (const i of params.items) fake.assertUsable(i.price_data?.product);
      return {};
    });
    return { fake, stripe };
  };

  it("reactivates an inactive prior rf_plan_* product so Stripe accepts the old price", async () => {
    const { fake, stripe } = harness("rf_plan_growth", [{ id: "rf_plan_growth", active: true }]);
    const push = await pushPlanChange(
      { stripe, logger, prisma: PROD_PRISMA },
      args({ fromPlanKey: "GROWTH" }),
    );
    fake.table.get("rf_plan_growth")!.active = false; // inactive between push and revert
    await expect(revertPlanChange({ stripe, logger, resolveName: names }, push)).resolves.toEqual(
      [],
    );
    expect(fake.table.get("rf_plan_growth")!.active).toBe(true);
  });

  it("a Checkout-born (unreactivable) inactive base product is replaced by the OWNED rf_plan_<code>", async () => {
    const { fake, stripe } = harness("prod_checkout_born", [
      { id: "prod_checkout_born", active: true },
    ]);
    const push = await pushPlanChange(
      { stripe, logger, prisma: PROD_PRISMA },
      args({ fromPlanKey: "GROWTH" }),
    );
    fake.table.get("prod_checkout_born")!.active = false;
    await expect(revertPlanChange({ stripe, logger, resolveName: names }, push)).resolves.toEqual(
      [],
    );
    const sent = stripe.updateSubscription.mock.calls[1][1].items[0].price_data;
    expect(sent.product).toBe("rf_plan_growth");
    expect(fake.table.get("rf_plan_growth")!.active).toBe(true);
    expect(sent.unit_amount).toBe(34900);
  });

  it("the replacement product carries the catalog DISPLAY name, never the plan code (invoices show it forever)", async () => {
    const { fake, stripe } = harness("prod_checkout_born", [
      { id: "prod_checkout_born", active: true },
    ]);
    const push = await pushPlanChange(
      { stripe, logger, prisma: PROD_PRISMA },
      args({ fromPlanKey: "STARTER" }),
    );
    fake.table.get("prod_checkout_born")!.active = false;
    await revertPlanChange({ stripe, logger, resolveName: names }, push);
    expect(fake.table.get("rf_plan_starter")!.name).toBe("Starter");
  });

  it("no display name for the plan: fail closed, create nothing, send nothing (no code-as-name fallback)", async () => {
    const { fake, stripe } = harness("prod_checkout_born", [
      { id: "prod_checkout_born", active: true },
    ]);
    const push = await pushPlanChange(
      { stripe, logger, prisma: PROD_PRISMA },
      args({ fromPlanKey: "STARTER" }),
    );
    fake.table.get("prod_checkout_born")!.active = false;
    const sizeBefore = fake.table.size;
    await expect(
      revertPlanChange({ stripe, logger, resolveName: async () => null }, push),
    ).rejects.toThrow(/display name/);
    await expect(revertPlanChange({ stripe, logger }, push)).rejects.toThrow(/display name/);
    expect(fake.table.size).toBe(sizeBefore);
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1); // only the push
  });

  it("a MISSING prior product (404) is re-made under its own deterministic id, not a random one", async () => {
    const { fake, stripe } = harness("prod_gone", [{ id: "prod_gone", active: true }]);
    const push = await pushPlanChange(
      { stripe, logger, prisma: PROD_PRISMA },
      args({ fromPlanKey: "GROWTH" }),
    );
    fake.table.delete("prod_gone");
    await revertPlanChange({ stripe, logger, resolveName: names }, push);
    expect(stripe.updateSubscription.mock.calls[1][1].items[0].price_data.product).toBe(
      "rf_plan_growth",
    );
  });

  it("a revert retried for the same push creates no second product", async () => {
    const { fake, stripe } = harness("prod_checkout_born", [
      { id: "prod_checkout_born", active: true },
    ]);
    const push = await pushPlanChange(
      { stripe, logger, prisma: PROD_PRISMA },
      args({ fromPlanKey: "GROWTH" }),
    );
    fake.table.get("prod_checkout_born")!.active = false;
    await revertPlanChange({ stripe, logger, resolveName: names }, push);
    const afterFirst = fake.table.size;
    await revertPlanChange({ stripe, logger, resolveName: names }, push);
    expect(fake.table.size).toBe(afterFirst);
    const [first, second] = [1, 2].map(
      (n) => stripe.updateSubscription.mock.calls[n][1].items[0].price_data.product,
    );
    expect(second).toBe(first);
  });

  it("an unusable prior product whose plan is unknown throws instead of inventing a product", async () => {
    const { fake, stripe } = harness("prod_checkout_born", [
      { id: "prod_checkout_born", active: true },
    ]);
    const push = await pushPlanChange({ stripe, logger, prisma: PROD_PRISMA }, args());
    fake.table.get("prod_checkout_born")!.active = false;
    await expect(revertPlanChange({ stripe, logger, resolveName: names }, push)).rejects.toThrow(
      /plan is unknown/,
    );
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1); // only the push
  });

  describe("add-on items", () => {
    const addonItem = (product: string) => ({
      id: "si_addon",
      quantity: 2,
      price: {
        unit_amount: 1500,
        currency: "usd",
        recurring: { interval: "month" },
        product: { id: product, metadata: { addonSku: "SMS_PACK" } },
      },
    });
    const run = async (priorProduct: string, seed: any[]) => {
      const fake = fakeStripeProducts(seed);
      const stripe = {
        ...stripeWith({ status: "active", items: { data: [BASE, addonItem(priorProduct)] } }),
        client: { products: fake.products },
      };
      stripe.updateSubscription.mockImplementation(async (_id: string, params: any) => {
        for (const i of params.items) fake.assertUsable(i.price_data?.product);
        return {};
      });
      const push = await pushPlanChange(
        { stripe, logger, prisma: PROD_PRISMA },
        args({
          knownAddonItemIds: new Set(["si_addon"]),
          deleteItems: [{ itemId: "si_addon", rowId: "row_1" }],
          fromPlanKey: "GROWTH",
        }),
      );
      return { fake, stripe, push };
    };

    it("a Checkout-born inactive add-on product is replaced by rf_addon_<sku>, which keeps the addonSku tag", async () => {
      const { fake, stripe, push } = await run("prod_addon_born", [
        { id: "prod_growth", active: true },
        { id: "prod_addon_born", active: true },
      ]);
      fake.table.get("prod_addon_born")!.active = false;
      await revertPlanChange({ stripe, logger, resolveName: names }, push);
      const item = stripe.updateSubscription.mock.calls[1][1].items.find(
        (i: any) => i.metadata?.restoredFromItem === "si_addon",
      );
      expect(item.price_data.product).toBe("rf_addon_sms_pack");
      expect(fake.table.get("rf_addon_sms_pack")).toMatchObject({
        active: true,
        metadata: { addonSku: "SMS_PACK" },
      });
      expect(fake.table.get("rf_addon_sms_pack")!.name).toBe("SMS Pack add-on");
      expect(item.quantity).toBe(2);
    });

    it("an inactive owned rf_addon_* product is reactivated, not replaced", async () => {
      const { fake, stripe, push } = await run("rf_addon_sms_pack", [
        { id: "prod_growth", active: true },
        { id: "rf_addon_sms_pack", active: true, metadata: { addonSku: "SMS_PACK" } },
      ]);
      fake.table.get("rf_addon_sms_pack")!.active = false;
      await revertPlanChange({ stripe, logger, resolveName: names }, push);
      const item = stripe.updateSubscription.mock.calls[1][1].items.find(
        (i: any) => i.metadata?.restoredFromItem === "si_addon",
      );
      expect(item.price_data.product).toBe("rf_addon_sms_pack");
      expect(fake.table.get("rf_addon_sms_pack")!.active).toBe(true);
    });
  });

  it("an active prior product is used as-is (no create, no update)", async () => {
    const { fake, stripe } = harness("prod_growth", [{ id: "prod_growth", active: true }]);
    const push = await pushPlanChange({ stripe, logger, prisma: PROD_PRISMA }, args());
    fake.products.create.mockClear();
    await revertPlanChange({ stripe, logger, resolveName: names }, push);
    expect(fake.products.create).not.toHaveBeenCalled();
    expect(fake.products.update).not.toHaveBeenCalled();
    expect(stripe.updateSubscription.mock.calls[1][1].items[0].price_data.product).toBe(
      "prod_growth",
    );
  });
});

describe("pushPlanChange - a failed update reply may still have been APPLIED (review M1)", () => {
  it("the update rejects but Stripe applied it: the push is reported as pushed, with its revert data - never 'nothing changed'", async () => {
    const stripe = fakeStripeSubscription([BASE as any]);
    const apply = stripe.updateSubscription.getMockImplementation()!;
    stripe.updateSubscription.mockImplementationOnce(async (...a: any[]) => {
      await (apply as any)(...a); // Stripe commits...
      throw new Error("socket hang up"); // ...but the reply is lost
    });

    const push = await pushPlanChange(
      { stripe: stripe as any, logger, prisma: PROD_PRISMA },
      args(),
    );

    expect(push.pushed).toBe(true);
    expect(push.newAmountCents).toBe(24900);
    expect(push.revert?.baseBefore.unit_amount).toBe(34900);
    expect(stripe.amountOf("si_base")).toBe(24900);
  });

  it("the update rejects and Stripe did NOT apply it: a 503, as before", async () => {
    const stripe = fakeStripeSubscription([BASE as any]);
    stripe.updateSubscription.mockRejectedValueOnce(new Error("card_declined"));
    await expect(
      pushPlanChange({ stripe: stripe as any, logger, prisma: PROD_PRISMA }, args()),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("the update rejects and Stripe cannot be re-read: unknown outcome = a 502 PLAN_CHANGE_STRIPE_AHEAD plus a needs-reconcile alert", async () => {
    const stripe = fakeStripeSubscription([BASE as any]);
    const read = stripe.getSubscription.getMockImplementation()!;
    stripe.getSubscription.mockImplementationOnce(read).mockRejectedValueOnce(new Error("down"));
    stripe.updateSubscription.mockRejectedValueOnce(new Error("socket hang up"));

    const err: any = await pushPlanChange(
      { stripe: stripe as any, logger, prisma: PROD_PRISMA },
      args(),
    ).catch((e) => e);

    expect(err).toBeInstanceOf(BadGatewayException);
    expect(err.getResponse().code).toBe("PLAN_CHANGE_STRIPE_AHEAD");
    const alert = logger.error.mock.calls
      .map((c) => String(c[0]))
      .find((m) => m.includes("needs_reconcile"));
    expect(alert).toBeDefined();
  });
});

describe("pushPlanChange - N4: the 502 copy fits its audience", () => {
  const unknownOutcome = async (over: Record<string, unknown> = {}) => {
    const stripe = fakeStripeSubscription([BASE as any]);
    const read = stripe.getSubscription.getMockImplementation()!;
    stripe.getSubscription.mockImplementationOnce(read).mockRejectedValueOnce(new Error("down"));
    stripe.updateSubscription.mockRejectedValueOnce(new Error("socket hang up"));
    const err: any = await pushPlanChange(
      { stripe: stripe as any, logger, prisma: PROD_PRISMA },
      args(over),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(BadGatewayException);
    expect(err.getResponse().code).toBe("PLAN_CHANGE_STRIPE_AHEAD");
    return String(err.getResponse().message);
  };

  it("a TENANT (the default audience) never reads 'reconcile' or Stripe internals", async () => {
    const message = await unknownOutcome();
    expect(message).toBe(PLAN_CHANGE_NEEDS_SUPPORT);
    expect(message).not.toMatch(/reconcile|stripe|subscription/i);
  });

  it("an ADMIN keeps the operator detail", async () => {
    const message = await unknownOutcome({ audience: "admin" });
    expect(message).toContain("reconcile the subscription");
  });
});

describe("pushPlanChange — Opus review folds", () => {
  it("S4: the structured push line (tenant, key, target plan/version, base price) is logged BEFORE the Stripe write", async () => {
    const stripe = stripeWith();
    const push = await pushPlanChange(
      { stripe, logger, prisma: PROD_PRISMA },
      args({ proration: "create_prorations" }),
    );

    const line = logger.log.mock.calls
      .map((c) => String(c[0]))
      .find((m) => m.startsWith("billing.plan_change.push"));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice(line!.indexOf("{")))).toMatchObject({
      tenantId: "t1",
      idempotencyKey: push.key,
      targetPlanKey: "GROWTH",
      targetPlanVersionId: "v8",
      basePriceCents: 24900,
    });
    const logOrder = logger.log.mock.invocationCallOrder[0];
    expect(logOrder).toBeLessThan(stripe.updateSubscription.mock.invocationCallOrder[0]);
  });

  it("a checkout-made add-on item (SKU marker on its product, no row pointer yet) is never taken for the base-plan item", async () => {
    const marked = {
      id: "si_checkout_addon",
      quantity: 1,
      price: {
        unit_amount: 2500,
        currency: "usd",
        recurring: { interval: "month" },
        product: { id: "prod_fc", metadata: { addonSku: "FORECASTING" } },
      },
    };
    // Listed FIRST: Stripe does not order items base-first.
    const stripe = stripeWith({ status: "active", items: { data: [marked, BASE] } });
    await pushPlanChange({ stripe, logger, prisma: PROD_PRISMA }, args());
    expect(stripe.updateSubscription.mock.calls[0][1].items[0].id).toBe("si_base");
  });

  it("a paused subscription is refused with copy that says what to do, never 'try again'", async () => {
    const stripe = stripeWith({ status: "paused", items: { data: [BASE] } });
    const err = await pushPlanChange({ stripe, logger, prisma: PROD_PRISMA }, args()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as Error).message).toBe(PLAN_CHANGE_SUBSCRIPTION_INACTIVE);
    expect((err as Error).message).not.toMatch(/try again/i);
  });
});

describe("runStripeFirstPlanChange as a plain caller would use it", () => {
  const sub = {
    stripeSubId: "sub_1",
    planKey: "SCALE",
    priceOverrideMonthly: null,
    priceOverrideAnnual: null,
    priceOverridePlanKey: null,
  };
  const version = { id: "v8", addonSkus: [] };
  const GROWTH = { planKey: "GROWTH", name: "Growth", monthlyPrice: 249, annualPrice: null };
  const NO_ADDONS = {
    // W-1464: the live-payments wall reads the business class.
    tenant: { findUnique: jest.fn().mockResolvedValue({ class: "PRODUCTION" }) },
    tenantAddon: { findMany: jest.fn().mockResolvedValue([]) },
  } as any;

  it("pushes the catalog price with none, then runs the local write", async () => {
    const stripe = stripeWith();
    const commit = jest.fn().mockResolvedValue("done");
    const out = await runStripeFirstPlanChange(
      { prisma: NO_ADDONS, stripe, logger },
      planChangeArgs({
        tenantId: "t1",
        sub,
        version,
        def: GROWTH,
        proration: "none",
        stopBillingAddons: false,
      }),
      commit,
    );
    expect(out).toBe("done");
    expect(stripe.updateSubscription.mock.calls[0][1]).toMatchObject({
      proration_behavior: "none",
    });
    expect(stripe.updateSubscription.mock.calls[0][1].items[0].price_data.unit_amount).toBe(24900);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("the override WINS over the downgraded plan's price", async () => {
    const stripe = stripeWith();
    await runStripeFirstPlanChange(
      { prisma: NO_ADDONS, stripe, logger },
      planChangeArgs({
        tenantId: "t1",
        sub: { ...sub, priceOverrideMonthly: 180 },
        version,
        def: GROWTH,
        proration: "none",
        stopBillingAddons: false,
      }),
      async () => undefined,
    );
    expect(stripe.updateSubscription.mock.calls[0][1].items[0].price_data.unit_amount).toBe(18000);
  });

  it("a tenant without a Stripe subscription runs the write with no Stripe read and no extra query", async () => {
    const stripe = stripeWith();
    const prisma = { tenantAddon: { findMany: jest.fn() } } as any;
    await runStripeFirstPlanChange(
      { prisma, stripe, logger },
      planChangeArgs({
        tenantId: "t1",
        sub: { ...sub, stripeSubId: null },
        version,
        def: GROWTH,
        proration: "none",
        stopBillingAddons: false,
      }),
      async () => undefined,
    );
    expect(stripe.getSubscription).not.toHaveBeenCalled();
    expect(prisma.tenantAddon.findMany).not.toHaveBeenCalled();
  });
});

describe("needsReconcile — SA-733r3 N4 (armed BEFORE the Stripe write, cleared after the local one)", () => {
  const prisma = {
    tenant: { findUnique: jest.fn().mockResolvedValue({ class: "PRODUCTION" }) },
    $transaction: jest.fn(),
  } as any;

  it("the flag + attempt nonce are armed BEFORE subscriptions.update, with the same key the update carries", async () => {
    const stripe = stripeWith();
    const order: string[] = [];
    (armNeedsReconcile as jest.Mock).mockImplementationOnce(async () => {
      order.push("arm");
      return { owned: true };
    });
    stripe.updateSubscription.mockImplementationOnce(async () => {
      order.push("stripe.update");
      return {};
    });

    const push = await pushPlanChange({ stripe, logger, prisma }, args());

    expect(order).toEqual(["arm", "stripe.update"]);
    const armCall = (armNeedsReconcile as jest.Mock).mock.calls[0];
    expect(armCall[1]).toMatchObject({ tenantId: "t1", kind: "plan_change", stripeSubId: "sub_1" });
    expect(armCall[1].key).toBe(push.key);
    expect(armCall[1].nonce).toBe(push.nonce);
    expect(stripe.updateSubscription.mock.calls[0][2]).toEqual({ idempotencyKey: push.key });
    expect(push.reconcile).toEqual({ owned: true }); // the caller clears it after its local write
    expect(clearNeedsReconcile).not.toHaveBeenCalled();
  });

  it("an attempt that cannot arm the flag sends NOTHING to Stripe (fixed copy, 503)", async () => {
    const stripe = stripeWith();
    (armNeedsReconcile as jest.Mock).mockRejectedValueOnce(new Error("db down"));
    await expect(pushPlanChange({ stripe, logger, prisma }, args())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("an update that errored but Stripe did NOT apply: the attempt's flag comes down, the error is the fixed 503", async () => {
    const stripe = stripeWith();
    stripe.updateSubscription.mockRejectedValueOnce(new Error("card_declined internal"));
    await expect(pushPlanChange({ stripe, logger, prisma }, args())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(clearNeedsReconcile).toHaveBeenCalledWith(expect.objectContaining({ prisma }), "t1", {
      owned: true,
    });
  });

  it("an update that errored but Stripe APPLIED it: the flag stays armed for the caller's local write", async () => {
    const stripe = stripeWith();
    stripe.updateSubscription.mockRejectedValueOnce(new Error("timeout after commit"));
    stripe.getSubscription
      .mockResolvedValueOnce({ status: "active", items: { data: [BASE] } }) // the pre-read
      .mockResolvedValueOnce({
        status: "active",
        items: { data: [{ ...BASE, price: { ...BASE.price, unit_amount: 24900 } }] },
      }); // the re-read after the error
    const push = await pushPlanChange({ stripe, logger, prisma }, args());
    expect(push.pushed).toBe(true);
    expect(push.reconcile).toEqual({ owned: true });
    expect(clearNeedsReconcile).not.toHaveBeenCalled();
  });

  it("an update whose outcome cannot be read back: 502 STRIPE_AHEAD and the flag is RAISED (not cleared)", async () => {
    const stripe = stripeWith();
    stripe.updateSubscription.mockRejectedValueOnce(new Error("timeout"));
    stripe.getSubscription
      .mockResolvedValueOnce({ status: "active", items: { data: [BASE] } })
      .mockRejectedValueOnce(new Error("still down"));
    await expect(pushPlanChange({ stripe, logger, prisma }, args())).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(markNeedsReconcile).toHaveBeenCalledWith(
      expect.objectContaining({ prisma }),
      expect.objectContaining({ tenantId: "t1", stripeSubId: "sub_1" }),
    );
    expect(clearNeedsReconcile).not.toHaveBeenCalled();
  });

  describe("the flow around a local write", () => {
    const flowArgs = () =>
      planChangeArgs({
        tenantId: "t1",
        sub: {
          stripeSubId: "sub_1",
          planKey: "SCALE",
          priceOverrideMonthly: null,
          priceOverrideAnnual: null,
          priceOverridePlanKey: null,
        },
        version: { id: "v8", addonSkus: [] },
        def: { planKey: "GROWTH", name: "Growth", monthlyPrice: 249, annualPrice: 2490 },
        proration: "none",
        stopBillingAddons: false,
      });
    const flowPrisma = () =>
      ({
        tenant: { findUnique: jest.fn().mockResolvedValue({ class: "PRODUCTION" }) },
        $transaction: jest.fn(),
        tenantAddon: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
        tenantSubscription: {
          findUnique: jest.fn().mockResolvedValue({ planKey: "SCALE", planVersionId: "v1" }),
        },
        auditLog: { create: jest.fn().mockResolvedValue({}) },
      }) as any;

    it("local write OK -> the flag is cleared AFTER the write, and only the attempt's own ownership is passed", async () => {
      const stripe = stripeWith();
      const order: string[] = [];
      (clearNeedsReconcile as jest.Mock).mockImplementationOnce(async () => {
        order.push("clear");
      });
      await runStripeFirstPlanChange(
        { prisma: flowPrisma(), stripe, logger },
        flowArgs(),
        async () => {
          order.push("local-write");
        },
      );
      expect(order).toEqual(["local-write", "clear"]);
      expect((clearNeedsReconcile as jest.Mock).mock.calls[0][2]).toEqual({ owned: true });
    });

    it("local write FAILS and Stripe is reverted -> cleared (they agree again); the original error surfaces", async () => {
      const stripe = fakeStripeSubscription([{ id: "si_base", price: { ...BASE.price } }]);
      await expect(
        runStripeFirstPlanChange(
          { prisma: flowPrisma(), stripe: stripe as any, logger },
          flowArgs(),
          async () => {
            throw new Error("local CAS 409");
          },
        ),
      ).rejects.toThrow("local CAS 409");
      expect(stripe.amountOf("si_base")).toBe(34900); // reverted
      expect(clearNeedsReconcile).toHaveBeenCalledTimes(1);
      expect(markNeedsReconcile).not.toHaveBeenCalled();
    });

    it("local write FAILS and the revert ALSO fails -> the flag is raised and NOT cleared (502 STRIPE_AHEAD)", async () => {
      const stripe = fakeStripeSubscription([{ id: "si_base", price: { ...BASE.price } }]);
      const forward = stripe.updateSubscription.getMockImplementation()!;
      stripe.updateSubscription
        .mockImplementationOnce(forward) // the forward push applies
        .mockRejectedValueOnce(new Error("revert refused")); // the revert does not
      await expect(
        runStripeFirstPlanChange(
          { prisma: flowPrisma(), stripe: stripe as any, logger },
          flowArgs(),
          async () => {
            throw new Error("local CAS 409");
          },
        ),
      ).rejects.toBeInstanceOf(BadGatewayException);
      expect(markNeedsReconcile).toHaveBeenCalledTimes(1);
      expect(clearNeedsReconcile).not.toHaveBeenCalled();
    });
  });
});

describe("pushPlanChange - W-810 a Checkout-born subscription whose product is inactive", () => {
  it("a plan change prices the new item on the owned rf_plan product and never touches the inactive one", async () => {
    const fake = fakeStripeProducts([{ id: "prod_growth", active: false, name: "Growth" }]);
    const stripe = {
      ...stripeWith(),
      client: { products: fake.products },
      updateSubscription: jest.fn(async (_id: string, params: any) => {
        for (const i of params.items ?? []) fake.assertUsable(i.price_data?.product);
        return {};
      }),
    };

    const push = await pushPlanChange({ stripe, logger, prisma: PROD_PRISMA }, args());

    expect(push.pushed).toBe(true);
    const [, params] = stripe.updateSubscription.mock.calls[0];
    expect(params.items[0].price_data.product).toBe("rf_plan_growth");
    expect(fake.products.update).not.toHaveBeenCalledWith("prod_growth", expect.anything());
  });
});

describe("a non-finite price is refused with its own code, not 'set a custom fee' (review-b N1 on row 280)", () => {
  const flowArgs = (def: Record<string, unknown>, override: unknown = null) =>
    planChangeArgs({
      tenantId: "t1",
      sub: {
        stripeSubId: "sub_1",
        priceOverrideMonthly: override,
        priceOverrideAnnual: null,
        priceOverridePlanKey: null,
      },
      version: { id: "v8", addonSkus: [] },
      def: { planKey: "GROWTH", name: "Growth", ...def },
      proration: "none",
      stopBillingAddons: false,
    });
  const push = (a: ReturnType<typeof flowArgs>) =>
    pushPlanChange(
      { stripe: stripeWith() as any, logger, prisma: PROD_PRISMA },
      args({ price: a.price, priceInvalid: a.priceInvalid }),
    ).catch((e) => e);

  it("planChangeArgs marks an unparseable price, and only that, as invalid", () => {
    expect(flowArgs({ monthlyPrice: "abc" })).toMatchObject({ price: null, priceInvalid: true });
    expect(flowArgs({ monthlyPrice: 249 }, "abc")).toMatchObject({
      price: null,
      priceInvalid: true,
    });
    expect(flowArgs({ monthlyPrice: null })).toMatchObject({ price: null, priceInvalid: false });
    expect(flowArgs({ monthlyPrice: 249 })).toMatchObject({ priceInvalid: false });
  });

  it("the push refuses it as a 400 PLAN_PRICE_INVALID whose copy says what to fix", async () => {
    const err: any = await push(flowArgs({ monthlyPrice: "abc" }));
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse().code).toBe("PLAN_PRICE_INVALID");
    expect(String(err.getResponse().message)).toMatch(/not a valid number/i);
    expect(String(err.getResponse().message)).not.toMatch(/set the tenant's custom monthly fee/i);
  });

  it("a plan with no price at all keeps the 'set a custom fee' advice and carries no code", async () => {
    const err: any = await push(flowArgs({ monthlyPrice: null }));
    expect(err).toBeInstanceOf(BadRequestException);
    expect(String(err.getResponse()?.message ?? err.message)).toMatch(/custom monthly fee/i);
    expect(err.getResponse()?.code).toBeUndefined();
  });
});

// W-1464 R-282 M2: a plan change that pushes a price (or deletes add-on items) changes what the subscription charges.
describe("pushPlanChange - the live-payments wall", () => {
  const prismaOf = (tenantClass: string | null) =>
    ({
      tenant: { findUnique: jest.fn(async () => ({ class: tenantClass })) },
      tenantAddon: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(),
    }) as any;

  it.each(["TEST", "DEMO", "INTERNAL", null])(
    "class %p is refused with the coded 409 before the flag is armed or Stripe is written",
    async (tenantClass) => {
      const stripe = stripeWith();
      (armNeedsReconcile as jest.Mock).mockClear();
      await expect(
        pushPlanChange({ stripe, logger, prisma: prismaOf(tenantClass) }, args()),
      ).rejects.toMatchObject({ status: 409, response: { code: "LIVE_PAYMENTS_OFF" } });
      expect(armNeedsReconcile).not.toHaveBeenCalled();
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
    },
  );

  it("a PRODUCTION business still pushes", async () => {
    const stripe = stripeWith();
    (armNeedsReconcile as jest.Mock).mockResolvedValueOnce({ owned: true });
    const push = await pushPlanChange({ stripe, logger, prisma: prismaOf("PRODUCTION") }, args());
    expect(push.pushed).toBe(true);
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
  });
});

describe("pushPlanChange - no prisma fails closed (W-1464)", () => {
  it("a caller that reaches it without deps.prisma gets the coded 409 and no Stripe write", async () => {
    const stripe = stripeWith();
    await expect(pushPlanChange({ stripe, logger } as any, args())).rejects.toMatchObject({
      status: 409,
      response: { code: "LIVE_PAYMENTS_OFF" },
    });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });
});

describe("pushPlanChange without deps.prisma (SA-1547 L5)", () => {
  it.each(["sk_test_x", "sk_live_x", ""])(
    "returns the coded 409 (never a TypeError) under key %p, and touches no Stripe",
    async (key) => {
      const prev = process.env.STRIPE_SECRET_KEY;
      process.env.STRIPE_SECRET_KEY = key;
      try {
        const stripe = stripeWith();
        await expect(pushPlanChange({ stripe, logger } as any, args())).rejects.toMatchObject({
          status: 409,
          response: { code: "LIVE_PAYMENTS_OFF" },
        });
        expect(stripe.updateSubscription).not.toHaveBeenCalled();
      } finally {
        if (prev === undefined) delete process.env.STRIPE_SECRET_KEY;
        else process.env.STRIPE_SECRET_KEY = prev;
      }
    },
  );
});
