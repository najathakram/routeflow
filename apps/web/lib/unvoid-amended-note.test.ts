import { undoAmendedPeriodNote, unvoidAmendedPeriodNote, unvoidedNote } from "@routeflow/types";

describe("unvoidedNote: W-2938, the unvoid toast's text", () => {
  const money = (n: number) => `$${n.toFixed(2)}`;

  it("names each draft that gave the goods back; empty when there is nothing to say", () => {
    const draft = (invoiceNumber: string | null, totalBefore: number, totalAfter: number) => ({
      invoiceId: "i",
      invoiceNumber,
      fromStatus: "DRAFT",
      toStatus: "DRAFT",
      totalBefore,
      totalAfter,
    });
    expect(
      unvoidedNote({ invoicesRestated: [draft("INV-2", 30, 20), draft(null, 9, 0)] }, money),
    ).toBe("INV-2 changed from $30.00 to $20.00. A draft invoice changed from $9.00 to $0.00.");
    expect(unvoidedNote(undefined, money)).toBe("");
  });
});

describe("undoAmendedPeriodNote: SA-839 §3, a cancelled return / voided note that corrects a filed month", () => {
  it("names the filed month and the month the correction is booked in (UTC)", () => {
    expect(
      undoAmendedPeriodNote(
        { periodKey: "2026-09", status: "LOCKED", trackedCategoryId: "cat-1" },
        "return",
        new Date("2026-11-03T12:00:00Z"),
      ),
    ).toBe(
      "This return was in the September 2026 filing, which is already filed. The correction is booked in November 2026; an amended return for September 2026 may be needed.",
    );
  });

  it("null when nothing filed was corrected", () => {
    expect(undoAmendedPeriodNote(null, "credit memo")).toBeNull();
    expect(undoAmendedPeriodNote(undefined, "return")).toBeNull();
  });
});

describe("unvoidAmendedPeriodNote: SA-839 §3, the unvoid toast's filed-month line", () => {
  it("names the void's filed month and the month the sale is booked in (UTC)", () => {
    expect(
      unvoidAmendedPeriodNote(
        { periodKey: "2026-10", status: "GENERATED", trackedCategoryId: "cat-1" },
        new Date("2026-11-03T12:00:00Z"),
      ),
    ).toBe(
      "Restored. The void was in October 2026, which is already filed. This sale is booked in November 2026; an amended return for October 2026 may be needed.",
    );
  });

  it("null when there is no filed period (the common case), or the key is unreadable", () => {
    expect(unvoidAmendedPeriodNote(null)).toBeNull();
    expect(unvoidAmendedPeriodNote(undefined)).toBeNull();
    expect(
      unvoidAmendedPeriodNote({ periodKey: "2026-Q4", status: "LOCKED", trackedCategoryId: "c" }),
    ).toBeNull();
  });
});
