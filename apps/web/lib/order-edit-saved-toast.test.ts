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
});
