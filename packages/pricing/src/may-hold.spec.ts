import { keptDiscounts, type KeptDiscountLine } from "./line-discount";
import { mayHold } from "./payment-confirmation";

/** W-3647: 10 x 20.00 less 10.00 was 190.00 and paid; a price of 19.50 left 185.00, with 10.00 kept. */
describe("mayHold", () => {
  const paid = (amount: number) => ({ amount, status: "PAID" });
  const row = (amount: number, status: string) => ({ amount, status });
  type Args = Partial<Parameters<typeof mayHold>[0]>;
  const ask = (p: Args) =>
    mayHold({ total: 185, kept: 10, others: [], amount: 190, to: "PAID", ...p });

  it.each<[string, Args, boolean]>([
    ["voided, put back", { stored: row(190, "VOID") }, true],
    ["voided, put back as waiting", { stored: row(190, "VOID"), to: "DRAFT" }, true],
    ["waiting, confirmed", { stored: row(190, "DRAFT") }, true],
    ["put back beside another 190.00", { stored: row(190, "VOID"), others: [paid(190)] }, false],
    [
      "the last 5.00 after 185.00",
      { stored: row(5, "VOID"), others: [paid(185)], amount: 5 },
      true,
    ],
    ["put back with nothing kept", { stored: row(190, "VOID"), kept: 0 }, false],
    ["put back at more than its row holds", { stored: row(185, "VOID") }, false],
    ["put back at what its row holds", { stored: row(185, "VOID"), amount: 185 }, true],
    ["live, lowered", { stored: paid(190), amount: 189 }, true],
    ["live, as it is", { stored: paid(190) }, true],
    ["waiting, lowered", { stored: row(190, "DRAFT"), to: "DRAFT", amount: 189 }, true],
    ["live, raised", { stored: paid(190), amount: 191 }, false],
    ["live, raised within the total", { stored: paid(100), amount: 185 }, true],
    ["new, over the total", {}, false],
    ["new, at the total", { amount: 185 }, true],
    ["new, waiting, over the total", { to: "DRAFT" }, false],
    ["voided by this save", { stored: paid(190), to: "VOID" }, true],
  ])("%s", (_name, args, answer) => expect(ask(args)).toBe(answer));
});

describe("keptDiscounts", () => {
  const byValue = { categoryTaxType: "PERCENT_OF_SALE", categoryTaxRate: "0.1" };
  it.each<[string, KeptDiscountLine, number]>([
    ["no discount", { subtotal: 200 }, 0],
    ["the bare discount", { subtotal: 190, discount: "10" }, 10],
    ["with 8% tax", { subtotal: 190, discount: 10, taxRate: "0.08" }, 10.8],
    ["with a 10% levy", { subtotal: 190, discount: 10, categoryTaxAmount: 19, ...byValue }, 11],
    [
      "with a 10% levy, at 0.00",
      { subtotal: 0, discount: 5, categoryTaxAmount: 0, ...byValue },
      5.5,
    ],
    [
      "with a 10% levy inside the price",
      { subtotal: 209, discount: 11, ...byValue, categoryPriceIncludesTax: true },
      12,
    ],
    [
      "a levy by unit stays",
      {
        subtotal: 190,
        discount: 10,
        categoryTaxAmount: 30,
        categoryTaxType: "EXCISE_PER_UNIT",
        categoryTaxRate: 3,
      },
      10,
    ],
    ["an old line's levy", { subtotal: 190, discount: 10, categoryTaxAmount: 19 }, 11],
  ])("%s", (_name, line, kept) => expect(keptDiscounts([line])).toBe(kept));

  it("a tax-exempt customer: the bare discount", () => {
    const line = { subtotal: 0, discount: 10, taxRate: 0.08, ...byValue };
    expect(keptDiscounts([line], { isTaxExempt: true })).toBe(10);
  });
});
