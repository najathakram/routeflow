import { BillingNotificationService } from "./billing-notification.service";
import { billingSettingsUrl } from "./billing-notification.templates";

/**
 * PR-N (card autopay): RouteFlow itself emails a tenant's admins when the in-app catch-up is due ("pay") or a card is
 * needed ("add your card"), once per due period, through the same claim log every billing email uses
 * (BillingNotificationLog, unique (tenantId, milestone, key)). The link is the in-app Billing page, never a Stripe URL:
 * the admin pays from the banner, which re-reads the planner (an emailed link could not go stale terms-wise).
 */

/** The real (tenantId, milestone, key) unique constraint: a repeat create() throws P2002 like Postgres. */
function realUniqueConstraintImpl() {
  const seen = new Set<string>();
  return async (args: { data: { tenantId: string; milestone: string; key: string } }) => {
    const k = `${args.data.tenantId}/${args.data.milestone}/${args.data.key}`;
    if (seen.has(k)) {
      const err: any = new Error("duplicate key");
      err.code = "P2002";
      throw err;
    }
    seen.add(k);
    return {};
  };
}

function makeService(
  o: {
    admins?: { email: string; username: string | null }[];
    businessName?: string;
    sendPlatformImpl?: (...args: any[]) => Promise<any>;
  } = {},
) {
  const create = jest.fn(realUniqueConstraintImpl());
  const del = jest.fn().mockResolvedValue({});
  const prisma = {
    billingNotificationLog: { create, delete: del },
    user: {
      findMany: jest.fn().mockResolvedValue(
        o.admins ?? [
          { email: "owner@acme.test", username: "Jamie" },
          { email: "second-admin@acme.test", username: null },
        ],
      ),
    },
    tenant: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ name: o.businessName ?? "Acme Retail", slug: "qa-acme" }),
    },
    tenantConfig: { findUnique: jest.fn().mockResolvedValue({ timezone: "America/Chicago" }) },
  } as any;
  const sendPlatform = o.sendPlatformImpl
    ? jest.fn(o.sendPlatformImpl)
    : jest.fn().mockResolvedValue({ delivered: true, transport: "resend" });
  const svc = new BillingNotificationService(prisma, { sendPlatform } as any);
  return { svc, prisma, create, del, sendPlatform };
}

/** The reminder `PaymentDueService.reminder` returns for the December case (payment-due.reminder.spec.ts). */
const PAY_DEC = {
  kind: "pay" as const,
  amountCents: 31000,
  periodLabel: "December 2026",
  periodStart: "2026-12-01T12:00:00.000Z",
  pastDue: true,
  payBy: "2026-12-29T12:00:00.000Z",
};
/** Past D: two months, a new pay-by. */
const PAY_TWO_MONTHS = {
  ...PAY_DEC,
  amountCents: 62000,
  periodLabel: "December 2026 to January 2027",
  payBy: "2027-01-29T12:00:00.000Z",
};
const CARD_DEC = {
  kind: "card" as const,
  cardBy: "2026-12-29T12:00:00.000Z",
  chargeStartsOn: "2027-01-01T12:00:00.000Z",
};

/** The method this PR adds, typed loosely so the red is a behavior failure, not a compile error. */
const notify = (svc: BillingNotificationService, reminder: unknown) =>
  (
    svc as unknown as { notifyPaymentDue: (t: string, r: unknown) => Promise<{ status: string }> }
  ).notifyPaymentDue("t1", reminder);

const sent = (sendPlatform: jest.Mock) =>
  sendPlatform.mock.calls.map(
    (c) =>
      c[0] as { to: string; subject: string; html: string; text: string; tenantId: string | null },
  );

describe("PR-N: the pay email (December case)", () => {
  it("REG-PRN-7 every active admin gets it, through the platform sender with the tenant id (the test-business mail wall applies)", async () => {
    const { svc, sendPlatform } = makeService();
    const res = await notify(svc, PAY_DEC);
    expect(res.status).toBe("sent");
    expect(sent(sendPlatform).map((m) => m.to)).toEqual([
      "owner@acme.test",
      "second-admin@acme.test",
    ]);
    for (const m of sent(sendPlatform)) expect(m.tenantId).toBe("t1");
  });

  it("REG-PRN-8 says the amount, the period and 'by Dec 29' in the tenant's zone", async () => {
    const { svc, sendPlatform } = makeService();
    await notify(svc, PAY_DEC);
    const [m] = sent(sendPlatform);
    for (const body of [m.text, m.html]) {
      expect(body).toContain("$310.00");
      expect(body).toContain("December 2026");
      expect(body).toMatch(/by Dec 29, 2026/);
    }
  });

  it("REG-PRN-9 links to the in-app Billing page, never to Stripe", async () => {
    const { svc, sendPlatform } = makeService();
    await notify(svc, PAY_DEC);
    const [m] = sent(sendPlatform);
    expect(m.text).toContain(billingSettingsUrl());
    expect(m.html).toContain(billingSettingsUrl());
    expect(billingSettingsUrl()).toMatch(/\/settings\/billing$/);
    for (const body of [m.text, m.html]) expect(body.toLowerCase()).not.toContain("stripe");
  });

  it("REG-PRN-10 the business name is escaped in the HTML", async () => {
    const { svc, sendPlatform } = makeService({ businessName: "<b>Acme & Co</b>" });
    await notify(svc, PAY_DEC);
    const [m] = sent(sendPlatform);
    expect(m.html).not.toContain("<b>Acme & Co</b>");
    expect(m.html).toContain("&lt;b&gt;Acme &amp; Co&lt;/b&gt;");
  });
});

describe("PR-N: the add-your-card email", () => {
  it("REG-PRN-11 says add the card by Dec 29 and that nothing is charged until Jan 1", async () => {
    const { svc, sendPlatform } = makeService();
    const res = await notify(svc, CARD_DEC);
    expect(res.status).toBe("sent");
    const [m] = sent(sendPlatform);
    for (const body of [m.text, m.html]) {
      expect(body).toMatch(/by Dec 29, 2026/);
      expect(body).toMatch(/Jan 1, 2027/);
      expect(body.toLowerCase()).not.toContain("stripe");
    }
    expect(m.text).toContain(billingSettingsUrl());
  });
});

describe("PR-N: once per due period", () => {
  it("REG-PRN-12 the same reminder twice (the next hourly tick) sends once", async () => {
    const { svc, sendPlatform } = makeService({
      admins: [{ email: "owner@acme.test", username: "Jamie" }],
    });
    expect((await notify(svc, PAY_DEC)).status).toBe("sent");
    expect((await notify(svc, PAY_DEC)).status).toBe("skipped");
    expect(sendPlatform).toHaveBeenCalledTimes(1);
  });

  it("REG-PRN-13 past D the terms change (two months, a new pay-by): a new email", async () => {
    const { svc, sendPlatform } = makeService({
      admins: [{ email: "owner@acme.test", username: "Jamie" }],
    });
    await notify(svc, PAY_DEC);
    expect((await notify(svc, PAY_TWO_MONTHS)).status).toBe("sent");
    expect(sendPlatform).toHaveBeenCalledTimes(2);
    expect(sent(sendPlatform)[1].text).toContain("$620.00");
  });

  it("REG-PRN-14 a pay email and a card email never share a claim", async () => {
    const { svc, create } = makeService();
    await notify(svc, PAY_DEC);
    await notify(svc, CARD_DEC);
    const claims = create.mock.calls.map((c) => c[0].data as { milestone: string; key: string });
    expect(new Set(claims.map((c) => `${c.milestone}/${c.key}`)).size).toBe(2);
  });

  it("REG-PRN-15 a failed delivery releases the claim so the next tick retries (L-401: a claim means delivered)", async () => {
    const { svc, del } = makeService({
      sendPlatformImpl: async () => ({ delivered: false, transport: "none" }),
    });
    expect((await notify(svc, PAY_DEC)).status).toBe("failed");
    expect(del).toHaveBeenCalledTimes(1);
  });
});

describe("PR-N: who hears about it", () => {
  it("REG-PRN-16 only the tenant's ACTIVE admins: no customer (walk-in or any other) is ever read or emailed", async () => {
    const { svc, prisma, sendPlatform } = makeService();
    await notify(svc, PAY_DEC);
    const where = prisma.user.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ tenantId: "t1", role: "TENANT_ADMIN", status: "ACTIVE" });
    expect(prisma.customer).toBeUndefined();
    expect(sendPlatform).toHaveBeenCalledTimes(2);
  });

  it("REG-PRN-17 no admins: nothing is sent and the claim is released for a later-added admin", async () => {
    const { svc, del, sendPlatform } = makeService({ admins: [] });
    expect((await notify(svc, PAY_DEC)).status).toBe("no_recipients");
    expect(sendPlatform).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledTimes(1);
  });
});
