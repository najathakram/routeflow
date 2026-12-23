import { invoiceUpdateFromOrderHref } from "./invoice-update-link";
import { orderEditSavedToast } from "./order-edit-saved-toast";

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

  it("W-2783: an invoice that stayed as it is is named with its total, never a plain success", () => {
    const invoicesLeftAsIs = [
      { invoiceId: "inv-7", invoiceNumber: "INV-7", total: 100 },
      { invoiceId: "inv-8", invoiceNumber: "INV-8", total: 50 },
    ];
    const t = orderEditSavedToast("Order updated", { invoicesLeftAsIs }, { push }) as any;
    expect(t).toMatchObject({
      title: "Saved. Not every invoice could change.",
      description: "INV-7 stays at $100.00. INV-8 stays at $50.00.",
      variant: "warning",
      action: { label: "Open invoice" },
    });
    t.action.onClick();
    expect(push).toHaveBeenLastCalledWith("/invoices/inv-7");
    // beside one that did change: that one keeps its title, and both are named
    const both = { invoicesLeftAsIs: [invoicesLeftAsIs[1]], invoicesRestated: [one] };
    const b = orderEditSavedToast("Order updated", both, { push }) as any;
    expect(b.title).toBe("Saved. The customer still has the earlier invoice.");
    expect(b.description).toContain("INV-8 stays at $50.00.");
  });

  it("W-2783: the sheet's own draft, saved at another total than shown, is named with its new one", () => {
    const draft = {
      invoiceId: "inv-2",
      invoiceNumber: "INV-2",
      total: 190,
      changed: true as const,
    };
    const alone = orderEditSavedToast("Order updated", { invoicesLeftAsIs: [draft] }, { push });
    expect(alone).toMatchObject({
      title: "Saved. The invoice total changed.",
      description: "INV-2 is now at $190.00.",
      variant: "warning",
    });
    const stays = { invoiceId: "inv-7", invoiceNumber: "INV-7", total: 100 };
    const both = { invoicesLeftAsIs: [stays, draft] };
    expect(orderEditSavedToast("Order updated", both, { push })).toMatchObject({
      title: "Saved. Not every invoice could change.",
      description: "INV-7 stays at $100.00. INV-2 is now at $190.00.",
    });
  });

  it("W-2783: an order total other than the sheet showed is said, alone and beside the invoices", () => {
    const orderTotalChangedTo = 210;
    expect(orderEditSavedToast("Order updated", { orderTotalChangedTo }, { push })).toEqual({
      title: "Saved. The order total changed.",
      description: "The order total is now $210.00.",
      variant: "warning",
      duration: 15000,
    });
    const invoicesLeftAsIs = [
      { invoiceId: "inv-1", invoiceNumber: "INV-1", total: 110, changed: true as const },
    ];
    const named = { orderTotalChangedTo, invoicesLeftAsIs };
    expect(orderEditSavedToast("Order updated", named, { push })).toMatchObject({
      title: "Saved. The invoice total changed.",
      description: "INV-1 is now at $110.00. The order total is now $210.00.",
    });
    const restated = { orderTotalChangedTo, invoicesRestated: [one] };
    expect(orderEditSavedToast("Order updated", restated, { push })).toMatchObject({
      description: expect.stringContaining("The order total is now $210.00."),
    });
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
