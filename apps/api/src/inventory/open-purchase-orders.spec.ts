import { readOpenPurchaseOrders } from "./open-purchase-orders";

describe("readOpenPurchaseOrders", () => {
  it("open is SENT and PARTIAL, late by tenant day, drafts apart", async () => {
    const count = jest
      .fn()
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1);
    const db = { purchaseOrder: { count } } as never;
    const r = await readOpenPurchaseOrders(
      db,
      "America/Los_Angeles",
      new Date("2026-03-08T07:30:00Z"),
    );
    expect(r).toEqual({ open: 2, late: 1, drafts: 1 });
    const [open, late, drafts] = count.mock.calls.map((c) => c[0].where);
    expect(open).toEqual({ status: { in: ["SENT", "PARTIAL"] } });
    expect(late.status).toEqual(open.status);
    expect(late.expectedDate.lt.toISOString()).toBe("2026-03-07T00:00:00.000Z");
    expect(drafts).toEqual({ status: "DRAFT" });
  });
});
