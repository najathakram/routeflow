// `@LeaderCron` takes a Postgres advisory lock; there is no database here, so the lock is a pass-through.
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: jest.fn(async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { readFileSync } from "fs";
import { join } from "path";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { PaymentDueNoticeCron } from "./payment-due-notice.cron";
import { DEC_9, noticeFacts, noticeHarness } from "../testing/payment-notice-harness";

/** AUTOPAY-1 PR-N1: the hourly "pay / add your card" email, one per tenant, stage, anchor and amount. */
describe("PR-N1 the notice cron", () => {
  it("is a leader-only cron named billing.paymentDueNotice, registered in the billing module", () => {
    const src = readFileSync(join(__dirname, "payment-due-notice.cron.ts"), "utf8");
    expect(src).toMatch(
      /@LeaderCron\("10 \* \* \* \*", "billing\.paymentDueNotice"\)\s*\n\s*async run\(/,
    );
    expect(src).not.toMatch(/@Cron\(/);
    expect(readFileSync(join(__dirname, "billing.module.ts"), "utf8")).toMatch(
      /\bPaymentDueNoticeCron,/,
    );
  });

  it("N1.2 two runs and two replicas send one email per tenant, stage, anchor and amount", async () => {
    const h = noticeHarness();
    const replica = new PaymentDueNoticeCron(
      h.prisma,
      { noticeFacts: async () => noticeFacts() } as any,
      {
        sendPlatform: h.sendPlatform,
      } as any,
    );
    await Promise.all([h.cron.runAt(DEC_9), replica.runAt(DEC_9)]);
    await h.cron.runAt(new Date(+DEC_9 + 3600_000));
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
    expect(h.claims.size).toBe(1);
  });

  it("N1.3 a re-plan (anchor Jan 1 to Feb 1, 9900 to 19800) sends exactly one new notice with the new amount and date", async () => {
    let f = noticeFacts();
    const h = noticeHarness({ facts: () => f });
    await h.cron.runAt(DEC_9);
    f = noticeFacts({
      amountCents: 19800,
      periodLabel: "December 2026 to January 2027",
      anchorAt: new Date("2027-02-01T12:00:00Z"),
      holdUntil: new Date("2027-01-29T12:00:00Z"),
    });
    const later = new Date("2026-12-30T10:00:00Z");
    await h.cron.runAt(later);
    await h.cron.runAt(new Date(+later + 3600_000));
    expect(h.sendPlatform).toHaveBeenCalledTimes(2);
    expect(h.sent()[1].text).toContain("$198.00");
    expect(h.sent()[1].text).toContain("Jan 29, 2027");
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

  it("N1.6 an open session (catchupState set) sends nothing", async () => {
    const h = noticeHarness({ facts: () => noticeFacts({ sessionOpen: true }) });
    await h.cron.runAt(DEC_9);
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(h.claims.size).toBe(0);
  });

  it("N1.9 an OPEN RouteFlow invoice holds the notice: 0 sends and a recorded hold", async () => {
    const h = noticeHarness({ openInvoices: 1 });
    const run = await h.cron.runAt(DEC_9);
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(h.claims.size).toBe(0);
    expect(run).toMatchObject({ held: 1, sent: {} });
  });

  it("N1.12 each send writes the claim and a PAYMENT_NOTICE_SENT audit row; a failed send writes neither (L-401)", async () => {
    const h = noticeHarness();
    await h.cron.runAt(DEC_9);
    expect(h.claims.size).toBe(1);
    expect(h.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t1",
      action: AdminAuditAction.PAYMENT_NOTICE_SENT,
      meta: { stage: "due", milestone: "PAYMENT_NOTICE:due", amountCents: 9900 },
    });

    const fail = noticeHarness({ delivered: false });
    expect(await fail.cron.runAt(DEC_9)).toMatchObject({ failed: 1, sent: {} });
    expect(fail.claims.size).toBe(0);
    expect(fail.prisma.auditLog.create).not.toHaveBeenCalled();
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
