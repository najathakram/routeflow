import { dueDateFromToday } from "./invoice-terms";

// B1668: today's due date is the business's calendar day plus the term, never the device's local date
// cut to a UTC day. 2026-12-04T01:00Z is 20:00 on Dec 3 in New York.
const EVENING_NY = new Date("2026-12-04T01:00:00Z");

describe("dueDateFromToday", () => {
  it("adds the days to the business's day in its zone", () => {
    expect(dueDateFromToday(30, "America/New_York", EVENING_NY)).toBe("2027-01-02");
    expect(dueDateFromToday(0, "America/New_York", EVENING_NY)).toBe("2026-12-03");
  });

  it("is the same instant on another zone's day", () => {
    expect(dueDateFromToday(0, "Pacific/Auckland", EVENING_NY)).toBe("2026-12-04");
    expect(dueDateFromToday(30, "UTC", EVENING_NY)).toBe("2027-01-03");
  });

  it("crosses a DST start without losing a day (America/New_York 2026-03-01 + 30)", () => {
    expect(dueDateFromToday(30, "America/New_York", new Date("2026-03-01T17:00:00Z"))).toBe(
      "2026-03-31",
    );
  });

  it("with no zone known yet reads the device's own day, never its UTC day", () => {
    // Built from LOCAL parts, so the expected day is the device's whatever the machine's TZ is.
    const localEvening = new Date(2026, 11, 3, 20, 0, 0);
    expect(dueDateFromToday(30, undefined, localEvening)).toBe("2027-01-02");
  });
});
