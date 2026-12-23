import { decideStaffOverride, withinStaffOverrideTolerance } from "./index";

/**
 * #2696(c) / SA-558 + SA-558a, W-2854 — ONE rule for a staff-typed price on an order line, shared by the api, web
 * and mobile. No reason is ever required (owner 12-23):
 *   - within ½¢ of the baseline (the customer's tier price) ⇒ NOT an override: SPECIAL on a
 *     special-tier line, STANDARD otherwise; the clean baseline is kept (never the near-miss float);
 *   - otherwise an override: < list ⇒ DISCOUNTED, ≥ list ⇒ MANUAL, originalPrice = list, the
 *     price rounded to cents.
 */
const SPECIAL = { baselinePrice: 8, listPrice: 10, isSpecialTier: true };
const STANDARD_LINE = { baselinePrice: 10, listPrice: 10, isSpecialTier: false };

describe("#2696(c) decideStaffOverride — the decision matrix", () => {
  it.each([
    ["the tier price itself", 8],
    // Inside the ½¢ band. The band test is the api's own `Math.abs(p - base) <= 0.005` verbatim
    // (byte-identical with the substitute path), so an exact-½¢ literal like 8.005 falls either
    // side of it with binary float; the pins sit clearly inside.
    ["0.4¢ above", 8.004],
    ["0.4¢ below", 7.996],
  ])("special line, %s ⇒ stays SPECIAL at the clean tier price, no reason needed", (_l, p) => {
    expect(decideStaffOverride({ ...SPECIAL, overridePrice: p })).toEqual({
      priceType: "SPECIAL",
      unitPrice: 8,
      originalPrice: 10,
    });
  });

  // W-2854: the same five cases that used to be refused without a reason now decide like any other price.
  it.each([
    ["just past ½¢ above", 8.006, "DISCOUNTED", 8.01],
    ["between tier and list", 9, "DISCOUNTED", 9],
    ["at list", 10, "MANUAL", 10],
    ["above list (an upsell)", 12.004, "MANUAL", 12],
    ["below tier", 7, "DISCOUNTED", 7],
    ["below list, rounded to cents", 9.456, "DISCOUNTED", 9.46],
  ])("special line, %s, no reason ⇒ an override", (_l, p, priceType, unitPrice) => {
    expect(decideStaffOverride({ ...SPECIAL, overridePrice: p })).toEqual({
      priceType,
      unitPrice,
      originalPrice: 10,
    });
  });

  it("a non-special line: the list price itself ⇒ STANDARD, originalPrice null", () => {
    expect(decideStaffOverride({ ...STANDARD_LINE, overridePrice: 10 })).toEqual({
      priceType: "STANDARD",
      unitPrice: 10,
      originalPrice: null,
    });
  });

  it("a non-special line: below list ⇒ DISCOUNTED, above ⇒ MANUAL", () => {
    expect(decideStaffOverride({ ...STANDARD_LINE, overridePrice: 8 })).toEqual({
      priceType: "DISCOUNTED",
      unitPrice: 8,
      originalPrice: 10,
    });
    expect(decideStaffOverride({ ...STANDARD_LINE, overridePrice: 11 })).toEqual({
      priceType: "MANUAL",
      unitPrice: 11,
      originalPrice: 10,
    });
  });
});

/**
 * SA-588 — the ±½¢ band is decided in 4-dp units through the one `round4`, never with a raw float
 * subtraction (`Math.abs(a - b) <= 0.005` put 3,224 of 28,572 exact-½¢ cases OUT of band).
 */
describe("SA-588 withinStaffOverrideTolerance — exact ½¢ boundary is deterministic", () => {
  const cents = (n: number) => n / 100;
  const bases: number[] = [];
  for (const mag of [1, 7, 13, 99, 250, 1234, 9999, 55555, 99999]) {
    for (let c = 1; c <= 99; c += 2) bases.push(mag + cents(c));
  }
  bases.push(0.01, 0.02, 0.5, 99999.99);

  it("exactly ±0.005 from every base is IN band (both directions)", () => {
    const out: string[] = [];
    for (const base of bases) {
      for (const sign of [1, -1]) {
        const p = base + sign * 0.005;
        if (!withinStaffOverrideTolerance(p, base)) out.push(`${base}${sign > 0 ? "+" : "-"}`);
        if (!withinStaffOverrideTolerance(base, p)) out.push(`rev ${base}${sign > 0 ? "+" : "-"}`);
      }
    }
    expect(out).toEqual([]);
  });

  it("one 4-dp unit beyond (±0.0051) is OUT of band", () => {
    const out: string[] = [];
    for (const base of bases) {
      for (const sign of [1, -1]) {
        if (withinStaffOverrideTolerance(base + sign * 0.0051, base)) out.push(`${base}`);
      }
    }
    expect(out).toEqual([]);
  });

  it("the 1.00005-style 5-dp literal cases agree with round4 semantics", () => {
    expect(withinStaffOverrideTolerance(1.0055, 1.0005)).toBe(true);
    expect(withinStaffOverrideTolerance(1.0056, 1.0005)).toBe(false);
  });

  it("decideStaffOverride uses the same band at the boundary", () => {
    const out: string[] = [];
    for (const base of bases) {
      const d = decideStaffOverride({
        overridePrice: base + 0.005,
        baselinePrice: base,
        listPrice: base + 1,
        isSpecialTier: true,
      });
      if (d.priceType !== "SPECIAL") out.push(`${base}`);
    }
    expect(out).toEqual([]);
  });
});
