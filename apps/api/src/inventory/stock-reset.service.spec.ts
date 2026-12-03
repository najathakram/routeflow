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
  trackedCategoryId: null as string | null,
  currentStock: 10,
  averageCost: 2,
  standardCost: null as number | null,
  costingMethod: "AVCO",
  unitsPerBox: null,
  unit: "",
  packLabel: null,
  baseUnitLabel: null,
  units: [],
  variants: [],
};

function service(rows: Array<typeof product> = [product], lastAudit: unknown = null) {
  const db = {
    product: {
      count: jest.fn().mockResolvedValue(rows.length),
      findMany: jest.fn().mockResolvedValue(rows),
    },
    stockCountLine: { findMany: jest.fn().mockResolvedValue([]) },
    order: { count: jest.fn().mockResolvedValue(0) },
    stockAlert: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { findFirst: jest.fn().mockResolvedValue(lastAudit) },
    user: { findFirst: jest.fn().mockResolvedValue({ username: "ops" }) },
  };
  const prisma = { getTenantId: () => TENANT, forTenant: () => db };
  return Object.assign(new StockResetService(prisma as any), { db });
}

const body = {
  scope: {
    kind: "chosen",
    categories: [],
    includeUncategorized: false,
    productIds: [] as string[],
  },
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

describe("Row 562 S2a round 2 - regulated count, cost rule, last reset", () => {
  beforeEach(() => denied.mockResolvedValue([]));

  it("R1: a tracked-category product counts as regulated even when isTobacco is false", async () => {
    const tracked = { ...product, id: "p2", name: "Vape", trackedCategoryId: "tc-1" };
    const tobacco = { ...product, id: "p3", name: "Cigars", isTobacco: true };
    const p = await service([product, tracked, tobacco]).preview(operator, body);
    expect(p.regulatedCount).toBe(2);
  });

  it("R2: the value uses the shared effective unit cost (STANDARD with no standard cost falls back to average)", async () => {
    const std = { ...product, costingMethod: "STANDARD", standardCost: 3, averageCost: 2 };
    const stdNoCost = { ...product, id: "p4", costingMethod: "STANDARD", standardCost: null };
    const p = await service([std, stdNoCost]).preview(operator, body);
    expect([p.valueBefore, p.valueAfter]).toEqual([10 * 3 + 10 * 2, 4 * 3 + 4 * 2]);
  });

  it("L2: the last reset's user read is pinned to the tenant", async () => {
    const svc = service([product], { createdAt: new Date("2026-12-01T00:00:00Z"), userId: "u9" });
    const p = await svc.preview(operator, body);
    expect(p.lastReset).toEqual({ at: "2026-12-01T00:00:00.000Z", byName: "ops" });
    expect(svc.db.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "u9", tenantId: TENANT } }),
    );
  });
});
