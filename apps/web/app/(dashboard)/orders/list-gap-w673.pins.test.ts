import { readFileSync } from "fs";
import { join } from "path";

/**
 * W-673 (order-flow recheck Q03): at phone width the gap under the search/Filters row was 0 px or ~160 px depending on state.
 *  - 0 px: the list wrapper was `display: contents`, so the page's `space-y-5` margin landed on a box-less element and the
 *    first card sat flush against the search row (every width).
 *  - 160 px: a B823 top spacer (`h-40`) rendered whenever a draft was parked. The drafts button floated at the BOTTOM of
 *    the screen, so the top spacer cleared nothing. Since W-1765 the button sits in the header and the bottom spacer is
 *    gone too.
 * Now: one fixed gap, the page's own `space-y-5` rhythm, whatever the draft state. The pixels are measured at 1440/768/390.
 */
const src = readFileSync(join(__dirname, "page.tsx"), "utf8");

describe("W-673: one fixed gap under the orders search/Filters row", () => {
  it("the list wrapper is a real box (not display: contents), so the page rhythm applies", () => {
    expect(src).toMatch(/<div id="orders-list"(?![^>]*className="contents")/);
    expect(src).not.toMatch(/id="orders-list" className="contents"/);
  });

  it("no spacer for the drafts button, above or below the list (it sits in the header)", () => {
    expect(src).not.toMatch(/h-40/);
    expect(src).not.toMatch(/hasDrafts/);
  });
});
