import { allowedDateOrder, dateOrderQuestion, parseDate } from "./parse-date";

describe("parseDate (one date parser, the caller declares the order)", () => {
  it("reads month-first and day-first as the calendar day written", () => {
    expect(parseDate("3/4/2025", "MDY")).toEqual({ ok: true, iso: "2025-03-04" });
    expect(parseDate("3/4/2025", "DMY")).toEqual({ ok: true, iso: "2025-04-03" });
    expect(parseDate("2025-03-04", "DMY")).toEqual({ ok: true, iso: "2025-03-04" });
  });

  it("guard: a 2-digit year is refused", () => {
    expect(parseDate("3/4/25", "MDY")).toEqual({ ok: false, reason: "TWO_DIGIT_YEAR" });
  });

  it("guard: an impossible day is refused", () => {
    expect(parseDate("2/30/2025", "MDY")).toEqual({ ok: false, reason: "IMPOSSIBLE_DAY" });
    expect(parseDate("25/03/2025", "MDY")).toEqual({ ok: false, reason: "IMPOSSIBLE_DAY" });
  });

  it("refuses blank and text", () => {
    expect(parseDate("  ", "MDY")).toEqual({ ok: false, reason: "EMPTY" });
    expect(parseDate("March 4", "MDY")).toEqual({ ok: false, reason: "NOT_A_DATE" });
  });
});

describe("dateOrderQuestion", () => {
  it("a day-first file is never read month-first by guess", () => {
    const q = dateOrderQuestion("MDY", ["04/05/2025", "25/03/2025"]);
    expect(q).toMatchObject({ code: "DATE_ORDER", declared: "MDY" });
    expect(q?.message).toMatch(/day first/);
  });

  it("asks when a file mixes both orders", () => {
    expect(dateOrderQuestion("MDY", ["13/01/2025", "01/13/2025"])).not.toBeNull();
  });

  it("is silent when the evidence agrees with the declared order or proves nothing", () => {
    expect(dateOrderQuestion("MDY", ["01/13/2025", "04/05/2025", ""])).toBeNull();
    expect(dateOrderQuestion("DMY", ["25/03/2025"])).toBeNull();
  });

  it("a file whose days are all 12 or less cannot decide: it asks, never reads month-first by guess", () => {
    expect(dateOrderQuestion("MDY", ["01/02/2025", "03/04/2025"])).toMatchObject({
      code: "DATE_ORDER",
    });
    expect(dateOrderQuestion("DMY", ["04/05/2025"])).not.toBeNull();
  });

  it("the question is plain, and a mismatch names the order to choose (W-1437)", () => {
    expect(dateOrderQuestion("MDY", ["01/02/2025", "03/04/2025"])?.message).toBe(
      "How are dates written in this file?",
    );
    expect(dateOrderQuestion("MDY", ["25/03/2025"])?.message).toBe(
      "These dates are written day first. Choose Day first to read them.",
    );
    expect(dateOrderQuestion("DMY", ["03/25/2025"])?.message).toBe(
      "These dates are written month first. Choose Month first to read them.",
    );
  });

  it("a staff-chosen order answers the question, unless the file's own days contradict it", () => {
    expect(dateOrderQuestion("MDY", ["01/02/2025", "03/04/2025"], "DMY")).toBeNull();
    expect(dateOrderQuestion("MDY", ["25/03/2025"], "MDY")).not.toBeNull();
  });
});

describe("allowedDateOrder (untrusted job data is allow-listed at the point of use)", () => {
  it("passes MDY and DMY and drops anything else", () => {
    expect(allowedDateOrder("MDY")).toBe("MDY");
    expect(allowedDateOrder("DMY")).toBe("DMY");
    for (const bad of ["YMD", "mdy", "", 5, null, undefined, {}]) {
      expect(allowedDateOrder(bad)).toBeUndefined();
    }
  });

  it("a mixed file is a conflict, not a question choosing could answer", () => {
    expect(dateOrderQuestion("MDY", ["13/01/2025", "01/13/2025"])).toMatchObject({
      code: "DATE_ORDER_CONFLICT",
      message:
        "Some dates in this file are day first and some are month first. Fix them in your accounting software, then upload again.",
    });
  });
});
