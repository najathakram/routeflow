import { PaymentAllocationController } from "./payment-allocation.controller";

/** W-1503 A3: POST /invoices/payments/preview hands the body to the preview and returns its answer. */
describe("PaymentAllocationController.preview (W-1503 A3)", () => {
  it("returns the service's plan for the body", async () => {
    const plan = { ok: true, rows: [] };
    const allocation = { preview: jest.fn().mockResolvedValue(plan) };
    const controller = new PaymentAllocationController(allocation as never, {} as never);
    const dto = { customerId: "c1", totalAmount: 10 } as never;
    await expect(controller.preview(dto)).resolves.toBe(plan);
    expect(allocation.preview).toHaveBeenCalledWith(dto);
  });
});

/** W-2957: GET /invoices/payments/methods?customerId= also says how that customer last paid. */
describe("PaymentAllocationController.methods (W-2957)", () => {
  const user = { tenantId: "t1" } as never;
  const build = () => {
    const allocation = { lastMethod: jest.fn().mockResolvedValue("CHECK") };
    const policies = { resolve: jest.fn().mockResolvedValue(undefined) };
    return {
      allocation,
      controller: new PaymentAllocationController(allocation as never, policies as never),
    };
  };

  it("adds the customer's last method to the business's list", async () => {
    const { controller, allocation } = build();
    await expect(controller.methods(user, "c1")).resolves.toMatchObject({
      defaultMethod: null,
      lastMethod: "CHECK",
    });
    expect(allocation.lastMethod).toHaveBeenCalledWith("c1");
  });

  it.each([undefined, "", ["c1", "c2"] as never])(
    "with no single customer (%p) answers exactly as before",
    async (customerId) => {
      const { controller, allocation } = build();
      expect(Object.keys(await controller.methods(user, customerId)).sort()).toEqual([
        "defaultMethod",
        "methods",
      ]);
      expect(allocation.lastMethod).not.toHaveBeenCalled();
    },
  );
});
