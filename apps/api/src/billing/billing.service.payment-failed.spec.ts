import { BillingService } from "./billing.service";
import { billingSettingsUrl } from "./billing-notification.templates";

/**
 * AUTOPAY-1 PR-D (B881): the off/dark failed-payment email (#2440) sends the admin to RouteFlow's own
 * Settings > Billing, never to a Stripe billing-portal session, and its recipients are `accountAdminsOf`
 * (every ACTIVE, non-deleted TENANT_ADMIN with an email).
 */

const PORTAL = "https://billing.stripe.test/p/session_1";
const SUB = {
  tenantId: "t1",
  stripeSubId: "sub_1",
  stripeCustomerId: "cus_1",
  failedPaymentCount: 0,
  tenant: { id: "t1", slug: "acme", name: "Acme" },
};
const failed = () => ({
  id: "in_1",
  customer: "cus_1",
  parent: { subscription_details: { subscription: "sub_1" } },
});

const admin = (email: string, status = "ACTIVE", tenantId = "t1") => ({
  tenantId,
  role: "TENANT_ADMIN",
  status,
  deletedAt: null,
  email,
  username: email.split("@")[0],
});

/** A users table whose reads honour every `where` key, so a status filter (or its absence) is visible. */
function make(users: ReturnType<typeof admin>[]) {
  const pick = ({ where }: any) =>
    users.filter((u) => Object.entries(where).every(([k, v]) => (u as any)[k] === v));
  const prisma = {
    tenantSubscription: {
      findFirst: jest.fn().mockResolvedValue(SUB),
      update: jest.fn().mockResolvedValue({}),
    },
    user: {
      findFirst: jest.fn(async (a: any) => pick(a)[0] ?? null),
      findMany: jest.fn(async (a: any) => pick(a)),
    },
    emailDelivery: { findMany: jest.fn().mockResolvedValue([]) },
  } as any;
  const email = { send: jest.fn().mockResolvedValue({ delivered: true }) } as any;
  const none = {} as any;
  const svc = new BillingService(prisma, none, email, none, none, none, none, none, none);
  jest.spyOn(svc as any, "syncCoupon").mockResolvedValue(undefined);
  const portal = jest
    .spyOn(svc, "createBillingPortalSession")
    .mockResolvedValue({ portalUrl: PORTAL } as any);
  return { svc, email, portal };
}

describe("B881: the payment-failed email (off / dark)", () => {
  const saved = process.env.BILLING_PAUSE_MODE;
  beforeEach(() => {
    process.env.BILLING_PAUSE_MODE = "dark";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.BILLING_PAUSE_MODE;
    else process.env.BILLING_PAUSE_MODE = saved;
  });

  it("the payment-failed email links to RouteFlow Settings > Billing and holds no Stripe portal URL (B881)", async () => {
    const { svc, email, portal } = make([admin("owner@example.test")]);
    await (svc as any).onPaymentFailed(failed());
    expect(email.send).toHaveBeenCalledTimes(1);
    const mail = email.send.mock.calls[0][0];
    expect(mail.html).not.toContain(PORTAL);
    expect(mail.text).not.toContain(PORTAL);
    expect(portal).not.toHaveBeenCalled();
    expect(billingSettingsUrl()).toMatch(/\/settings\/billing$/);
    expect(mail.html).toContain(billingSettingsUrl());
    expect(mail.text).toContain(billingSettingsUrl());
    expect(mail.text).toContain("Settings > Billing");
    expect(mail.to).toBe("owner@example.test");
  });

  it("a SUSPENDED admin gets no payment-failed email", async () => {
    const only = make([admin("gone@example.test", "SUSPENDED")]);
    await (only.svc as any).onPaymentFailed(failed());
    expect(only.email.send).not.toHaveBeenCalled();
    // with an ACTIVE admin beside it, only the ACTIVE one is mailed
    const both = make([admin("gone@example.test", "SUSPENDED"), admin("owner@example.test")]);
    await (both.svc as any).onPaymentFailed(failed());
    expect(both.email.send.mock.calls.map((c: any[]) => c[0].to)).toEqual(["owner@example.test"]);
  });

  it("PR-D (R-669 LOW): every ACTIVE admin of THIS tenant is mailed, never another tenant's admin", async () => {
    const { svc, email } = make([
      admin("owner@example.test"),
      admin("second@example.test"),
      admin("elsewhere@example.test", "ACTIVE", "t_other"),
    ]);
    await (svc as any).onPaymentFailed(failed());
    expect(email.send.mock.calls.map((c: any[]) => c[0].to).sort()).toEqual([
      "owner@example.test",
      "second@example.test",
    ]);
  });
});
