/**
 * W-3902: a pack save says it marks the cost line it writes itself, and marks it. Without both, History couldn't tell that
 * line from a person's own change. Real Postgres: `cost-put-back.db.spec.ts`.
 */
import { Prisma } from "@prisma/client";
import { applyPackIntroduction } from "./pack-intro-apply";

jest.mock("../common/product-locks", () => ({ lockProductsForStock: jest.fn() }));
jest.mock("../common/db-locks", () => ({ advisoryXactLock: jest.fn() }));
jest.mock("../inventory/stock-count-seed", () => ({ findOpenCountConflicts: async () => [] }));
jest.mock("../inventory/stock-movements", () => ({ applyStockMovements: jest.fn() }));

const save = async (costingMethod: string, reading: string, costAnswer?: string) => {
  const rows: { action: string; meta: Record<string, unknown> }[] = [];
  const tx = {
    order: { findMany: async () => [] },
    stockLot: { findMany: async () => [], update: jest.fn() },
    auditLog: { create: async ({ data }: { data: never }) => void rows.push(data) },
    product: {
      findUniqueOrThrow: async () => ({
        currentStock: new Prisma.Decimal(50),
        averageCost: new Prisma.Decimal(3),
        standardCost: new Prisma.Decimal(3),
        costingMethod,
      }),
    },
  };
  await applyPackIntroduction(tx as never, {
    tenantId: "t1",
    productId: "p1",
    from: null,
    to: 10,
    reading: reading as never,
    costAnswer: costAnswer as never,
    mayPinCost: true,
    data: {},
    actorId: "u1",
  });
  return rows;
};

it.each([
  ["STANDARD", "piece", "box", ["product.cost-changed", "product.pack_introduced"]],
  ["STANDARD", "box", "piece", ["product.pack_introduced"]],
  ["AVCO", "piece", "box", ["product.pack_introduced"]],
  ["AVCO", "box", undefined, ["product.pack_introduced"]],
])("%s, stock %s, cost %s: %j", async (method, reading, costAnswer, actions) => {
  const rows = await save(method, reading, costAnswer);
  expect(rows.map((r) => r.action)).toEqual(actions);
  expect(rows[rows.length - 1].meta.marksCost).toBe(true);
  if (rows.length > 1)
    expect(rows[0].meta).toMatchObject({
      before: { standardCost: 3 },
      after: { standardCost: 0.3 },
      extra: { packSave: true },
    });
});
