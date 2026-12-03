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
