import { Prisma } from "@prisma/client";
import { createMockPrisma } from "../testing/prisma-mock";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";
import { decrementStockForSale, settleStockForEdit } from "./order-stock";

/** W-3345: the shelf moves by the pack each line was sold in. An empty `packAtSale` on any line of a product = as before. */
const deps = { logger: { warn: jest.fn() }, tenantId: "t-1" };
const line = (id: string, qty: number, packAtSale: number | null, over: object = {}) => ({
  ...{ id, productId: "p1", qty, packAtSale, boxes: null, pieces: null, unitsPerBox: null },
  ...over,
});
const own6 = { unitsPerBox: 6 };
type Line = ReturnType<typeof line>;

function shelf(currentStock: number, unitsPerBox: number | null) {
  const p = { id: "p1", name: "Water", currentStock, unitsPerBox };
  const tx: any = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    orderItem: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    product: {
      findMany: async () => [p],
      findFirst: async () => ({ costingMethod: "AVCO", averageCost: new Prisma.Decimal(2) }),
      update: async ({ data }: any) => {
        p.currentStock = Number(data.currentStock);
        return { ...p, currentStock: new Prisma.Decimal(p.currentStock) };
      },
    },
    stockLot: { findMany: async () => [] },
    stockMovement: { create: async () => ({ id: "m" }) },
  };
  return { p, tx: wireStockHelper(createMockPrisma(), { stateOf: () => [p] }).wrapTx(tx) };
}
/** What the save puts back (+) or takes (-). */
async function edit(
  held: Line[],
  final: Line[],
  pack: number | null,
  stock = 1000,
  role = "ADMIN",
) {
  const { p, tx } = shelf(stock, pack);
  await settleStockForEdit(deps, tx, { id: "o", status: "PENDING" }, held, final, { role } as any);
  return p.currentStock - stock;
}

describe("W-3345: an edit moves the shelf by the pack the line was sold in", () => {
  it.each([
    ["10 to 7, sold at 24, pack now 12", [line("a", 10, 24)], [line("a", 7, 24)], 12, 72],
    ["10 to 7, sold at 24, pack removed", [line("a", 10, 24)], [line("a", 7, 24)], null, 72],
    ["taken off, sold at 24, pack now 12", [line("a", 10, 24)], [], 12, 240],
    // as before: nothing known, no pack at the sale, or one line of the product not known
    ["not known", [line("a", 10, null)], [line("a", 7, null)], 12, 36],
    ["sold with no pack", [line("a", 10, 1)], [line("a", 7, 1)], 12, 36],
    [
      "beside a line not known",
      [line("a", 10, 24)],
      [line("a", 7, 24), line("b", 2, null)],
      12,
      12,
    ],
    ["own pack wins", [line("a", 10, 24, own6)], [line("a", 7, 24, own6)], 12, 18],
  ] as Array<[string, Line[], Line[], number | null, number]>)(
    "%s",
    async (_name, held, final, pack, back) => expect(await edit(held, final, pack)).toBe(back),
  );

  it.each([20, 10])(
    "a customer raises 6 packs of 24 to 7, pack now 12, %s on the shelf: refused only where it was before",
    async (stock) => {
      const save = edit([line("a", 6, 24)], [line("a", 7, 24)], 12, stock, "CUSTOMER");
      if (stock === 10) await expect(save).rejects.toMatchObject({ status: 409 });
      else expect(await save).toBe(-24);
    },
  );

  it.each([20, 10])("a draft of 1 pack of 24 becomes a sale, %s on the shelf", async (stock) => {
    const { p, tx } = shelf(stock, 12);
    const event = { orderId: "o", notes: "PROMOTE", performedById: null };
    const sale = decrementStockForSale(deps, tx, [line("a", 1, 24)], false, event);
    if (stock === 10) await expect(sale).rejects.toMatchObject({ status: 409 });
    else expect((await sale, p.currentStock)).toBe(-4);
  });
});
