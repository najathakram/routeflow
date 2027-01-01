/**
 * W-1504 PR-5c (R9 amended, R-655): the Set cost doors hand a support session's operator to the service, so the
 * `product.cost-changed` row names who really wrote (set-cost-audit.db.spec.ts proves the row itself). A staff token
 * hands null. The stock-count commit passes the whole token through, so its impersonatedBy travels with it.
 */
import { InventoryController } from "./inventory.controller";

describe("InventoryController Set cost doors pass the impersonator (W-1504 PR-5c)", () => {
  const service = {
    setCostBasis: jest.fn().mockResolvedValue({}),
    bulkSetCostBasis: jest.fn().mockResolvedValue({}),
    commitStockCountSession: jest.fn().mockResolvedValue({}),
  };
  const ctrl = new InventoryController(service as never, {} as never, {} as never, {} as never);

  beforeEach(() => jest.clearAllMocks());

  it("single Set cost: a support token hands its operator, a staff token hands null; both hand who asks (W-3902)", async () => {
    const support = { id: "user-1", impersonatedBy: "sa-1" } as never;
    const staff = { id: "user-1" } as never;
    await ctrl.setCostBasis("p-1", { unitCost: 4 } as never, support);
    await ctrl.setCostBasis("p-1", { unitCost: 4 } as never, staff);

    expect(service.setCostBasis.mock.calls).toEqual([
      ["p-1", { unitCost: 4 }, "user-1", "sa-1", support],
      ["p-1", { unitCost: 4 }, "user-1", null, staff],
    ]);
  });

  it("bulk Set cost: a support token hands its operator, a staff token hands null", async () => {
    const dto = { items: [{ productId: "p-1", unitCost: 4 }] } as never;
    await ctrl.bulkSetCostBasis(dto, { id: "user-1", impersonatedBy: "sa-2" });
    await ctrl.bulkSetCostBasis(dto, { id: "user-1" });

    expect(service.bulkSetCostBasis.mock.calls).toEqual([
      [dto, "user-1", "sa-2"],
      [dto, "user-1", null],
    ]);
  });

  it("stock-count commit: the token, impersonator included, reaches the service", async () => {
    const user = { sub: "user-1", impersonatedBy: "sa-3" };
    await ctrl.commitStockCountSession("s-1", {} as never, user);

    expect(service.commitStockCountSession).toHaveBeenCalledWith("s-1", {}, user);
  });
});
