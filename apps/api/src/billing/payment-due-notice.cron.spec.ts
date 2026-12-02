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
import { DEC_9, noticeFacts, noticeHarness } from "../testing/payment-notice-harness";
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
    expect(h.prisma.tenant.findMany.mock.calls[0][0].where).toMatchObject({
      class: "PRODUCTION",
      status: "ACTIVE",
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
