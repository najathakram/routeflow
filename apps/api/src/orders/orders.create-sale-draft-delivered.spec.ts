import { buildOrdersService, operatorPayload } from "./testing/orders-service-harness";

/**
 * IF-1S.7 7b fix 4: a draft sale (`asDraft`) is never delivered on the spot. createSale refuses the pair, 400
 * ORDER_DRAFT_CANNOT_DELIVER_NOW (the code POST /orders gives a DRAFT with immediateDelivery), before the order is created.
 */
describe("OrdersService.createSale: asDraft with a delivery now (7b)", () => {
  const base = { customerId: "cust-1", items: [{ productId: "p1", qty: 2, unitPrice: 5 }] };

  async function setup() {
    const h = await buildOrdersService();
    const create = jest
      .spyOn(h.service, "create")
      .mockResolvedValue({ id: "ord-1", customerId: "cust-1", orderNumber: "ORD-1" } as never);
    return { h, create };
  }

  it("asDraft + deliveredNow is a 400 ORDER_DRAFT_CANNOT_DELIVER_NOW and nothing is created", async () => {
    const { h, create } = await setup();
    const err = await h.service
      .createSale({ ...base, asDraft: true, deliveredNow: true } as never, operatorPayload as never)
      .catch((e) => e);
    expect(err.getStatus?.()).toBe(400);
    expect(err.getResponse?.()).toMatchObject({ code: "ORDER_DRAFT_CANNOT_DELIVER_NOW" });
    expect(create).not.toHaveBeenCalled();
  });

  it("asDraft + a delivered-on day of today is the same 400 (it resolves to delivered now)", async () => {
    const { h, create } = await setup();
    const err = await h.service
      .createSale(
        {
          ...base,
          asDraft: true,
          deliveredNow: false,
          deliveredOn: new Date().toISOString().slice(0, 10),
        } as never,
        { ...operatorPayload, role: "TENANT_ADMIN" } as never,
      )
      .catch((e) => e);
    expect(err.getResponse?.()).toMatchObject({ code: "ORDER_DRAFT_CANNOT_DELIVER_NOW" });
    expect(create).not.toHaveBeenCalled();
  });

  it("asDraft with deliveredNow false saves the draft as before", async () => {
    const { h, create } = await setup();
    await h.service.createSale(
      { ...base, asDraft: true, deliveredNow: false } as never,
      operatorPayload as never,
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ status: "DRAFT" }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("a plain sale (no asDraft) that is delivered now is untouched", async () => {
    const { h, create } = await setup();
    await h.service.createSale({ ...base, deliveredNow: true } as never, operatorPayload as never);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ status: "PENDING" }),
      expect.anything(),
      expect.anything(),
    );
  });
});
