import { planMoney, planPriceLabel } from "./plan-money";

const OWN = { planKey: "ENTERPRISE", monthly: null, annual: null };
const sub: Parameters<typeof planPriceLabel>[0] = {
  planKey: "ENTERPRISE",
  isCustom: false,
  cycle: "MONTHLY",
  monthlyPrice: 499,
  annualPrice: 4990,
};

it.each([
  [129.5, "$129.50"],
  [499, "$499"],
  // the public catalog sends add-on prices as decimal strings
  ["129.5" as unknown as number, "$129.50"],
])("planMoney(%s) is %s", (n, text) => expect(planMoney(n)).toBe(text));

it.each([
  [{ isCustom: true, ownPrice: OWN, monthlyPrice: 1250 }, "$1,250/mo"],
  [{ isCustom: true, ownPrice: OWN, cycle: "ANNUAL", annualPrice: 12500 }, "$12,500/yr"],
  [{ isCustom: true, ownPrice: OWN, monthlyPrice: null }, "Custom pricing"],
  [{ isCustom: true, ownPrice: OWN, cycle: "ANNUAL", annualPrice: null }, "Custom pricing"],
  // an older server names no plan: the price is the one of the plan they are on
  [
    { isCustom: true, ownPrice: { monthly: 1250 } as unknown as typeof OWN, monthlyPrice: 1250 },
    "$1,250/mo",
  ],
  // no price of its own
  [{ isCustom: true, ownPrice: null, monthlyPrice: 900 }, "Custom pricing"],
  // W-3058: a price kept for Growth is not Enterprise's own, also when Enterprise has a list price
  [
    { isCustom: true, ownPrice: { ...OWN, planKey: "GROWTH" }, monthlyPrice: 900 },
    "Custom pricing",
  ],
  [{ monthlyPrice: null }, null],
] as const)("planPriceLabel(%j) is %s", (over, text) => {
  expect(planPriceLabel({ ...sub, ...over })).toBe(text);
});
