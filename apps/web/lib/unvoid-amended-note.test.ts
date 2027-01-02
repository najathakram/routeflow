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

  const back = { delivered: false };
  it.each([
    [{ ...back, order: "as-was" }, "The sale is back as before."],
    [{ ...back, order: "as-was", delivered: true }, "The sale is back, delivered as before."],
    [
      { ...back, order: "changed" },
      "The sale is open again. It was changed after the void, so it isn't marked delivered.",
    ],
    [
      { ...back, order: "no-record" },
      "The sale is open again. How it was before isn't on record, so it isn't marked delivered.",
    ],
  ] as const)("W-3626: a sale that came back, %j", (saleRestored, shown) => {
    expect(unvoidedNote({ saleRestored }, money)).toBe(shown);
  });
});

describe("unvoidedNote: W-3626, the credit memos of the invoice", () => {
  const money = (n: number) => `$${n.toFixed(2)}`;
  const sale = { order: "as-was", delivered: true } as const;
  const none = {
    back: 0,
    atSend: 0,
    notBack: 0,
    goesBack: 0,
    usedElsewhere: 0,
    withEarlierCustomer: 0,
  };
  it.each([
    [{ credit: { ...none, back: 100 } }, "$100.00 credit is back."],
    [
      { credit: { ...none, notBack: 60 } },
      "$60.00 of credit memos didn't come back. Send the invoice, then give the credit again if needed.",
    ],
    [{ credit: none }, ""],
    [
      { credit: { ...none, back: 40, goesBack: 60 }, saleRestored: sale },
      "The sale is back, delivered as before. $40.00 credit is back. $60.00 of the customer's credit goes back on the invoice when you send it, unless you take a payment or lower it first.",
    ],
    [
      { credit: { ...none, goesBack: 380, usedElsewhere: 120 }, saleRestored: sale },
      "The sale is back, delivered as before. $380.00 of the customer's credit goes back on the invoice when you send it, unless you take a payment or lower it first. $120.00 was used or paid out since.",
    ],
    [
      { credit: { ...none, atSend: 100 } },
      "$100.00 of credit memos comes back when you send the invoice, unless you lower it first.",
    ],
    [
      { credit: { ...none, withEarlierCustomer: 500 } },
      "$500.00 stays as credit with the earlier customer.",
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
