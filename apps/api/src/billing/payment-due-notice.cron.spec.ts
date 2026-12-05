// `@LeaderCron` takes a Postgres advisory lock; there is no database here, so the lock is a pass-through.
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: jest.fn(async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { Logger } from "@nestjs/common";
import { readFileSync } from "fs";
import { join } from "path";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { DEC_9, noticeFacts, noticeHarness, planSub } from "../testing/payment-notice-harness";
import { PaymentDueNoticeCron } from "./payment-due-notice.cron";

/** AUTOPAY-1 PR-N1: the hourly "pay / add your card" email, one per tenant, stage, anchor and amount. */
describe("PR-N1 the notice cron", () => {
  it("is a leader-only cron named billing.paymentDueNotice, registered, with no claim path of its own", () => {
    const src = readFileSync(join(__dirname, "payment-due-notice.cron.ts"), "utf8");
    expect(src).toMatch(
      /@LeaderCron\("10 \* \* \* \*", "billing\.paymentDueNotice"\)\s*\n\s*async run\(/,
    );
    expect(src).not.toMatch(/@Cron\(/);
    expect(src).not.toMatch(/billingNotificationLog/);
    expect(readFileSync(join(__dirname, "billing.module.ts"), "utf8")).toMatch(
      /\bPaymentDueNoticeCron,/,
    );
  });

  it("N1.2 two runs and two replicas send one email per tenant, stage, anchor and amount", async () => {
    const h = noticeHarness();
    const replica = new PaymentDueNoticeCron(
      h.prisma,
      { noticeFacts: async () => noticeFacts() } as any,
      (h.cron as any).notifications,
      h.subscriptions as any,
      h.activeNoCard as any,
      h.ownerAlerts as any,
    );
    await Promise.all([h.cron.runAt(DEC_9), replica.runAt(DEC_9)]);
    await h.cron.runAt(new Date(+DEC_9 + 3600_000));
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
    expect([...h.claims]).toEqual(["t1|PAYMENT_NOTICE:due|2027-01-01T12:00:00.000Z:9900"]);
  });

  it("N1.3 a re-plan (anchor Jan 1 to Feb 1, 9900 to 19800) sends exactly one new notice with the new amount and date", async () => {
    let f = noticeFacts();
    const h = noticeHarness({ facts: () => f });
    await h.cron.runAt(DEC_9);
    f = noticeFacts({
      view: { amountCents: 19800, periodLabel: "December 2026 to January 2027" },
      anchorAt: new Date("2027-02-01T12:00:00Z"),
      termsHoldUntil: new Date("2027-01-29T12:00:00Z"),
    });
    const later = new Date("2026-12-30T10:00:00Z");
    await h.cron.runAt(later);
    await h.cron.runAt(new Date(+later + 3600_000));
    expect(h.sendPlatform).toHaveBeenCalledTimes(2);
    expect(h.sent()[1].text).toContain("$198.00");
    expect(h.sent()[1].text).toContain("January 29, 2027");
  });

  it("N1.4 TEST-class business: 0 sends", async () => {
    const h = noticeHarness({ tenants: [{ id: "t-test", class: "TEST" }] });
    await h.cron.runAt(DEC_9);
    // PR-N2 widens the walk to TRIAL and READ_ONLY (the trial_ended stage only); the class rule is unchanged
    expect(h.prisma.tenant.findMany.mock.calls[0][0].where).toMatchObject({
      class: "PRODUCTION",
      status: { in: ["ACTIVE", "TRIAL", "READ_ONLY"] },
      deletedAt: null,
    });
    expect(h.sendPlatform).not.toHaveBeenCalled();
  });

  it("N1.5 recipients are TENANT_ADMIN only: no customer (walk-in or any other) is read", async () => {
    const h = noticeHarness({
      admins: [
        { email: "owner@acme.test", username: "Jamie" },
        { email: "second@acme.test", username: null },
      ],
    });
    await h.cron.runAt(DEC_9);
    expect(h.prisma.user.findMany.mock.calls[0][0].where).toMatchObject({
      tenantId: "t1",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
    });
    expect(h.prisma.customer).toBeUndefined();
    expect(h.sent().map((m) => [m.to, m.tenantId])).toEqual([
      ["owner@acme.test", "t1"],
      ["second@acme.test", "t1"],
    ]);
  });

  it("N1.6 an open session (a held catch-up claim) sends nothing", async () => {
    const h = noticeHarness({ facts: () => noticeFacts({ claimHeld: true }) });
    await h.cron.runAt(DEC_9);
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(h.claims.size).toBe(0);
  });

  it("N1.9 an OPEN RouteFlow invoice holds the notice: 0 sends, a recorded hold, no claim row; it goes once cleared", async () => {
    let open = 1;
    const h = noticeHarness({ facts: () => noticeFacts({ openRfInvoiceCount: open }) });
    const run = await h.cron.runAt(DEC_9);
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(h.prisma.billingNotificationLog.create).not.toHaveBeenCalled();
    expect(run).toMatchObject({ held: 1, sent: {} });
    open = 0;
    await h.cron.runAt(new Date(+DEC_9 + 3600_000));
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
  });

  it("I.5 after PR-I, a prompted business whose only OPEN invoice is superseded at settle gets the card notice and no reminder", async () => {
    // the reminder half is I.3 (runRemind yields to this prompt); here: the hold counts only invoices settle keeps
    const only = noticeHarness({
      facts: () => noticeFacts({ openRfInvoiceCount: 1, supersededOpenCount: 1 }),
    });
    expect(await only.cron.runAt(DEC_9)).toMatchObject({ held: 0 });
    expect(only.sendPlatform).toHaveBeenCalledTimes(1);
    // an OPEN invoice settle would NOT void still holds it (N1.9)
    const kept = noticeHarness({
      facts: () => noticeFacts({ openRfInvoiceCount: 2, supersededOpenCount: 1 }),
    });
    expect(await kept.cron.runAt(DEC_9)).toMatchObject({ held: 1, sent: {} });
    expect(kept.sendPlatform).not.toHaveBeenCalled();
  });

  it("I.5 (R-607 LOW): the held log line names the kept OPEN invoice ids, not the superseded ones", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      const kept = noticeHarness({
        facts: () =>
          noticeFacts({
            openRfInvoiceCount: 2,
            supersededOpenCount: 1,
            supersededOpenIds: ["rf-void"],
          }),
      });
      kept.prisma.rfInvoice = {
        findMany: jest.fn(async () => [{ id: "rf-kept" }, { id: "rf-void" }]),
      };
      expect(await kept.cron.runAt(DEC_9)).toMatchObject({ held: 1 });
      expect(kept.prisma.rfInvoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { tenantId: "t1", status: "OPEN" } }),
      );
      const held = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("held"));
      expect(held).toHaveLength(1);
      expect(held[0]).toContain("rf-kept");
      expect(held[0]).not.toContain("rf-void");
    } finally {
      warn.mockRestore();
    }
  });

  it("N1.12 each send writes the claim and a payment-notice.sent audit row; a failed or empty send writes neither (L-401)", async () => {
    const h = noticeHarness();
    await h.cron.runAt(DEC_9);
    expect(h.claims.size).toBe(1);
    expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t1",
      action: AUDIT_ACTIONS.PAYMENT_NOTICE_SENT,
      meta: {
        stage: "due",
        reminder: false,
        anchorAt: "2027-01-01T12:00:00.000Z",
        amountCents: 9900,
        recipients: 1,
      },
    });
    expect(AUDIT_ACTIONS.PAYMENT_NOTICE_SENT).toBe("payment-notice.sent");

    for (const o of [{ delivered: false }, { admins: [] }]) {
      const fail = noticeHarness(o);
      expect(await fail.cron.runAt(DEC_9)).toMatchObject({ failed: 1, sent: {} });
      expect(fail.claims.size).toBe(0);
      expect(fail.prisma.auditLog.create).not.toHaveBeenCalled();
    }
  });

  it("R-596 F2/F5 a crash between the claim and the send releases the claim: no audit, and the next run sends once", async () => {
    const h = noticeHarness();
    h.sendPlatform.mockRejectedValueOnce(new Error("mail provider down"));
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ failed: 1, sent: {} });
    expect(h.claims.size).toBe(0);
    expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ failed: 0, sent: { due: 1 } });
    await h.cron.runAt(DEC_9);
    expect(h.sendPlatform).toHaveBeenCalledTimes(2);
  });

  it("one tenant failing never stops the next", async () => {
    const h = noticeHarness({
      tenants: [{ id: "a" }, { id: "b" }],
      facts: (id) => {
        if (id === "a") throw new Error("planner down");
        return noticeFacts();
      },
    });
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ failed: 1, sent: { due: 1 } });
  });
});

/**
 * AUTOPAY-1 PR-N2: the plan stages, read from the subscription view's own Pay now verdict (`selfPay`) when the business
 * has no catch-up notice. Tier B only: nothing sends while `billing.paymentNotices` is off.
 */
describe("PR-N2 the trial_ended and no_card stages", () => {
  const TRIAL_END = new Date("2026-12-01T15:00:00Z");
  const trialEnded = () =>
    planSub({
      status: "TRIAL",
      trialEndsAt: TRIAL_END,
      selfPay: { eligible: true, reason: "trial_expired", monthly: 99 },
    });
  const noCard = (monthly = 99) =>
    planSub({ selfPay: { eligible: true, reason: "active_no_card", monthly } });

  it("N2.1 trial ended, no card: one email keyed by trialEndsAt", async () => {
    const trialRow = { id: "t1", status: "TRIAL", trialEndsAt: TRIAL_END };
    const h = noticeHarness({
      tenants: [trialRow],
      facts: () => null,
      subscription: trialEnded,
      switchValue: "on",
    });
    const run = await h.cron.runAt(DEC_9);
    await h.cron.runAt(new Date(+DEC_9 + 3600_000));
    expect(run).toMatchObject({ sent: { trial_ended: 1 } });
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
    expect([...h.claims]).toEqual([`t1|PAYMENT_NOTICE:trial_ended|${TRIAL_END.toISOString()}`]);
    const text = h.sent()[0].text;
    expect(text).toContain("Your trial has ended");
    expect(text).toContain("to keep going. Then $99.00 on the 1st of each month.");
    expect(h.prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      action: AUDIT_ACTIONS.PAYMENT_NOTICE_SENT,
      meta: { stage: "trial_ended", trialEndsAt: TRIAL_END.toISOString(), recipients: 1 },
    });
    // the catch-up is never asked for a trial: the plan stage alone reads it
    expect(h.cron["paymentDue"].noticeFacts).not.toHaveBeenCalled();

    // a trial lock (READ_ONLY trial_expired) is the same stage; a lock for anything else is never read
    const locked = noticeHarness({
      tenants: [
        { id: "t1", status: "READ_ONLY", readOnlyReason: "trial_expired", trialEndsAt: TRIAL_END },
        { id: "t2", status: "READ_ONLY", readOnlyReason: "payment_overdue" },
      ],
      facts: () => null,
      subscription: () => ({ ...trialEnded(), status: "READ_ONLY" }),
      switchValue: "on",
    });
    expect(await locked.cron.runAt(DEC_9)).toMatchObject({ sent: { trial_ended: 1 } });
    expect(locked.subscriptions.getSubscription.mock.calls.map((c) => c[0])).toEqual(["t1"]);
  });

  it("N2.2 ACTIVE no card, eligible: one email with selfPay.monthly; a fee change re-keys", async () => {
    let monthly = 99;
    const h = noticeHarness({
      facts: () => null,
      subscription: () => noCard(monthly),
      switchValue: "on",
    });
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: { no_card: 1 } });
    await h.cron.runAt(new Date(+DEC_9 + 3600_000));
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
    expect(h.sent()[0].text).toContain("Your Growth plan has no card on file");
    expect(h.sent()[0].text).toContain("Then we charge $99.00 on the 1st of each month.");
    monthly = 149;
    await h.cron.runAt(new Date(+DEC_9 + 7200_000));
    expect(h.sendPlatform).toHaveBeenCalledTimes(2);
    expect(h.sent()[1].text).toContain("$149.00");
    expect([...h.claims].sort()).toEqual([
      "t1|PAYMENT_NOTICE:no_card|14900",
      "t1|PAYMENT_NOTICE:no_card|9900",
    ]);
    // a live Stripe subscription is skipped before the view is read (no Stripe call per business per hour)
    const live = noticeHarness({
      facts: () => null,
      subscription: () => noCard(),
      switchValue: "on",
      stripeSubId: "sub_live",
    });
    expect(await live.cron.runAt(DEC_9)).toMatchObject({ sent: {}, wouldSend: {} });
    expect(live.subscriptions.getSubscription).not.toHaveBeenCalled();
    // A1's switch off: an ACTIVE business cannot pay now, so its view is never read
    const dark = noticeHarness({
      facts: () => null,
      subscription: () => noCard(),
      switchValue: "on",
      activeNoCard: false,
    });
    expect(await dark.cron.runAt(DEC_9)).toMatchObject({ sent: {}, wouldSend: {} });
    expect(dark.subscriptions.getSubscription).not.toHaveBeenCalled();
  });

  it("N2.3 a TRIAL with days left: 0 sends", async () => {
    const h = noticeHarness({
      facts: () => null,
      subscription: () =>
        planSub({
          status: "TRIAL",
          trialEndsAt: new Date("2026-12-20T15:00:00Z"),
          selfPay: { eligible: false, reason: "trial_active", monthly: 99 },
        }),
      switchValue: "on",
    });
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: {}, wouldSend: {} });
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(h.claims.size).toBe(0);
  });

  it("N2.4 both stages send nothing while the switch is off", async () => {
    const cases = [
      {
        tenants: [{ id: "t1", status: "TRIAL", trialEndsAt: TRIAL_END }],
        subscription: trialEnded,
      },
      { tenants: [{ id: "t1" }], subscription: () => noCard() },
    ];
    for (const { tenants, subscription } of cases) {
      // Tier A (an owner-approved billing start) is the catch-up's audience only: it never opens a plan stage
      const h = noticeHarness({ tenants, facts: () => null, subscription });
      const run = await h.cron.runAt(DEC_9);
      expect(h.sendPlatform).not.toHaveBeenCalled();
      expect(h.claims.size).toBe(0);
      expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
      expect(Object.values(run.wouldSend)).toEqual([1]);
    }
  });

  it("a catch-up business never falls through to the plan stages (held claim, or past its hold date)", async () => {
    for (const facts of [
      noticeFacts({ claimHeld: true }),
      noticeFacts({ termsHoldUntil: new Date("2026-12-01T00:00:00Z") }),
    ]) {
      const h = noticeHarness({
        facts: () => facts,
        subscription: () => noCard(),
        switchValue: "on",
      });
      expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: {}, wouldSend: {} });
      expect(h.subscriptions.getSubscription).not.toHaveBeenCalled();
      expect(h.sendPlatform).not.toHaveBeenCalled();
    }
  });

  it("a view that cannot be read is counted unreadable, not failed, and the next business still runs", async () => {
    const h = noticeHarness({
      tenants: [{ id: "a" }, { id: "b" }],
      facts: () => null,
      subscription: (id) => {
        if (id === "a") throw new Error("catalog down");
        return noCard();
      },
      switchValue: "on",
    });
    expect(await h.cron.runAt(DEC_9)).toMatchObject({
      unreadable: 1,
      failed: 0,
      sent: { no_card: 1 },
    });
    expect([...h.claims]).toEqual(["b|PAYMENT_NOTICE:no_card|9900"]); // none for "a"
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
  });

  it("an eligible trial with no end date is counted unreadable: no claim, no send (never a null key)", async () => {
    const h = noticeHarness({
      tenants: [{ id: "t1", status: "READ_ONLY", readOnlyReason: "trial_expired" }],
      facts: () => null,
      subscription: () => ({ ...trialEnded(), status: "READ_ONLY", trialEndsAt: null }),
      switchValue: "on",
    });
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ unreadable: 1, sent: {}, wouldSend: {} });
    expect(h.claims.size).toBe(0);
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it("a self-cancelled trial lock with no end date is skipped before the read: unreadable 0, no claim, no send", async () => {
    const h = noticeHarness({
      tenants: [{ id: "t1", status: "READ_ONLY", readOnlyReason: "trial_cancelled" }],
      facts: () => null,
      subscription: () => ({ ...trialEnded(), status: "READ_ONLY", trialEndsAt: null }),
      switchValue: "on",
    });
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ unreadable: 0, sent: {}, wouldSend: {} });
    expect(h.claims.size).toBe(0);
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(h.subscriptions.getSubscription).not.toHaveBeenCalled();
  });

  it("N1 is gated on ACTIVE: a TRIAL or READ_ONLY business never gets a due or card-needed email", async () => {
    const h = noticeHarness({
      tenants: [
        { id: "t1", status: "TRIAL", trialEndsAt: new Date("2026-12-20T00:00:00Z") },
        { id: "t2", status: "READ_ONLY", readOnlyReason: "payment_overdue" },
      ],
      facts: () => noticeFacts(), // a due catch-up, were it asked
      switchValue: "on",
    });
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: {}, wouldSend: {} });
    expect(h.cron["paymentDue"].noticeFacts).not.toHaveBeenCalled();
    expect(h.sendPlatform).not.toHaveBeenCalled();
  });
});

describe("#4963 follow-up: the trial-lock walk reads only what it must", () => {
  const TRIAL_END = new Date("2026-12-01T15:00:00Z");
  const trialEnded = () =>
    planSub({
      status: "TRIAL",
      trialEndsAt: TRIAL_END,
      selfPay: { eligible: true, reason: "trial_expired", monthly: 99 },
    });
  const HOUR = 3600_000;

  it("M2 a business whose trial_ended notice already went out is never read again (TRIAL and trial lock)", async () => {
    const h = noticeHarness({
      tenants: [
        { id: "t1", status: "TRIAL", trialEndsAt: TRIAL_END },
        { id: "t2", status: "READ_ONLY", readOnlyReason: "trial_expired", trialEndsAt: TRIAL_END },
      ],
      facts: () => null,
      subscription: (id) => ({ ...trialEnded(), status: id === "t1" ? "TRIAL" : "READ_ONLY" }),
      switchValue: "on",
    });
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: { trial_ended: 2 } });
    expect(h.subscriptions.getSubscription).toHaveBeenCalledTimes(2);
    // the next two hours: the claim answers first, so no view (no Stripe read) and no second send
    await h.cron.runAt(new Date(+DEC_9 + HOUR));
    await h.cron.runAt(new Date(+DEC_9 + 2 * HOUR));
    expect(h.subscriptions.getSubscription).toHaveBeenCalledTimes(2);
    expect(h.sendPlatform).toHaveBeenCalledTimes(2);
  });

  it("M2 control: with no claim yet (switch off, nothing sent) the view is still read every hour", async () => {
    const h = noticeHarness({
      tenants: [{ id: "t1", status: "TRIAL", trialEndsAt: TRIAL_END }],
      facts: () => null,
      subscription: trialEnded,
      switchValue: "off",
    });
    await h.cron.runAt(DEC_9);
    await h.cron.runAt(new Date(+DEC_9 + HOUR));
    expect(h.subscriptions.getSubscription).toHaveBeenCalledTimes(2);
  });

  it("M3 a card payer, a bank-transfer payer (both stages) and a non-trial READ_ONLY lock never reach the subscription read", async () => {
    const h = noticeHarness({
      tenants: [
        { id: "card", status: "TRIAL", trialEndsAt: TRIAL_END },
        {
          id: "transfer",
          status: "READ_ONLY",
          readOnlyReason: "trial_expired",
          trialEndsAt: TRIAL_END,
        },
        { id: "overdue", status: "READ_ONLY", readOnlyReason: "payment_overdue" },
        { id: "cancelled", status: "READ_ONLY", readOnlyReason: "subscription_cancelled" },
        // the no_card stage (ACTIVE, A1's switch on by default): a card payer and a transfer payer
        { id: "card-active", status: "ACTIVE" },
        { id: "transfer-active", status: "ACTIVE" },
      ],
      facts: () => null,
      subRow: (id) =>
        id.startsWith("card")
          ? { stripeSubId: "sub_test_1", externalPayment: false }
          : id.startsWith("transfer")
            ? { stripeSubId: null, externalPayment: true }
            : { stripeSubId: null, externalPayment: false },
      subscription: trialEnded,
      switchValue: "on",
    });
    await h.cron.runAt(DEC_9);
    expect(h.subscriptions.getSubscription).toHaveBeenCalledTimes(0);
    expect(h.sendPlatform).not.toHaveBeenCalled();
  });

  describe("M4 the daily unreadable digest (06 UTC, one alert, no business ids)", () => {
    const AT_06 = new Date("2026-12-09T06:10:00Z");
    const AT_07 = new Date("2026-12-09T07:10:00Z");
    const unreadable = (readable = false) =>
      noticeHarness({
        tenants: [{ id: "tenant-unreadable-x1", status: "TRIAL", trialEndsAt: TRIAL_END }],
        facts: () => null,
        subscription: () => {
          if (!readable) throw new Error("catalog down");
          return planSub(); // readable, no plan stage
        },
        switchValue: "on",
      });
    it("unreadable > 0 at 06: ONE owner alert with the count and the stage, and no business id in it", async () => {
      const h = unreadable();
      expect(await h.cron.runAt(AT_06)).toMatchObject({ unreadable: 1 });
      expect(h.ownerAlerts.trialLockUnreadable).toHaveBeenCalledTimes(1);
      expect(h.ownerAlerts.trialLockUnreadable).toHaveBeenCalledWith(1, { trial_ended: 1 });
      expect(JSON.stringify(h.ownerAlerts.trialLockUnreadable.mock.calls)).not.toContain(
        "tenant-unreadable-x1",
      );
    });

    it("the same at 07: 0 alerts", async () => {
      const h = unreadable();
      expect(await h.cron.runAt(AT_07)).toMatchObject({ unreadable: 1 });
      expect(h.ownerAlerts.trialLockUnreadable).not.toHaveBeenCalled();
    });

    it("unreadable = 0 at 06: 0 alerts", async () => {
      const h = unreadable(true);
      expect(await h.cron.runAt(AT_06)).toMatchObject({ unreadable: 0 });
      expect(h.ownerAlerts.trialLockUnreadable).not.toHaveBeenCalled();
    });
  });

  const PAUSE_CLAIM = (id: string, end: Date) =>
    `${id}|AUTO_LOCK_PAUSED:trial_cancelled|${end.toISOString()}`;
  const noticeClaims = (h: ReturnType<typeof noticeHarness>) =>
    [...h.claims].filter((c) => c.includes("PAYMENT_NOTICE"));

  it("N2.5 a self-cancelled trial (its own lock, or a TRIAL with the pause claim for its trial end) gets no email, no claim and no view read", async () => {
    const h = noticeHarness({
      tenants: [
        {
          id: "locked",
          status: "READ_ONLY",
          readOnlyReason: "trial_cancelled",
          trialEndsAt: TRIAL_END,
        },
        { id: "paused", status: "TRIAL", trialEndsAt: TRIAL_END },
      ],
      facts: () => null,
      subscription: trialEnded,
      switchValue: "on",
    });
    h.claims.add(PAUSE_CLAIM("paused", TRIAL_END));
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: {}, wouldSend: {}, unreadable: 0 });
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(noticeClaims(h)).toEqual([]);
    expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
    expect(h.subscriptions.getSubscription).not.toHaveBeenCalled();
  });

  it("GUARD a TRIAL past its end with no pause claim for that trial end still gets 1 email", async () => {
    const h = noticeHarness({
      tenants: [
        { id: "lapsed", status: "TRIAL", trialEndsAt: TRIAL_END },
        // a pause claim for an EARLIER trial end (the trial was since extended) is not this trial's cancel
        { id: "extended", status: "TRIAL", trialEndsAt: TRIAL_END },
      ],
      facts: () => null,
      subscription: trialEnded,
      switchValue: "on",
    });
    h.claims.add(PAUSE_CLAIM("extended", new Date(+TRIAL_END - 14 * 86_400_000)));
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: { trial_ended: 2 } });
    expect(noticeClaims(h).sort()).toEqual([
      `extended|PAYMENT_NOTICE:trial_ended|${TRIAL_END.toISOString()}`,
      `lapsed|PAYMENT_NOTICE:trial_ended|${TRIAL_END.toISOString()}`,
    ]);
  });

  it("N2.5b a READ_ONLY trial_expired lock with the pause claim for its trial end (cancelled while paused) gets no email, no claim and no view read", async () => {
    const h = noticeHarness({
      tenants: [
        {
          id: "expired",
          status: "READ_ONLY",
          readOnlyReason: "trial_expired",
          trialEndsAt: TRIAL_END,
        },
      ],
      facts: () => null,
      subscription: () => ({ ...trialEnded(), status: "READ_ONLY" }),
      switchValue: "on",
    });
    h.claims.add(PAUSE_CLAIM("expired", TRIAL_END));
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: {}, wouldSend: {}, unreadable: 0 });
    // the real batched read (the cron's id selection -> pauseSkippedSelfCancels) fetched the READ_ONLY id
    expect(h.prisma.billingNotificationLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: { in: ["expired"] }, milestone: "AUTO_LOCK_PAUSED:trial_cancelled" },
      }),
    );
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(noticeClaims(h)).toEqual([]);
    expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
    expect(h.subscriptions.getSubscription).not.toHaveBeenCalled();
  });

  const expiredLock = (pauseClaimEnd: Date | null) => {
    const h = noticeHarness({
      tenants: [
        {
          id: "expired",
          status: "READ_ONLY",
          readOnlyReason: "trial_expired",
          trialEndsAt: TRIAL_END,
        },
      ],
      facts: () => null,
      subscription: () => ({ ...trialEnded(), status: "READ_ONLY" }),
      switchValue: "on",
    });
    if (pauseClaimEnd) h.claims.add(PAUSE_CLAIM("expired", pauseClaimEnd));
    return h;
  };

  it("GUARD a READ_ONLY trial_expired lock with no pause claim still gets 1 email", async () => {
    const h = expiredLock(null);
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: { trial_ended: 1 } });
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
  });

  it("GUARD a READ_ONLY trial_expired lock whose pause claim is keyed by an earlier trial end still gets 1 email", async () => {
    const h = expiredLock(new Date(+TRIAL_END - 14 * 86_400_000));
    expect(await h.cron.runAt(DEC_9)).toMatchObject({ sent: { trial_ended: 1 } });
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
  });
});
