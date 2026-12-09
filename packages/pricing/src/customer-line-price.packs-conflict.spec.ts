import { customerLinePrice, lastGivenStart, packsConflict } from "./customer-line-price";

// W-1871: order create blocks a remembered price only on a KNOWN pack mismatch (lead ruling 2026-12-08).
describe("packsConflict", () => {
  it.each([
    [12, 24, true],
    [12, 12, false],
    [6, null, true], // product now loose
    [6, 1, true],
    [null, 24, false], // pre-snapshot row: unknown, today's behaviour
    [undefined, 24, false],
    [null, null, false],
    [1, null, false], // null and 1 are the same loose pack
    [12, undefined, false], // unknown product pack
    [12, 0, false],
    [2.5, 24, false], // invalid row pack is unknown
  ])("row %p vs product %p -> %p", (row, prod, want) => {
    expect(packsConflict(row as number | null | undefined, prod as number | null | undefined)).toBe(
      want,
    );
  });
});

describe("lastGivenStart with a pack pair", () => {
  const product = { pricePerUnit: 42 };
  const linePrice = customerLinePrice({ product, tier: 1 });
  const hist = { lastPrice: 50, stickyPrice: 50 };
  const base = { linePrice, listPrice: 42, hist, memory: 50 };

  it("a known mismatch starts nothing, memory included", () => {
    expect(lastGivenStart({ ...base, rowUnitsPerBox: 12, productUnitsPerBox: 24 })).toBeNull();
  });
  it("same pack: the start is unchanged", () => {
    expect(lastGivenStart({ ...base, rowUnitsPerBox: 24, productUnitsPerBox: 24 })).toMatchObject({
      unitPrice: 50,
      priceType: "MANUAL",
      basis: "last-upsell",
    });
  });
  it("no pack given or a null row pack: the start is unchanged (neutral)", () => {
    expect(lastGivenStart(base)).toMatchObject({ unitPrice: 50, basis: "last-upsell" });
    expect(lastGivenStart({ ...base, rowUnitsPerBox: null, productUnitsPerBox: 24 })).toMatchObject(
      { unitPrice: 50, basis: "last-upsell" },
    );
  });
});
