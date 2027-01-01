import { createMockPrisma } from "../testing/prisma-mock";
import { findLinesBeforePack, summarizeLinesBeforePack } from "./lines-before-pack-report";

const SOLD = new Date("2026-03-05T09:00:00Z");
const ANSWERED = new Date("2026-03-10T15:00:00Z");

interface World {
  line: Record<string, unknown>;
  cost?: number;
  answer?: { reading: string; costAnswer?: string };
}

/** One line of a product in 12s, sold on 5 March, made-up figures; the answer, if any, came on 10 March. */
async function list({ line, cost = 2, answer }: World) {
  const prisma = createMockPrisma();
  prisma.product.findMany.mockResolvedValue([
    { id: "p1", unitsPerBox: 12, costingMethod: "AVERAGE", standardCost: null, averageCost: cost },
  ]);
  const written = new Date("2026-01-01T00:00:00Z");
  prisma.stockMovement.findMany.mockResolvedValue([
    { productId: "p1", effectiveAt: written, createdAt: written, avgCostAfter: cost, notes: null },
  ]);
  prisma.auditLog.findMany.mockResolvedValue(
    answer ? [{ id: "a1", entityId: "p1", createdAt: ANSWERED, meta: { ...answer, to: 12 } }] : [],
  );
  const item = {
    id: "line-1",
    productId: "p1",
    subtotal: 300,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    unitLabel: null,
    createdAt: SOLD,
    product: { unitsPerBox: 12 },
    ...line,
  };
  const issueDate = new Date("2026-03-05T00:00:00Z");
  prisma.invoice.findMany.mockResolvedValue([
    { id: "inv-1", invoiceNumber: "INV-1", issueDate, items: [item] },
  ]);
  return findLinesBeforePack(prisma as any);
}

describe("W-1999: the list of sold lines whose cost no record settles", () => {
  it("a pack nobody answered for: the reports' cost and the cost if the qty was boxes", async () => {
    const rows = await list({ line: { qty: 10 } });
    expect(rows).toEqual([
      {
        invoiceId: "inv-1",
        invoiceNumber: "INV-1",
        issueDate: "2026-03-05",
        lineId: "line-1",
        productId: "p1",
        qty: 10,
        pack: 12,
        why: "pack never answered",
        saleAmount: 300,
        costInReports: 20,
        costOtherwise: 240,
      },
    ]);
    expect(summarizeLinesBeforePack(rows)[0]).toBe(
      "sold for 300.00  cost in the reports 20.00  cost if every line reads the other way 240.00",
    );
  });

  it.each([
    ["Boxes", "box", 10, 2, 20, 240],
    ["Pieces", "piece", 24, 12, 288, 24],
  ])("answered %s later, the cost not asked: both costs", async (_n, reading, qty, cost, a, b) => {
    const [row] = await list({ line: { qty }, cost, answer: { reading } });
    expect(row).toMatchObject({ why: "cost not answered", costInReports: a, costOtherwise: b });
  });

  it.each([
    ["answered for its cost", { qty: 10 }, { reading: "box", costAnswer: "piece" }],
    [
      "made after the answer",
      { qty: 10, createdAt: new Date("2026-03-12T09:00:00Z") },
      { reading: "box" },
    ],
    ["in its own unit", { qty: 10, unitLabel: "Each" }, undefined],
  ])("leaves out a line %s", async (_what, line, answer) => {
    expect(await list({ line, answer })).toEqual([]);
  });

  it("an empty list has totals of 0.00", () => {
    expect(summarizeLinesBeforePack([])[0]).toMatch(/0\.00.*0\.00.*0\.00/);
  });
});
