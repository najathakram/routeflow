/**
 * #2381: the order-edit page marks a line whose price the operator TYPED, so the unit picker's
 * first-sight refresh (which re-runs on every remount — "Not available" → Undo) never snaps it back
 * to the ladder. A deliberate unit change clears the mark: its price is the ladder's. The save reads
 * the mark to send a typed list price (W-2864, W-2888); the mark itself is never a request field.
 */
import { readFileSync } from "fs";
import { join } from "path";

const src = readFileSync(join(__dirname, "_components", "order-line-edit.tsx"), "utf8");

describe("order-edit typed price survives a picker remount (#2381)", () => {
  it("typing a price marks the line", () => {
    expect(src).toMatch(
      /onPriceChange=\{\(net, done\) => \(done \? fam\.used : fam\.typed\)\(item\.id, net\)\}/,
    );
    // W-3138: the family price hook writes it, for the typed line and the lines a tap moves
    const hook = readFileSync(join(__dirname, "_components", "use-order-family-price.tsx"), "utf8");
    expect(hook).toMatch(/typed: \(key, price\) => write\(/);
    expect(hook).toMatch(/\.\.\.priceWrite\(it, price\), priceEdited: true/);
  });

  it("the picker is told the line was typed", () => {
    const at = src.indexOf("<OrderLineUnitPicker");
    expect(src.slice(at, src.indexOf("/>", at))).toMatch(/priceEdited: item\.priceEdited/);
  });

  it("a deliberate unit change clears the mark", () => {
    const at = src.indexOf("function setLineUnit");
    expect(src.slice(at, src.indexOf("\n  }\n", at))).toMatch(/priceEdited: false/);
  });

  it("buildItemUpdates never sends it", () => {
    const at = src.indexOf("export function buildItemUpdates");
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 6000)).not.toMatch(/priceEdited\s*[:,}]/);
  });
});
