import { HAND_SPLIT_MODE } from "../../invoices/payment-allocation.service";
import { ENFORCED_NOW } from "./enforced-now";
import { PERMISSIONS_MODE } from "./operator-permissions.service";

const phrases = ENFORCED_NOW.flatMap((e) => e.actions);

/** An admin reads ENFORCED_NOW as "off stops this today": a phrase may not outrun the mode its check runs in (W-2228). */
describe("ENFORCED_NOW phrases match the modes they run in (W-2228)", () => {
  it("lists no hand-split phrase while the hand split only logs", () => {
    if (HAND_SPLIT_MODE === "live") return;
    expect(phrases.filter((a) => /split a payment/i.test(a))).toEqual([]);
  });

  it("names the list for any balance phrase while statement routes pass in shadow mode", () => {
    if (PERMISSIONS_MODE !== "shadow") return;
    const balances = phrases.filter((a) => /balances/i.test(a));
    expect(balances.length).toBeGreaterThan(0);
    for (const a of balances) expect(a).toMatch(/\blist\b/i);
  });

  it("lists one PRICING phrase about cost (W-3980) and none about margin", () => {
    const changing = "Change a product's price or cost";
    const pricing = ENFORCED_NOW.filter((e) => e.group === "PRICING").flatMap((e) => e.actions);
    expect(pricing.filter((a) => a !== changing && /cost|margin/i.test(a))).toEqual([]);
  });

  it("names the counter in any phrase about voiding", () => {
    for (const a of phrases.filter((x) => /void/i.test(x))) expect(a).toMatch(/counter/i);
  });
});
