import { afterStartDateMessage } from "./staff-wording";

describe("afterStartDateMessage (W-1938 #7): a date-only day never shifts", () => {
  it.each([
    ["2026-03-25", "2026-01-01", "March 25, 2026", "January 1, 2026"],
    ["2026-01-01", "2025-12-31", "January 1, 2026", "December 31, 2025"],
    ["2025-12-31", "2025-12-30", "December 31, 2025", "December 30, 2025"],
    ["2026-03-01", "2026-02-28", "March 1, 2026", "February 28, 2026"],
  ])("%s after %s", (doc, start, docText, startText) => {
    expect(afterStartDateMessage(doc, start)).toBe(
      `Dated ${docText}, after your start date of ${startText}. Skipped: enter it in RouteFlow.`,
    );
  });

  it("prints the same days under a negative-offset process time zone", () => {
    const before = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      expect(afterStartDateMessage("2026-01-01", "2026-01-01")).toBe(
        "Dated January 1, 2026, after your start date of January 1, 2026. Skipped: enter it in RouteFlow.",
      );
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});
