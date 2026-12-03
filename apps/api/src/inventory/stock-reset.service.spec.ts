/**
 * Row 562 S2a (Lens condition 3): the preview's stock values follow `maySeeCost`. A viewer who may not see cost gets
 * null, never 0, for valueBefore and valueAfter; the sample rows carry quantities only, never a money value.
 */
import { UserRole } from "@prisma/client";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import { StockResetService } from "./stock-reset.service";

jest.mock("../auth/permissions/operator-denied-groups", () => ({
  operatorDeniedGroups: jest.fn(),
}));
const denied = operatorDeniedGroups as jest.MockedFunction<typeof operatorDeniedGroups>;

const TENANT = "tenant-acme";
const product = {
  id: "p1",
  name: "Cola",
  kind: "STANDARD",
  isActive: true,
  isTobacco: false,
  currentStock: 10,
  averageCost: 2,
  standardCost: null,
  costingMethod: "AVCO",
  unitsPerBox: null,
  unit: "",
  packLabel: null,
  baseUnitLabel: null,
  units: [],
  variants: [],
};

function service() {
  const db = {
    product: {
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([product]),
    },
    stockCountLine: { findMany: jest.fn().mockResolvedValue([]) },
    order: { count: jest.fn().mockResolvedValue(0) },
    stockAlert: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    user: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const prisma = { getTenantId: () => TENANT, forTenant: () => db };
  return new StockResetService(prisma as any);
}

const body = {
  scope: { kind: "chosen", categories: [], includeUncategorized: false, productIds: ["p1"] },
  target: { qty: 4, unitLabel: null },
  includeInactive: false,
} as any;
const operator = { sub: "u1", role: UserRole.OPERATOR, tenantId: TENANT } as any;

describe("Row 562 S2a - the preview's values follow maySeeCost", () => {
  it("an operator who may see cost gets the values (10 x 2 before, 4 x 2 after)", async () => {
    denied.mockResolvedValue([]);
    const p = await service().preview(operator, body);
    expect([p.valueBefore, p.valueAfter]).toEqual([20, 8]);
  });

  it("an operator denied PRICING gets null, never 0, and the sample rows carry no money", async () => {
    denied.mockResolvedValue(["PRICING"] as any);
    const p = await service().preview(operator, body);
    expect(p.valueBefore).toBeNull();
    expect(p.valueAfter).toBeNull();
    expect(p.sample).toHaveLength(1);
    expect(Object.keys(p.sample[0]).sort()).toEqual([
      "current",
      "delta",
      "name",
      "productId",
      "target",
    ]);
    expect(p.unitsRemoved).toBe(6);
  });
});
