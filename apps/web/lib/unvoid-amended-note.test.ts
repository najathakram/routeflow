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

  const back = {
    delivered: false,
    creditMade: 0,
    creditLeft: 0,
    otherCredit: 0,
    taken: 0,
    goesBack: 0,
  };
  it.each([
    [{ ...back, order: "as-was" }, "The sale is back as before."],
    [{ ...back, order: "as-was", delivered: true }, "The sale is back, delivered as before."],
    [
      { ...back, order: "changed" },
      "The sale is open again. It was changed after the void, so it isn't marked delivered.",
    ],
    [
      { ...back, order: "no-record", creditMade: 50, creditLeft: 50 },
      "The sale is open again. How it was before isn't on record, so it isn't marked delivered. $50.00 paid stays as customer credit.",
    ],
    [
      { ...back, order: "as-was", creditMade: 20, creditLeft: 0, otherCredit: 30 },
      "The sale is back as before. $20.00 paid stays as customer credit, $0.00 of it unused. $30.00 of the credit this invoice used can be applied again after you send it.",
    ],
    [
      { ...back, order: "as-was", delivered: true, creditMade: 500, taken: 500, goesBack: 500 },
      "The sale is back, delivered as before. Send it as it is, with no new payment, and the $500.00 that paid it goes back on the invoice.",
    ],
    [
      { ...back, order: "as-was", delivered: true, creditMade: 500, taken: 500, goesBack: 380 },
      "The sale is back, delivered as before. Send it as it is, with no new payment, and $380.00 of the $500.00 that paid it goes back on the invoice.",
    ],
  ] as const)("W-3626: a sale that came back, %j", (saleRestored, shown) => {
    expect(unvoidedNote({ saleRestored }, money)).toBe(shown);
  });
});

describe("unvoidedNote: W-3626, the credit memos of the invoice", () => {
  const money = (n: number) => `$${n.toFixed(2)}`;
  const sale = {
    order: "as-was",
    delivered: true,
    creditMade: 0,
    creditLeft: 0,
    otherCredit: 100,
    taken: 0,
    goesBack: 0,
  } as const;
  it.each([
    [{ credit: { back: 100, notBack: 0 } }, "$100.00 credit is back."],
    [
      { credit: { back: 0, notBack: 60 } },
      "$60.00 of credit memos didn't come back. Send the invoice, then give the credit again if needed.",
    ],
    [{ credit: { back: 0, notBack: 0 } }, ""],
    [
      { credit: { back: 100, notBack: 0 }, saleRestored: sale },
      "The sale is back, delivered as before. $100.00 credit is back. $100.00 of the credit this invoice used can be applied again after you send it.",
    ],
  ])("%j", (res, shown) => {
    expect(unvoidedNote(res, money)).toBe(shown);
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
