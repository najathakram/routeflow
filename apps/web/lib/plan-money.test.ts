import { planMoney, planPriceLabel } from "./plan-money";

const sub: Parameters<typeof planPriceLabel>[0] = {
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
  [{ isCustom: true, ownPrice: { monthly: null }, monthlyPrice: 1250 }, "$1,250/mo"],
  [
    { isCustom: true, ownPrice: { monthly: null }, cycle: "ANNUAL", annualPrice: 12500 },
    "$12,500/yr",
  ],
  [{ isCustom: true, ownPrice: { monthly: null }, monthlyPrice: null }, "Custom pricing"],
  [
    { isCustom: true, ownPrice: { monthly: null }, cycle: "ANNUAL", annualPrice: null },
    "Custom pricing",
  ],
  [{ monthlyPrice: null }, null],
] as const)("planPriceLabel(%j) is %s", (over, text) => {
  expect(planPriceLabel({ ...sub, ...over })).toBe(text);
});
