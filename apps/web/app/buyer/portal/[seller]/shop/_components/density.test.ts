import { GRID_CLASS_BY_DENSITY } from "./density";

/** UX guide improvement 8: the compact density was 3 columns at 390px, so the price and the + button
 *  were cramped. Below 420px every density starts at 2 columns; wider screens keep today's columns. */
describe("shop grid density", () => {
  it.each(["sm", "md", "lg"] as const)("%s starts at 2 columns on a phone", (d) => {
    const cls = GRID_CLASS_BY_DENSITY[d].split(" ");
    expect(cls).toContain("grid-cols-2");
    expect(cls).not.toContain("grid-cols-3");
  });

  it("sm goes to 3 columns from 420px, then keeps its wider breakpoints", () => {
    const cls = GRID_CLASS_BY_DENSITY.sm.split(" ");
    expect(cls).toContain("min-[420px]:grid-cols-3");
    for (const c of ["sm:grid-cols-4", "lg:grid-cols-5", "xl:grid-cols-6", "2xl:grid-cols-7"])
      expect(cls).toContain(c);
  });

  it("md and lg are unchanged", () => {
    expect(GRID_CLASS_BY_DENSITY.md).toBe(
      "grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5",
    );
    expect(GRID_CLASS_BY_DENSITY.lg).toBe(
      "grid grid-cols-2 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4",
    );
  });
});
