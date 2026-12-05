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
