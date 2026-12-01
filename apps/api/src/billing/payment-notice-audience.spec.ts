import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { DEC_9, noticeFacts, noticeHarness } from "../testing/payment-notice-harness";
import { readCatchupMarkers } from "./catchup-markers";
import {
  PAYMENT_NOTICE_OWNER_START_SINCE,
  inPaymentNoticeAudience,
} from "./payment-notice-audience";

/**
 * AUTOPAY-1 PR-N1 audience: Tier A (an owner-approved billing start written on or after 2026-11-30T00:00Z) is live;
 * every other business waits for the `billing.paymentNotices` switch and is only counted as would-send.
 */
describe("PR-N1 who gets the notice", () => {
  const tenants = [{ id: "t-approved" }, { id: "t-other" }];
  const facts = (id: string) =>
    noticeFacts(id === "t-other" ? { billingStartOverrideAt: null } : {});

  it("N1.8 switch off: the approved business gets 1 send; the other gets 0 and is counted as would-send", async () => {
    const h = noticeHarness({ tenants, facts });
    const run = await h.cron.runAt(DEC_9);
    expect(h.sent().map((m) => m.tenantId)).toEqual(["t-approved"]);
    expect(run).toMatchObject({ sent: { due: 1 }, wouldSend: { due: 1 } });
  });

  it("N1.8 a switch read error is off; only the literal 'on' turns it on", async () => {
    for (const switchValue of [new Error("db down"), "off", "yes", ""]) {
      const h = noticeHarness({ tenants, facts, switchValue });
      await h.cron.runAt(DEC_9);
      expect(h.sent().map((m) => m.tenantId)).toEqual(["t-approved"]);
    }
    const on = noticeHarness({ tenants, facts, switchValue: " On " });
    await on.cron.runAt(DEC_9);
    expect(on.sent().map((m) => m.tenantId)).toEqual(["t-approved", "t-other"]);
  });

  it("N1.8 Tier A starts exactly at the date", () => {
    const at = (ms: number) => new Date(PAYMENT_NOTICE_OWNER_START_SINCE.getTime() + ms);
    expect(inPaymentNoticeAudience(at(0), false)).toBe(true);
    expect(inPaymentNoticeAudience(at(-1), false)).toBe(false);
    expect(inPaymentNoticeAudience(null, false)).toBe(false);
    expect(inPaymentNoticeAudience(null, true)).toBe(true);
  });

  it("N1.8 the marker reader gives the time of the LATEST override row", () => {
    const row = (createdAt: string, billingStart: string) => ({
      action: AdminAuditAction.TENANT_BILLING_START_OVERRIDE,
      createdAt: new Date(createdAt),
      meta: { billingStart },
    });
    const m = readCatchupMarkers([
      row("2026-11-30T02:00:00Z", "2026-12-01T12:00:00.000Z"),
      row("2026-11-29T09:00:00Z", "2026-11-01T12:00:00.000Z"),
    ]);
    expect(m.billingStartOverrideAt).toEqual(new Date("2026-11-30T02:00:00Z"));
    expect(readCatchupMarkers([]).billingStartOverrideAt).toBeNull();
  });
});
