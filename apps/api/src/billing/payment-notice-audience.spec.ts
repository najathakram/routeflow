import { DEC_9, noticeHarness, ownerMarker } from "../testing/payment-notice-harness";
import { ownerStartedTenants } from "./payment-notice-audience";

/**
 * AUTOPAY-1 PR-N1 audience: Tier A (an owner-approved billing start written on or after 2026-11-30T00:00Z) is live;
 * every other business waits for the `billing.paymentNotices` switch and is only counted as would-send.
 */
describe("PR-N1 who gets the notice", () => {
  const tenants = [{ id: "t-approved" }, { id: "t-other" }];
  const markers = [ownerMarker("t-approved")];

  it("N1.8 switch off: the approved business gets 1 send; the other gets 0 and is counted as would-send", async () => {
    const h = noticeHarness({ tenants, markers });
    const run = await h.cron.runAt(DEC_9);
    expect(h.sent().map((m) => m.tenantId)).toEqual(["t-approved"]);
    expect(run).toMatchObject({ sent: { due: 1 }, wouldSend: { due: 1 } });
  });

  it("N1.8 a switch read error is off; only the literal 'on' turns it on", async () => {
    for (const switchValue of [new Error("db down"), "off", "yes", ""]) {
      const h = noticeHarness({ tenants, markers, switchValue });
      await h.cron.runAt(DEC_9);
      expect(h.sent().map((m) => m.tenantId)).toEqual(["t-approved"]);
    }
    const on = noticeHarness({ tenants, markers, switchValue: " On " });
    await on.cron.runAt(DEC_9);
    expect(on.sent().map((m) => m.tenantId)).toEqual(["t-approved", "t-other"]);
  });

  it("N1.8 Tier A reads only the LATEST marker, valid and written on or after the date", async () => {
    const prisma = {
      auditLog: {
        findMany: jest.fn(async () => [
          ownerMarker("before", "2026-11-29T23:59:59Z"),
          ownerMarker("superseded"),
          {
            ...ownerMarker("superseded", "2026-11-30T02:00:00Z"),
            meta: { billingStart: "2026-12-02T12:00:00Z" },
          },
          ownerMarker("ok"),
          { tenantId: "junk", createdAt: new Date("2026-11-30T03:00:00Z"), meta: null },
        ]),
      },
    };
    expect([...(await ownerStartedTenants(prisma))]).toEqual(["ok"]);
  });
});
