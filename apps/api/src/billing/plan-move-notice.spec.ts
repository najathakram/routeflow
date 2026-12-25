import { planMoveFee, type PriceTold } from "./plan-move-notice";

/** W-3090. The rest of the rule runs against real Postgres in price-own-plan.w3058.db.spec.ts. */
describe("planMoveFee", () => {
  const day = new Date("2027-02-01T12:00:00.000Z");
  const at = (planKey: string, monthly: number) => ({ planKey, monthly, annual: monthly * 10 });
  const mailFor = (told: number, after: number, prorated: boolean) => {
    const pricing: any = {
      resolveTenantPricing: async () => at("SCALE", after),
      scheduledPrice: async () => null,
    };
    const before = {
      sub: { updatedAt: day, periodEnd: day, billingInterval: "month" },
      yearly: false,
      planKey: "GROWTH",
      kept: 240,
      paid: 240,
      coupons: 0,
      told,
      unsent: null,
    } as unknown as PriceTold;
    return planMoveFee({ pricing }, "t1", before, prorated);
  };

  it("only an add-on's difference was prorated, the price goes along: the day it was told $99 for, not today", async () => {
    expect(await mailFor(99, 240, true)).toMatchObject({
      oldAmount: 99,
      newAmount: 240,
      prorated: false,
      onDay: day,
    });
  });

  it("the price itself was prorated: today, from the price it pays, though it was told the new one", async () => {
    expect(await mailFor(499, 499, true)).toMatchObject({
      oldAmount: 240,
      newAmount: 499,
      prorated: true,
    });
  });
});
