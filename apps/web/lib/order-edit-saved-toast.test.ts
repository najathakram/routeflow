import { invoiceUpdateFromOrderHref } from "./invoice-update-link";
import { orderEditSavedToast, withMovedNote } from "./order-edit-saved-toast";

/**
 * B1659 (SA chair N3): an order edit that saved but could not bring its invoice along (the response carries
 * `invoiceOutOfStep`) is never a plain success toast. Exactly the ruled sentence plus an Open invoice control to
 * /invoices/{invoiceId}. A save without the field reads as it always did.
 */
describe("orderEditSavedToast (B1659 N3)", () => {
  const push = jest.fn();
  beforeEach(() => push.mockClear());

  it.each(["UNLINKED_LINE", "SHARED_LINE", "COUNT_MISMATCH", "RESYNC_BAILED"] as const)(
    "a save carrying invoiceOutOfStep (%s) says the invoice was not updated and links to it",
    (reason) => {
      const t = orderEditSavedToast(
        "Order updated",
        { invoiceOutOfStep: { invoiceId: "inv-9", reason } },
        { push },
      );
      expect(t.title).toBe("Saved. The invoice was not updated. Open the invoice.");
      expect(t.variant).not.toBe("success");
      expect(t.action?.label).toBe("Open invoice");
      t.action?.onClick();
      expect(push).toHaveBeenCalledWith("/invoices/inv-9");
    },
  );

  it.each([
    ["no field", {}],
    ["a null field", { invoiceOutOfStep: null }],
    ["no response body (a replayed save)", undefined],
  ])("%s: today's success toast", (_n, saved) => {
    const t = orderEditSavedToast("Order updated", saved, { push });
    expect(t).toEqual({ title: "Order updated", variant: "success" });
  });

  // R-1544 note 4: when that invoice is a DRAFT the control opens its update-from-order sheet; otherwise the plain invoice.
  it("Open invoice goes to the update-from-order link when the named invoice is a DRAFT", () => {
    const t = orderEditSavedToast(
      "Order updated",
      { invoiceOutOfStep: { invoiceId: "inv-9", reason: "UNLINKED_LINE" } },
      { push },
      {
        invoices: [
          { id: "inv-1", status: "SENT" },
          { id: "inv-9", status: "DRAFT" },
        ],
      },
    );
    t.action?.onClick();
    expect(push).toHaveBeenCalledWith(invoiceUpdateFromOrderHref("inv-9"));
  });

  it.each([
    ["a SENT invoice", { invoices: [{ id: "inv-9", status: "SENT" }] }],
    ["an invoice the order does not list", { invoices: [{ id: "inv-1", status: "DRAFT" }] }],
    ["no order to look in", undefined],
  ])("Open invoice goes to the plain invoice for %s", (_n, order) => {
    const t = orderEditSavedToast(
      "Order updated",
      { invoiceOutOfStep: { invoiceId: "inv-9", reason: "UNLINKED_LINE" } },
      { push },
      order,
    );
    t.action?.onClick();
    expect(push).toHaveBeenCalledWith("/invoices/inv-9");
  });
});

/**
 * W-1763: an edit that restated a sent or paid invoice (`invoicesRestated`) is not a plain success: the customer still
 * holds the earlier invoice. One warning toast with a Review and resend control to the invoice's ?saved=issued prompt.
 */
describe("orderEditSavedToast (W-1763 restated invoices)", () => {
  const push = jest.fn();
  beforeEach(() => push.mockClear());
  const one = {
    invoiceId: "inv-3",
    invoiceNumber: "INV-3",
    fromStatus: "SENT",
    toStatus: "SENT",
    totalBefore: 41.5,
    totalAfter: 44.5,
    emailed: true,
  };

  it("one restated invoice: warning, the amounts, and Review and resend to the invoice", () => {
    const t = orderEditSavedToast("Order updated", { invoicesRestated: [one] }, { push }) as any;
    expect(t.variant).toBe("warning");
    expect(t.duration).toBe(15000);
    expect(t.title).toBe("Saved. The customer still has the earlier invoice.");
    expect(t.description).toContain("INV-3");
    expect(t.description).toContain("$41.50");
    expect(t.description).toContain("$44.50");
    expect(t.action?.label).toBe("Review and resend");
    t.action?.onClick();
    expect(push).toHaveBeenCalledWith("/invoices/inv-3?saved=issued");
  });

  it("an invoice with no number reads The invoice", () => {
    const t = orderEditSavedToast(
      "Order updated",
      { invoicesRestated: [{ ...one, invoiceNumber: null }] },
      { push },
    ) as any;
    expect(t.description).toMatch(/^The invoice changed from/);
  });

  it("several restated invoices: a count, and the control opens the first", () => {
    const t = orderEditSavedToast(
      "Order updated",
      { invoicesRestated: [one, { ...one, invoiceId: "inv-4", invoiceNumber: "INV-4" }] },
      { push },
    ) as any;
    expect(t.description).toBe("2 sent invoices changed.");
    t.action?.onClick();
    expect(push).toHaveBeenCalledWith("/invoices/inv-3?saved=issued");
  });

  const draft = { ...one, invoiceId: "inv-5", invoiceNumber: "INV-5", fromStatus: "DRAFT" };
  const unsent = { ...one, invoiceId: "inv-6", invoiceNumber: "INV-6", emailed: undefined };

  it("W-3650: never emailed: no claim that the customer has it, and nothing to resend", () => {
    const t = orderEditSavedToast("Order updated", { invoicesRestated: [unsent] }, { push }) as any;
    expect(t.title).toBe("Saved. The invoice changed too.");
    expect(t.description).toBe("INV-6 changed from $41.50 to $44.50.");
    expect(t.action?.label).toBe("Open invoice");
    t.action?.onClick();
    expect(push).toHaveBeenCalledWith("/invoices/inv-6");
  });

  it("W-3650: one emailed, one not: only the emailed one is offered for resending; both are named", () => {
    const saved = { invoicesRestated: [unsent, one] };
    const t = orderEditSavedToast("Order updated", saved, { push }) as any;
    expect(t.title).toBe("Saved. The customer still has the earlier invoice.");
    expect(t.description).toBe(
      "INV-6 changed from $41.50 to $44.50. INV-3 changed from $41.50 to $44.50.",
    );
    t.action?.onClick();
    expect(push).toHaveBeenCalledWith("/invoices/inv-3?saved=issued");
  });

  it("W-3650: several never emailed: a count that doesn't say sent", () => {
    const rows = [unsent, { ...unsent, invoiceId: "inv-7", invoiceNumber: "INV-7" }];
    const t = orderEditSavedToast("Order updated", { invoicesRestated: rows }, { push }) as any;
    expect(t.title).toBe("Saved. The invoices changed too.");
    expect(t.description).toBe("2 issued invoices changed.");
  });

  it("W-3086: a draft that changed too: its own words, and Open invoice", () => {
    const t = orderEditSavedToast("Order updated", { invoicesRestated: [draft] }, { push }) as any;
    expect(t.title).toBe("Saved. The draft invoice changed too.");
    expect(t.description).toBe("INV-5 changed from $41.50 to $44.50.");
    expect(t.action?.label).toBe("Open invoice");
    t.action?.onClick();
    expect(push).toHaveBeenCalledWith("/invoices/inv-5");
  });

  it("W-3086: beside a sent invoice the draft is named too, and the sent one keeps the title and the control", () => {
    const saved = { invoicesRestated: [draft, one] };
    const t = orderEditSavedToast("Order updated", saved, { push }) as any;
    expect(t.title).toBe("Saved. The customer still has the earlier invoice.");
    expect(t.description).toBe(
      "INV-5 changed from $41.50 to $44.50. INV-3 changed from $41.50 to $44.50.",
    );
    t.action?.onClick();
    expect(push).toHaveBeenCalledWith("/invoices/inv-3?saved=issued");
  });

  it("W-2591: says where the money went, in one short sentence each", () => {
    const say = (rows: any[]) =>
      (orderEditSavedToast("Order updated", { invoicesRestated: rows }, { push }) as any)
        .description;
    const paid = { ...one, totalBefore: 100, totalAfter: 30 };
    expect(say([{ ...paid, creditCreated: 70 }])).toBe(
      "INV-3 changed from $100.00 to $30.00. $70.00 is now customer credit.",
    );
    expect(say([{ ...paid, creditReturned: 50, creditCreated: 20 }])).toBe(
      "INV-3 changed from $100.00 to $30.00. $50.00 of applied credit went back to the customer. $20.00 is now customer credit.",
    );
    expect(say([{ ...one, totalBefore: 60, totalAfter: 100, creditUsed: 40 }])).toBe(
      "INV-3 changed from $60.00 to $100.00. $40.00 of this invoice's credit was used.",
    );
    expect(say([{ ...one, totalBefore: 30, totalAfter: 70, creditUsed: 20, memoUsed: 20 }])).toBe(
      "INV-3 changed from $30.00 to $70.00. $20.00 of this invoice's credit was used. $20.00 of a credit memo was used.",
    );
    // several invoices: the sums
    expect(
      say([
        { ...paid, creditCreated: 0.1 },
        { ...paid, invoiceId: "inv-4", creditCreated: 0.2 },
      ]),
    ).toBe("2 sent invoices changed. $0.30 is now customer credit.");
  });

  it("W-2591: an overpaid invoice whose total stayed still says its extra became credit, not 'from $41.50 to $41.50'", () => {
    const same = { ...one, totalAfter: 41.5, creditCreated: 10 };
    const t = orderEditSavedToast("Order updated", { invoicesRestated: [same] }, { push }) as any;
    expect(t).toEqual({
      title: "Order updated",
      description: "$10.00 is now customer credit.",
      variant: "success",
    });
  });

  it("invoiceOutOfStep still wins over restated", () => {
    const t = orderEditSavedToast(
      "Order updated",
      {
        invoiceOutOfStep: { invoiceId: "inv-9", reason: "UNLINKED_LINE" },
        invoicesRestated: [one],
      },
      { push },
    );
    expect(t.title).toBe("Saved. The invoice was not updated. Open the invoice.");
  });

  it("an empty or null list is today's success toast", () => {
    for (const invoicesRestated of [[], null]) {
      expect(orderEditSavedToast("Order updated", { invoicesRestated }, { push })).toEqual({
        title: "Order updated",
        variant: "success",
      });
    }
  });

  it("a status-only entry (same total) is today's success toast, never 'from $41.50 to $41.50'", () => {
    const same = { ...one, toStatus: "OVERDUE", totalAfter: 41.5 };
    expect(orderEditSavedToast("Order updated", { invoicesRestated: [same] }, { push })).toEqual({
      title: "Order updated",
      variant: "success",
    });
  });
});

it("W-2783: another invoice's payment or credit can't move yet: its own sentence, and it opens that invoice", () => {
  const push = jest.fn();
  const invoiceOutOfStep = { invoiceId: "inv-1", reason: "OTHER_INVOICE_KEPT" as const };
  const invoices = [
    { id: "inv-1", status: "SENT" },
    { id: "inv-2", status: "DRAFT" },
  ];
  const toast = orderEditSavedToast("Saved", { invoiceOutOfStep }, { push }, { invoices });
  expect(toast.title).toBe(
    "Saved, but not every change. A payment or credit on another invoice can't move yet. Check the order.",
  );
  expect(toast.variant).toBe("warning");
  toast.action!.onClick();
  expect(push).toHaveBeenCalledWith("/invoices/inv-1");
});

const INVOICE_NOT_UPDATED = "Saved. The invoice was not updated. Open the invoice.";
it("W-2938: a moved draft is named beside one that was not updated", () => {
  const toast = orderEditSavedToast(
    "Saved",
    {
      invoiceOutOfStep: { invoiceId: "inv-9", reason: "RESYNC_BAILED" },
      invoicesRestated: [
        {
          invoiceId: "inv-1",
          invoiceNumber: "INV-1",
          fromStatus: "DRAFT",
          toStatus: "DRAFT",
          totalBefore: 125,
          totalAfter: 136,
        },
      ],
    },
    { push: () => {} },
  );
  expect(toast.title).toBe(INVOICE_NOT_UPDATED);
  expect(toast.description).toBe("INV-1 changed from $125.00 to $136.00.");
});

/** W-3803: beside a return, a lower price on a line an earlier credit covers is not taken. The toast says so. */
describe("orderEditSavedToast (W-3803 a price that wasn't taken)", () => {
  const push = jest.fn();
  const line = (more: object = {}) => ({
    id: "l1",
    productName: "Tea",
    unitPrice: 45,
    originalUnitPrice: 50,
    cancelled: false,
    ...more,
  });
  const saved = (unitPrice: number | string) => ({ lineItems: [{ id: "l1", unitPrice }] });
  const NOT_TAKEN = "Saved, but the price stays as it was for Tea.";

  it("the line still has its old price: one warning names it", () => {
    const t = orderEditSavedToast("Order updated", saved("50.00"), { push }, undefined, [line()]);
    expect(t).toEqual({ title: NOT_TAKEN, variant: "warning" });
  });

  it("two lines: both are named", () => {
    const lineItems = ["l1", "l2"].map((id) => ({ id, unitPrice: 50 }));
    const typed = [line(), line({ id: "l2", productName: "Mugs" })];
    const t = orderEditSavedToast("Order updated", { lineItems }, { push }, undefined, typed);
    expect(t.title).toBe("Saved, but the price stays as it was for Tea, Mugs.");
  });

  it("an invoice changed too: the sentence follows the invoice's own", () => {
    const row = {
      invoiceId: "inv-3",
      invoiceNumber: "INV-3",
      totalBefore: 100,
      totalAfter: 80,
      emailed: false,
    };
    const res = { ...saved(50), invoicesRestated: [row] } as never;
    const t = orderEditSavedToast("Order updated", res, { push }, undefined, [line()]);
    expect(t.description).toBe(`INV-3 changed from $100.00 to $80.00. ${NOT_TAKEN}`);
  });

  it("the invoice was not updated: the sentence stands under that title", () => {
    const invoiceOutOfStep = { invoiceId: "inv-9", reason: "RESYNC_BAILED" as const };
    const res = { ...saved(50), invoiceOutOfStep };
    const t = orderEditSavedToast("Order updated", res, { push }, undefined, [line()]);
    expect(t.title).toBe("Saved. The invoice was not updated. Open the invoice.");
    expect(t.description).toBe(NOT_TAKEN);
  });

  it.each([
    ["the price was taken", saved(45), [line()]],
    ["no price was typed", saved(50), [line({ unitPrice: 50 })]],
    ["the line was taken off", saved(50), [line({ cancelled: true })]],
    ["the answer names no lines", {}, [line()]],
    ["there was no return in the save", saved(50), undefined],
  ])("%s: today's success toast", (_n, res, typed) => {
    const t = orderEditSavedToast("Order updated", res, { push }, undefined, typed);
    expect(t).toEqual({ title: "Order updated", variant: "success" });
  });
});

it("W-3662: the moved sentence follows the toast's own words, which stay; without one the toast is untouched", () => {
  const out = { invoiceOutOfStep: { invoiceId: "inv-9", reason: "UNLINKED_LINE" as const } };
  const t = orderEditSavedToast("Order updated", out, { push: jest.fn() });
  expect(withMovedNote(t, "Moved.")).toEqual({ ...t, description: "Moved.", duration: 15000 });
  expect(withMovedNote({ ...t, description: "Kept." }, "Moved.").description).toBe("Kept. Moved.");
  expect(withMovedNote(t, "")).toBe(t);
});
