import { BillingNotificationService } from "./billing-notification.service";
import { feeChangeEmail } from "./fee-change-notice";

/**
 * AUTOPAY-1 PR-A4: when the super admin changes a card payer's fee, the business's admins get one email per change.
 * The words are the owner's (decision :255); the figures are what Stripe bills. Synthetic `acme` data only.
 */
const textOf = (t: { subject: string; text: string }) => `${t.subject}\n${t.text}`;

describe("feeChangeEmail (AUTOPAY-1 PR-A4, the words)", () => {
  const base = { businessName: "Acme Foods", oldAmount: 99, newAmount: 129 };

  it("A4.1 next cycle: changes from $99.00 to $129.00 on the day, charged automatically", () => {
    const t = feeChangeEmail({
      ...base,
      interval: "month",
      prorated: false,
      onDay: "December 15, 2026",
    });
    expect(t.subject).toBe("Your RouteFlow price is changing");
    expect(t.text).toContain(
      "Your monthly price changes from $99.00 to $129.00 on December 15, 2026. Your card is charged the new price automatically.",
    );
    expect(t.text).toContain("RouteFlow changed");
    expect(t.text).toContain("Acme Foods");
  });

  it("A4.2 prorated: changes today, with both figures, and a part-month difference on the next invoice", () => {
    const t = feeChangeEmail({ ...base, interval: "month", prorated: true, onDay: null });
    expect(t.text).toContain("Your monthly price changes today from $99.00 to $129.00.");
    expect(t.text).toContain("Your next invoice includes a part-month difference.");
    expect(t.text).not.toContain("charged the new price automatically");
  });

  it("a yearly interval says yearly price", () => {
    const t = feeChangeEmail({ ...base, interval: "year", prorated: false, onDay: "May 1, 2027" });
    expect(t.text).toContain("Your yearly price changes from $99.00 to $129.00 on May 1, 2027.");
  });

  it("with no day the next-cycle sentence ends from your next bill", () => {
    const t = feeChangeEmail({ ...base, interval: "month", prorated: false, onDay: null });
    expect(t.text).toContain(
      "Your monthly price changes from $99.00 to $129.00 from your next bill.",
    );
  });

  it("W-3090 a coupon counts that day: the price before it, never what the card is charged", () => {
    const t = feeChangeEmail({
      ...base,
      interval: "month",
      prorated: false,
      onDay: "May 1, 2027",
      coupons: 1,
    });
    expect(t.text).toContain(
      "Your monthly price changes from $99.00 to $129.00 on May 1, 2027. That is the price before your coupon.",
    );
    expect(t.text).not.toContain("charged the new price automatically");
  });

  it("W-3090 more than one coupon, or the old price not known: the new price alone", () => {
    const month = { ...base, interval: "month" as const, oldAmount: null, coupons: 2 };
    expect(feeChangeEmail({ ...month, prorated: false, onDay: "May 1, 2027" }).text).toContain(
      "Your monthly price changes to $129.00 on May 1, 2027. That is the price before your coupons.",
    );
    expect(feeChangeEmail({ ...month, prorated: true, onDay: null }).text).toContain(
      "Your monthly price is now $129.00. That is the price before your coupons.",
    );
  });

  it("every figure is escaped into the html, never raw", () => {
    const t = feeChangeEmail({
      ...base,
      businessName: "Acme <Foods>",
      interval: "month",
      prorated: false,
      onDay: null,
    });
    expect(t.html).not.toContain("<Foods>");
  });
});

function makeService(o: { admins?: { email: string; username: string | null }[] } = {}) {
  const seen = new Set<string>();
  const create = jest.fn(async ({ data }: any) => {
    const k = `${data.tenantId}/${data.milestone}/${data.key}`;
    if (seen.has(k)) throw Object.assign(new Error("duplicate key"), { code: "P2002" });
    seen.add(k);
    return {};
  });
  const prisma = {
    billingNotificationLog: {
      create,
      delete: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn(),
    },
    user: {
      findMany: jest.fn().mockResolvedValue(
        o.admins ?? [
          { email: "owner@acme.test", username: "Jamie" },
          { email: "billing@acme.test", username: "Sam" },
        ],
      ),
    },
    tenant: { findUnique: jest.fn().mockResolvedValue({ name: "Acme Foods", slug: "acme" }) },
    tenantSubscription: { findUnique: jest.fn().mockResolvedValue(null) },
    tenantConfig: {
      findUnique: jest.fn().mockResolvedValue({ timezone: "America/Los_Angeles" }),
    },
  } as any;
  const sendPlatform = jest.fn().mockResolvedValue({ delivered: true, transport: "resend" });
  return {
    svc: new BillingNotificationService(prisma, { sendPlatform } as any),
    create,
    sendPlatform,
  };
}

describe("BillingNotificationService.notifyFeeChanged (AUTOPAY-1 PR-A4)", () => {
  const VERSION = new Date("2026-11-30T09:00:00.000Z");
  const facts = {
    version: VERSION,
    oldAmount: 99,
    newAmount: 129,
    interval: "month" as const,
    prorated: false,
    // 06:00 UTC on the 15th is still the 14th in Los Angeles: the day is the business's own
    onDay: new Date("2026-12-15T06:00:00.000Z"),
  };

  it("A4.1 one email per admin, the day in the business's zone, claimed as FEE_CHANGED on version:cents", async () => {
    const { svc, sendPlatform, create } = makeService();
    const res = await (svc as any).notifyFeeChanged("t1", facts);
    expect(res).toEqual({ status: "sent", recipients: 2 });
    expect(sendPlatform).toHaveBeenCalledTimes(2);
    expect(sendPlatform.mock.calls.map((c: any[]) => c[0].to).sort()).toEqual([
      "billing@acme.test",
      "owner@acme.test",
    ]);
    expect(textOf(sendPlatform.mock.calls[0][0])).toContain(
      "changes from $99.00 to $129.00 on December 14, 2026.",
    );
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "t1",
        milestone: "FEE_CHANGED",
        key: `${VERSION.toISOString()}:12900`,
      }),
    });
  });

  it("A4.8 a double submit (same version, same amount) sends once; a new amount is a new email", async () => {
    const { svc, sendPlatform } = makeService({
      admins: [{ email: "owner@acme.test", username: "Jamie" }],
    });
    await (svc as any).notifyFeeChanged("t1", facts);
    const again = await (svc as any).notifyFeeChanged("t1", facts);
    expect(again).toEqual({ status: "skipped", recipients: 0 });
    expect(sendPlatform).toHaveBeenCalledTimes(1);
    await (svc as any).notifyFeeChanged("t1", { ...facts, newAmount: 139 });
    expect(sendPlatform).toHaveBeenCalledTimes(2);
  });

  it("no admin to tell: no_recipients", async () => {
    const { svc, sendPlatform } = makeService({ admins: [] });
    expect(await (svc as any).notifyFeeChanged("t1", facts)).toEqual({
      status: "no_recipients",
      recipients: 0,
    });
    expect(sendPlatform).not.toHaveBeenCalled();
  });
});
