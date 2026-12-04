import { syncInvoicesAfterEdit, withEditNotices } from "./order-edit-invoice-sync";

/**
 * B1659 A-10 (decision, post-commit race): a post-delivery edit whose in-place restatement returns null on an order
 * that HAS a live invoice is never silent. It returns the typed `invoiceOutOfStep` marker and logs ERROR once; it never
 * throws (the edit already committed).
 */
function deps(resync: unknown, live: { id: string } | null) {
  const invoices = {
    resyncOrderInvoicesForEdit: jest.fn().mockResolvedValue(resync),
    reconcileOrderDraftInvoice: jest.fn(),
    followPartialPrices: jest.fn().mockResolvedValue({ issuedPartialsUnchanged: [] }),
  };
  const logger = { error: jest.fn() };
  const db = { invoice: { findFirst: jest.fn().mockResolvedValue(live) } };
  return { invoices, logger, db };
}
const postDelivery = { postDeliveryEdit: true, skipInPlaceResync: false };

describe("syncInvoicesAfterEdit: a null resync on a post-delivery edit is reported (B1659 A-10)", () => {
  it("returns invoiceOutOfStep with the invoice id and reason, and logs ERROR once", async () => {
    const d = deps(null, { id: "inv-1" });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      "u-1",
      true,
      {
        db: d.db,
        logger: d.logger,
      },
    );
    expect(res.invoiceOutOfStep).toEqual({ invoiceId: "inv-1", reason: "RESYNC_BAILED" });
    expect(d.logger.error).toHaveBeenCalledTimes(1);
    expect(d.logger.error.mock.calls[0][0]).toContain("inv-1");
    // the edit response carries it beside the order
    expect(withEditNotices({ id: "ord-1" }, res)).toEqual({
      id: "ord-1",
      invoiceOutOfStep: { invoiceId: "inv-1", reason: "RESYNC_BAILED" },
    });
  });

  it("no live invoice: nothing to update, no marker, no log (guard)", async () => {
    const d = deps(null, null);
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      null,
      false,
      {
        db: d.db,
        logger: d.logger,
      },
    );
    expect(res.invoiceOutOfStep).toBeUndefined();
    expect(d.logger.error).not.toHaveBeenCalled();
  });

  it("a rebuilt restatement: no marker (guard)", async () => {
    const d = deps([{ id: "inv-1" }], { id: "inv-1" });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      null,
      true,
      {
        db: d.db,
        logger: d.logger,
      },
    );
    expect(res).toEqual({ issuedPartialsUnchanged: [] });
    expect(withEditNotices({ id: "ord-1" }, res)).toEqual({ id: "ord-1" });
    expect(d.logger.error).not.toHaveBeenCalled();
  });

  it("a part-in-step order (skip true) is not a bail: no marker (guard)", async () => {
    const d = deps(null, { id: "inv-1" });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      { postDeliveryEdit: true, skipInPlaceResync: true },
      null,
      false,
      { db: d.db, logger: d.logger },
    );
    expect(res.invoiceOutOfStep).toBeUndefined();
    expect(d.invoices.resyncOrderInvoicesForEdit).not.toHaveBeenCalled();
  });
});
