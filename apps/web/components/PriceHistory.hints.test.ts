import { canUseHistoryPrice, lineHistoryHints } from "./PriceHistory";

/**
 * I-214 RF-INV-01 (T6): the one place a line becomes history hints. Each case feeds the hints
 * through the REAL unit rule, as the order screen's three inline copies do today.
 */
const row = (unitLabel: string, salePack: number | null) => ({
  unitLabel,
  unitsPerBox: salePack != null && salePack > 1 ? salePack : null,
  salePack,
});
const usable = (
  line: Parameters<typeof lineHistoryHints>[0],
  r: ReturnType<typeof row>,
  unitCount = 1,
) => {
  const { unitHint, packHint } = lineHistoryHints(line);
  return canUseHistoryPrice(r, unitHint, packHint, unitCount);
};

describe("lineHistoryHints feeds the unit rule", () => {
  it("A: a boxed line is a case at its pack", () => {
    expect(lineHistoryHints({ unitsPerBox: 12 })).toEqual({ unitHint: "case", packHint: 12 });
    expect(usable({ unitsPerBox: 12 }, row("Case", 12))).toBe(true);
  });

  it("B: the same boxed line in piece mode keeps the case hint, so a piece row is refused", () => {
    const line = { unitsPerBox: 12, unit: "unit" };
    expect(lineHistoryHints(line)).toEqual({ unitHint: "case", packHint: 12 });
    expect(usable(line, row("Each", 1))).toBe(false);
  });

  it("C: a different pack of the same label is refused", () => {
    expect(usable({ unitsPerBox: 24 }, row("Box", 12))).toBe(false);
  });

  it("D: a line with no unit and no pack gives null hints and takes a one-unit piece history", () => {
    expect(lineHistoryHints({})).toEqual({ unitHint: null, packHint: null });
    expect(usable({}, row("Each", 1))).toBe(true);
  });

  it("E: the no-hint line refuses a case row", () => {
    expect(usable({}, row("Case", 12))).toBe(false);
  });

  it("F: a level unit against a row whose pack is unknown is refused", () => {
    expect(usable({ unitLabel: "Sleeve" }, row("Sleeve", null))).toBe(false);
  });

  it("G: pins today's order-screen behaviour (LATER row with B1081): a level unit with no pack takes a same-label row", () => {
    expect(usable({ unitLabel: "Sleeve" }, row("Sleeve", 10))).toBe(true);
  });

  it("H: the no-hint line refuses a history that spans two units", () => {
    expect(usable({}, row("Each", 1), 2)).toBe(false);
  });

  it("a single unit with no pack keeps its own unit word", () => {
    expect(lineHistoryHints({ unit: "each" })).toEqual({ unitHint: "each", packHint: null });
  });
});
