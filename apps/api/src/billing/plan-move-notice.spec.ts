import { owedPriceMail, partMonthOf } from "./plan-move-notice";

/** W-3090. The rest of the rule runs against real Postgres in price-own-plan.w3058.db.spec.ts. */
describe("owedPriceMail", () => {
  const day = new Date("2027-02-01T12:00:00.000Z");
  const sub = {
    tenantId: "t1",
    updatedAt: day,
    periodStart: new Date("2027-01-01T12:00:00.000Z"),
    periodEnd: day,
    cycle: "MONTHLY",
    billingInterval: "month",
  } as any;
  /** Its own move told `told`; then the back office moved it up from $240 at once. */
  const mailFor = (told: number, after: number, partMonth?: number) => {
    const rows = [
      {
        type: "plan.changed",
        createdAt: new Date("2027-01-07T12:00:00.000Z"),
        payload: {
          fromPlan: "GROWTH",
          toPlan: "SCALE",
          platformAdmin: true,
          before: { now: 240, due: told },
          partMonth,
        },
      },
      {
        type: "plan.downgrade_scheduled",
        createdAt: new Date("2027-01-06T12:00:00.000Z"),
        payload: { toPlan: "STARTER", monthly: told },
      },
    ];
    const prisma: any = {
      billingEvent: { findMany: async () => rows },
      billingNotificationLog: { findFirst: async () => null },
    };
    const paid = { now: partMonth ?? 240, due: after };
    return owedPriceMail(prisma, sub, paid, { charged: true });
  };

  it("only an add-on's difference was prorated, the price goes along: the day it was told $99 for, not today", async () => {
    const addonOnly = { pushed: true, proration: "create_prorations", settledItemIds: new Set() };
    expect(partMonthOf(addonOnly as any)).toBeUndefined();
    expect(await mailFor(99, 240)).toMatchObject({
      now: null,
      due: 240,
      partMonth: false,
      onDay: day,
    });
  });

  it("the price itself was prorated: told now, though it was told the same for the day", async () => {
    const price = { pushed: true, proration: "create_prorations", priceCents: 49900 };
    expect(partMonthOf(price as any)).toBe(499);
    expect(await mailFor(499, 499, 499)).toMatchObject({ now: 499, due: 499, partMonth: true });
  });
});
