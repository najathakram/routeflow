import { refundSuccessToast } from "./refund-toast";

describe("refundSuccessToast (B959)", () => {
  const unbilled = [
    {
      productId: "pz",
      name: "Stray Item",
      qty: 2,
      message: "Stray Item was not billed on this order, so no refund was given for it.",
    },
  ];

  it("a normal credit refund says a credit note was minted", () => {
    expect(refundSuccessToast("CREDIT_NOTE", { creditNoteId: "cn-1" })).toEqual({
      title: "Credit issued",
      description: "A credit memo was issued to the customer.",
    });
  });

  it("a MIXED return names the item that got no refund (never a silent $0)", () => {
    const t = refundSuccessToast("CREDIT_NOTE", { creditNoteId: "cn-1", unbilledItems: unbilled });
    expect(t.title).toBe("Refunded, but not every item");
    expect(t.description).toContain("A credit memo was issued");
    expect(t.description).toContain(
      "Stray Item was not billed on this order, so no refund was given for it.",
    );
  });

  it("a $0 resolution (no credit note minted) never claims one was minted, and still names the unbilled item", () => {
    const t = refundSuccessToast("CREDIT_NOTE", { creditNoteId: null, unbilledItems: unbilled });
    expect(t.description).not.toContain("was issued");
    expect(t.description).toContain("No credit memo was needed.");
    expect(t.description).toContain("Stray Item was not billed");
  });

  it("an external refund keeps its own wording", () => {
    expect(refundSuccessToast("EXTERNAL_REFUND", {})).toEqual({
      title: "Refund recorded",
      description: "The return has been marked as refunded.",
    });
  });

  describe("W-3198: less cash than the refund", () => {
    const res = { creditNoteId: "cn-1", refundAmount: 26.91 };

    it("names both parts", () => {
      const t = refundSuccessToast("EXTERNAL_REFUND", { ...res, cashPaid: 16.13 });
      expect(t.title).toBe("Refund recorded: $16.13 in cash, $10.78 as credit");
      expect(t.description).toBe("A credit memo was issued to the customer.");
    });

    it("the cash could not be recorded: all of it is store credit, and no cash is handed over", () => {
      const t = refundSuccessToast("EXTERNAL_REFUND", { ...res, cashPaid: 0 });
      expect(t.title).toBe("Credit issued: $26.91");
      expect(t.description).toMatch(/^No cash was recorded, so don't hand any over\./);
    });
  });

  describe("B1458 (SA-C W-1447 §A): nothing refunded", () => {
    const never = [
      {
        productId: "pw",
        name: "Widget",
        qty: 2,
        message:
          "2 pieces of Widget were never delivered, so there's nothing to refund for them. They're back in stock.",
      },
    ];

    it("a truck return of only never-delivered pieces: 'Nothing to refund' and the per-item line", () => {
      expect(
        refundSuccessToast("CREDIT_NOTE", {
          creditNoteId: null,
          refundAmount: 0,
          unbilledItems: never,
        }),
      ).toEqual({
        title: "Nothing to refund",
        description:
          "2 pieces of Widget were never delivered, so there's nothing to refund for them. They're back in stock.",
      });
    });

    it("a mixed return (part billed, part never delivered) keeps the minted line and names the rest", () => {
      const t = refundSuccessToast("CREDIT_NOTE", {
        creditNoteId: "cn-2",
        refundAmount: 5,
        unbilledItems: never,
      });
      expect(t.title).toBe("Refunded, but not every item");
      expect(t.description).toBe(
        "A credit memo was issued to the customer. 2 pieces of Widget were never delivered, so there's nothing to refund for them. They're back in stock.",
      );
    });

    it.each([
      [
        "qty 1, singular",
        "1 piece of Widget was never delivered, so there's nothing to refund for it. It's back in stock.",
      ],
      [
        "qty 2, plural",
        "2 pieces of Widget were never delivered, so there's nothing to refund for them. They're back in stock.",
      ],
      [
        "not restocked: no stock sentence",
        "2 pieces of Widget were never delivered, so there's nothing to refund for them.",
      ],
      [
        "the snapshot's own base label",
        "3 trays of Widget were never delivered, so there's nothing to refund for them. They're back in stock.",
      ],
    ])("SA-C A1 (%s): the server's line is the whole description", (_l, message) => {
      const t = refundSuccessToast("CREDIT_NOTE", {
        creditNoteId: null,
        refundAmount: 0,
        unbilledItems: [{ productId: "pw", name: "Widget", qty: 1, message }],
      });
      expect(t).toEqual({ title: "Nothing to refund", description: message });
    });

    it("the retired 'Store credit issued' title is gone", () => {
      expect(refundSuccessToast("CREDIT_NOTE", { creditNoteId: "cn-1" }).title).not.toMatch(
        /store credit/i,
      );
    });
  });
});

describe("refundSuccessToast: the title names what was saved (W-3198)", () => {
  it.each([
    ["CASH", 24.68, "Refund recorded: $24.68 in cash"],
    ["CARD", 5.2, "Refund recorded: $5.20 by card"],
    ["CHECK", 5.2, "Refund recorded: $5.20 by check"],
    [null, 5.2, "Refund recorded: $5.20"],
  ] as const)("%s", (refundTender, refundAmount, title) => {
    const res = { refundAmount: refundAmount as any, refundTender };
    expect(refundSuccessToast("EXTERNAL_REFUND", res).title).toBe(title);
  });

  it.each(["CREDIT_NOTE", "EXTERNAL_REFUND"] as const)("%s closed at 0.00", (method) => {
    expect(refundSuccessToast(method, { creditNoteId: null, refundAmount: 0 as any })).toEqual({
      title: "Nothing to refund",
      description: "The return is closed at $0.00.",
    });
  });

  it.each([
    [0, "Applied to invoices INV-7, INV-8. Together they owe $0.00."],
    [5, "$40.00 applied to invoices INV-7, INV-8. $5.00 kept as credit."],
  ])("one memo over several invoices names them all, %d.00 kept", (kept, description) => {
    const creditApplied = {
      invoiceNumber: "INV-7, INV-8",
      applied: 40,
      balanceDue: 0,
      kept,
      several: true,
    };
    const res = { creditNoteId: "cn-1", refundAmount: (40 + kept) as any, creditApplied };
    expect(refundSuccessToast("CREDIT_NOTE", res).description).toBe(description);
  });
});

describe("refundSuccessToast: where the store credit went (SA-1553 r1, SA-C's words)", () => {
  it("all applied: names the invoice and what it now owes", () => {
    expect(
      refundSuccessToast("CREDIT_NOTE", {
        creditNoteId: "cn-1",
        refundAmount: 40 as any,
        creditApplied: { invoiceNumber: "INV-7", applied: 40, balanceDue: 60, kept: 0 },
      }),
    ).toEqual({
      title: "Credit issued: $40.00",
      description: "Applied to invoice INV-7. It now owes $60.00.",
    });
  });

  it("part applied: names what was applied and what was kept as credit", () => {
    expect(
      refundSuccessToast("CREDIT_NOTE", {
        creditNoteId: "cn-1",
        refundAmount: 40 as any,
        creditApplied: { invoiceNumber: "INV-7", applied: 30, balanceDue: 0, kept: 10 },
      }),
    ).toEqual({
      title: "Credit issued: $40.00",
      description: "$30.00 applied to invoice INV-7. $10.00 kept as credit.",
    });
  });

  // W-1575 D (R-509): the kept figure is the server's (the note's remaining credit), never refund minus applied.
  it("REG-W1575-D the kept figure comes from the response, not from refundAmount - applied", () => {
    expect(
      refundSuccessToast("CREDIT_NOTE", {
        creditNoteId: "cn-1",
        refundAmount: 60 as any,
        creditApplied: { invoiceNumber: "INV-7", applied: 30, balanceDue: 0, kept: 10 },
      }).description,
    ).toBe("$30.00 applied to invoice INV-7. $10.00 kept as credit.");
    expect(
      refundSuccessToast("CREDIT_NOTE", {
        creditNoteId: "cn-1",
        refundAmount: 60 as any,
        creditApplied: { invoiceNumber: "INV-7", applied: 30, balanceDue: 20, kept: 0 },
      }).description,
    ).toBe("Applied to invoice INV-7. It now owes $20.00.");
  });

  it("nothing applied (paid, void or draft source, or the apply refused): today's text", () => {
    expect(
      refundSuccessToast("CREDIT_NOTE", {
        creditNoteId: "cn-1",
        refundAmount: 40 as any,
        creditApplied: null,
      }),
    ).toEqual({
      title: "Credit issued: $40.00",
      description: "A credit memo was issued to the customer.",
    });
  });
});
