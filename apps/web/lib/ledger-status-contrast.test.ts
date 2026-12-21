/**
 * W-2471: status foregrounds are used as text on white and on their own tint, so each must reach
 * WCAG 2.x 4.5:1 against both. Ratios are computed here, never hand-coded.
 */
import { ledgerStatus } from "@routeflow/ui/ledger";

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function luminance(hex: string): number {
  const n = parseInt(hex.replace("#", ""), 16);
  return (
    0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
  );
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("ledgerStatus text contrast (W-2471)", () => {
  it.each(Object.entries(ledgerStatus))(
    "%s fg passes 4.5:1 on white and on its own bg",
    (_k, v) => {
      const onWhite = ratio(v.fg, "#ffffff");
      const onBg = ratio(v.fg, v.bg);
      // eslint-disable-next-line no-console
      console.log(`${_k} ${v.fg} on white=${onWhite.toFixed(2)} on ${v.bg}=${onBg.toFixed(2)}`);
      expect(onWhite).toBeGreaterThanOrEqual(4.5);
      expect(onBg).toBeGreaterThanOrEqual(4.5);
    },
  );
});
