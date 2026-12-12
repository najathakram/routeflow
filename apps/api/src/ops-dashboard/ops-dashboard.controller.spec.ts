import { PERMISSION_MAP } from "../auth/permissions/permission-map.pinned";
import { mayReadCostRows } from "../audit/audit.controller";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { OpsDashboardController } from "./ops-dashboard.controller";

jest.mock("../audit/audit.controller", () => ({ mayReadCostRows: jest.fn() }));
jest.mock("../common/tenant-time-zone", () => ({
  tenantTimeZone: jest.fn().mockResolvedValue(null),
}));

const valuation = {
  totalValue: 48210.5,
  missingCostCount: 3,
  productCount: 9,
  missingCostProducts: [{ id: "p" }],
};
const make = () => {
  const inventory = { getValuation: jest.fn().mockResolvedValue(valuation) };
  const ctrl = new OpsDashboardController({ forTenant: jest.fn() } as never, inventory as never);
  return { ctrl, inventory };
};
const user = { id: "u", role: "OPERATOR", tenantId: "t" } as never;

describe("OpsDashboardController", () => {
  it("stock-value refuses a caller who may not see cost (PRICING denied, or groups not read: fail closed)", async () => {
    (mayReadCostRows as jest.Mock).mockResolvedValue(false);
    const { ctrl, inventory } = make();
    await expect(ctrl.stockValue(user)).rejects.toEqual(permissionDeniedException(["PRICING"]));
    expect(inventory.getValuation).not.toHaveBeenCalled();
  });
  it("stock-value equals getValuation() and drops the product list", async () => {
    (mayReadCostRows as jest.Mock).mockResolvedValue(true);
    expect(await make().ctrl.stockValue(user)).toEqual({
      totalValue: 48210.5,
      missingCostCount: 3,
      productCount: 9,
    });
  });
  it("each handler carries its pinned word", () => {
    const words: Record<string, string> = {
      openPurchaseOrders: "CATALOG",
      stockValue: "PRICING",
      routeFillRate: "ORDERS",
      dueToday: "ORDERS",
    };
    for (const [m, w] of Object.entries(words)) {
      expect(PERMISSION_MAP[`OpsDashboardController.${m}`]).toBe(w);
      const meta = Reflect.getMetadataKeys(OpsDashboardController.prototype[m as "dueToday"]);
      expect(meta.length).toBeGreaterThan(0);
    }
  });
});
