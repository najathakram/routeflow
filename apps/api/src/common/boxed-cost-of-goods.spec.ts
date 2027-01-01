import { AnalyticsService } from "../analytics/analytics.service";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { createMockPrisma } from "../testing/prisma-mock";

/**
 * W-1999: what a line costs is its PIECES times the cost of a piece, in both profit reports and in what a return gives back.
 * Every row runs through the two services, as sold and with all of it returned. March 2026, made-up figures.
 */
const at = (marchDay: string) => new Date(`2026-03-${marchDay}Z`);
const SOLD = at("05T09:00");
const LATER = at("12T09:00");
const ANSWERED = at("10T15:00");
const OWN_STAMP = at("10T14:59:59.990"); // the answer's own rows are stamped just before it, in its transaction
const MEMO = at("20T12:00");
const ORDERED = { orderItem: { createdAt: SOLD, unitsPerBox: null } };
const SPLIT = { qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12 };

type Cost = { on: Date; written?: Date; cost: number; notes?: string };
const OLD = (cost: number): Cost => ({ on: new Date("2026-01-01T00:00Z"), cost });
const BILL = (day: string, written: Date): Cost => ({ on: at(`${day}T00:00`), written, cost: 1 });
const OWN = (cost: number): Cost => ({ on: OWN_STAMP, cost, notes: "Units per box set to 12" });
const PIN = (cost: number): Cost => ({
  on: OWN_STAMP,
  cost,
  notes: "Cost per box entered at pack of 12",
});
const answer = (reading: string, costAnswer?: string, to = 12, when = ANSWERED) => ({
  createdAt: when,
  meta: { reading, to, ...(costAnswer ? { costAnswer } : {}) },
});

interface Row {
  line: { qty: number } & Record<string, unknown>;
  made?: Date;
  /** The sale's own date in March. */
  day?: string;
  /** The product's pack today. */
  pack?: number | null;
  costs?: Cost[];
  todaysCost?: number;
  answers?: ReturnType<typeof answer>[];
  /** All of the line in today's pieces, as a full return puts them on the shelf. */
  pieces: number;
  cost: number;
  /** What a full return gives back, when not all of `cost`. */
  back?: number;
}

const TABLE: Record<string, Row> = {
  "Boxes at 15:00, bill dated today entered 16:00, 2 boxes sold 17:00": {
    line: SPLIT,
    made: at("10T17:00"),
    day: "10",
    costs: [OLD(12), BILL("10", at("10T16:00")), OWN(1)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "the same, 5 sold in their own unit": {
    line: { qty: 5, unitLabel: "Each" },
    made: at("10T17:00"),
    day: "10",
    costs: [OLD(12), BILL("10", at("10T16:00")), OWN(1)],
    answers: [answer("box")],
    pieces: 5,
    cost: 5,
  },
  "the same with a back-dated bill and a back-dated sale": {
    line: SPLIT,
    made: LATER,
    costs: [OLD(12), BILL("01", at("11T09:00")), OWN(1)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "unsplit line from before the answer, past bill entered after it": {
    line: { qty: 2 },
    costs: [OLD(12), BILL("01", at("11T09:00")), OWN(1)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "stock Boxes, cost One piece: unsplit 10 from before": {
    line: { qty: 10 },
    costs: [OLD(2), OWN(0.1667), PIN(2)],
    answers: [answer("box", "piece")],
    pieces: 120,
    cost: 240,
  },
  "stock Boxes, cost One piece: 2 split boxes entered later": {
    line: SPLIT,
    made: LATER,
    costs: [OLD(2), OWN(0.1667), PIN(2)],
    answers: [answer("box", "piece")],
    pieces: 24,
    cost: 48,
  },
  "stock Pieces, cost A box: 24 pieces at an old 12.00 a box": {
    line: { qty: 24, subtotal: 36 },
    costs: [OLD(12), PIN(1)],
    answers: [answer("piece", "box")],
    pieces: 24,
    cost: 24,
  },
  "own pack 12, product now 24": {
    line: { qty: 10, unitsPerBox: 12 },
    pack: 24,
    pieces: 120,
    cost: 240,
  },
  "own pack 12, product pack now empty": {
    line: { qty: 10, unitsPerBox: 12 },
    pack: null,
    pieces: 120,
    cost: 240,
  },
  "the answer's own cost row counts as after it": {
    line: SPLIT,
    made: LATER,
    day: "12",
    costs: [OLD(12), OWN(1)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "answered Boxes twice: the first answer's own row is from before the second": {
    line: { qty: 2 },
    day: "12",
    costs: [OLD(12), OWN(1)],
    answers: [answer("box"), answer("box", undefined, 12, at("15T09:00"))],
    pieces: 288,
    cost: 24,
  },
  "answered Boxes later: 2 boxes at the old 12.00 a box": {
    line: { qty: 2 },
    costs: [OLD(12), OWN(1)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "answered Boxes later, no cost from the sale day: today's cost of a piece": {
    line: { qty: 2 },
    costs: [],
    todaysCost: 1,
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "sold loose, answered Pieces later: the quantity as written": {
    line: { qty: 24 },
    costs: [OLD(1)],
    answers: [answer("piece")],
    pieces: 24,
    cost: 24,
  },
  "24 loose, pack 1 on the estimate, pack 4 with Pieces, then converted": {
    line: { qty: 24, unitsPerBox: 1, subtotal: 48 },
    made: LATER,
    pack: 4,
    costs: [OLD(1)],
    answers: [answer("piece", undefined, 4)],
    pieces: 24,
    cost: 24,
  },
  "2 boxes ordered and billed at pack 12, pack emptied, 12 again, Pieces": {
    line: { qty: 2, unitsPerBox: 12, ...ORDERED },
    costs: [OLD(1)],
    answers: [answer("piece")],
    pieces: 24,
    cost: 24,
  },
  "10 boxes of 12 at 2.00 a piece": {
    line: { qty: 10, unitsPerBox: 12 },
    pieces: 120,
    cost: 240,
  },
  "sold loose, pack set later with no answer: as live, never 288.00": {
    line: { qty: 24 },
    costs: [OLD(1)],
    pieces: 24,
    cost: 24,
    back: 2, // live: a return still reads today's pack, 24 of 288
  },
  "a stored pack of 1 and no answer: as live": {
    line: { qty: 24, unitsPerBox: 1 },
    costs: [OLD(1)],
    pieces: 24,
    cost: 24,
  },
  "a split line": { line: SPLIT, pieces: 24, cost: 48 },
  "a product with no pack": { line: { qty: 10 }, pack: null, pieces: 10, cost: 20 },
  "split line at pack 12, pack emptied, 12 again, Boxes": {
    line: SPLIT,
    costs: [OLD(1), OWN(0.0833)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "the same, unsplit 2 boxes with its own pack": {
    line: { qty: 2, unitsPerBox: 12 },
    costs: [OLD(1), OWN(0.0833)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "Boxes twice, split line sold between": {
    line: SPLIT,
    made: LATER,
    day: "12",
    costs: [OLD(12), OWN(1)],
    answers: [answer("box"), answer("box", undefined, 12, at("15T09:00"))],
    pieces: 24,
    cost: 24,
  },
  "pack emptied, 12 again, stock Pieces, cost A box": {
    line: SPLIT,
    costs: [OLD(1)],
    answers: [answer("piece", "box")],
    pieces: 24,
    cost: 24,
  },
  "5 loose pieces sold at pack 12, emptied, Boxes": {
    line: { qty: 5, boxes: 0, pieces: 5, unitsPerBox: 12 },
    costs: [OLD(1), OWN(0.0833)],
    answers: [answer("box")],
    pieces: 5,
    cost: 5,
  },
  "order of 24 loose, Pieces, then invoiced": {
    line: { qty: 24, unitsPerBox: 12, ...ORDERED },
    made: LATER,
    day: "12",
    costs: [OLD(1)],
    answers: [answer("piece")],
    pieces: 24,
    cost: 24,
  },
  "the same, the order line stored a pack of 1": {
    line: { qty: 24, unitsPerBox: 12, orderItem: { createdAt: SOLD, unitsPerBox: 1 } },
    made: LATER,
    day: "12",
    costs: [OLD(1)],
    answers: [answer("piece")],
    pieces: 24,
    cost: 24,
  },
  "the same, 10 billed": {
    line: { qty: 10, unitsPerBox: 12, ...ORDERED },
    made: LATER,
    day: "12",
    costs: [OLD(1)],
    answers: [answer("piece")],
    pieces: 10,
    cost: 10,
  },
  "estimate or duplicate of 24 loose, Pieces before the copy": {
    line: { qty: 24 },
    made: LATER,
    day: "12",
    costs: [OLD(1)],
    answers: [answer("piece")],
    pieces: 24,
    cost: 24,
  },
  "recurring template of 24 loose, Pieces, run": {
    line: { qty: 24, unitsPerBox: 12, invoice: { recurringInvoice: { createdAt: SOLD } } },
    made: LATER,
    day: "12",
    costs: [OLD(1)],
    answers: [answer("piece")],
    pieces: 24,
    cost: 24,
  },
  "weight 2.5 at 4.00, ordered, Pieces, billed": {
    line: { qty: 2.5, unitsPerBox: 12, ...ORDERED },
    made: LATER,
    day: "12",
    costs: [OLD(4)],
    answers: [answer("piece")],
    pieces: 2.5,
    cost: 10,
  },
  "a Case of 12 at 12.00 each, unit removed, Boxes": {
    line: { qty: 12, unitsPerBox: 12, unitLabel: "Case" },
    costs: [OLD(12), OWN(1)],
    answers: [answer("box")],
    pieces: 12,
    cost: 144,
  },
  "2 boxes ordered before Boxes, billed after": {
    line: { qty: 2, unitsPerBox: 12, ...ORDERED },
    made: LATER,
    day: "12",
    costs: [OLD(12), OWN(1)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "order of 24 loose, pack set with no answer, billed (sold at 36.00)": {
    line: { qty: 24, unitsPerBox: 12, subtotal: 36, ...ORDERED },
    made: LATER,
    day: "12",
    costs: [OLD(1)],
    pieces: 288,
    cost: 24,
  },
  "10 boxes, old cost row holds a box price 24.00": {
    line: { qty: 10, unitsPerBox: 12 },
    costs: [OLD(24)],
    pieces: 120,
    cost: 240,
  },
  "R-5892 split line at pack 12, pack emptied, 12 again, Boxes, then the price on the invoice corrected":
    {
      line: { ...SPLIT, updatedAt: LATER },
      costs: [OLD(1)],
      answers: [answer("box")],
      pieces: 24,
      cost: 24,
    },
  "R-5892 the same, stock Pieces, cost A box": {
    line: { ...SPLIT, updatedAt: LATER },
    costs: [OLD(1)],
    answers: [answer("piece", "box")],
    pieces: 24,
    cost: 24,
  },
  "line from before the answer, edited after it to a split": {
    line: { ...SPLIT, updatedAt: LATER, subtotal: 30 },
    costs: [OLD(12), OWN(1)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "24 pieces sold below half their cost, cost for a box": {
    line: { qty: 24, subtotal: 10 },
    costs: [OLD(12)],
    answers: [answer("piece", "box")],
    pieces: 24,
    cost: 24,
  },
  "R-5922 10 boxes of 2 at 30.00, a cost row that holds the box price 24.00": {
    line: { qty: 10, unitsPerBox: 2 },
    pack: 2,
    costs: [OLD(24)],
    pieces: 20,
    cost: 240,
  },
  "R-5922 10 boxes of 12 given for 0.00, a cost row that holds the box price": {
    line: { qty: 10, unitsPerBox: 12, subtotal: 0 },
    costs: [OLD(24)],
    pieces: 120,
    cost: 240,
  },
  "10 boxes of 3 at 37.00, a cost row that holds the box price 24.00": {
    line: { qty: 10, unitsPerBox: 3, subtotal: 370 },
    pack: 3,
    costs: [OLD(24)],
    pieces: 30,
    cost: 240,
  },
  "10 boxes of 2 at 30.00, cost 12.00 a piece": {
    line: { qty: 10, unitsPerBox: 2 },
    pack: 2,
    costs: [OLD(12)],
    pieces: 20,
    cost: 240,
  },
  "1 box of 5 sold at 50.00, no pack stored, cost for a box, Pieces later": {
    line: { qty: 1, subtotal: 50 },
    pack: 5,
    costs: [OLD(45)],
    answers: [answer("piece", "box", 5)],
    pieces: 1,
    cost: 45,
  },
  "1 box of 5 at 52.50, an average mixed from box and piece prices 19.80": {
    line: { qty: 1, unitsPerBox: 5, subtotal: 52.5 },
    pack: 5,
    costs: [OLD(19.8)],
    pieces: 5,
    cost: 19.8,
  },
  "10 boxes of 12 at 2.00 a piece sold for 163.00: still a piece cost": {
    line: { qty: 10, unitsPerBox: 12, subtotal: 163 },
    pieces: 120,
    cost: 240,
  },
  "and for 162.00: as stored": {
    line: { qty: 10, unitsPerBox: 12, subtotal: 162 },
    pieces: 120,
    cost: 20,
  },
  "10 boxes of a quote from before Boxes at 12, billed after it, product now at 24": {
    line: { qty: 10, subtotal: 400 },
    made: LATER,
    day: "12",
    pack: 24,
    costs: [OLD(2)],
    answers: [answer("box", "piece")],
    pieces: 120,
    cost: 240,
  },
  "split line at pack 12 sold for 10.00, pack emptied, 12 again, Boxes, then the line saved": {
    line: { ...SPLIT, updatedAt: LATER, subtotal: 10 },
    costs: [OLD(1)],
    answers: [answer("box")],
    pieces: 24,
    cost: 24,
  },
  "the same quote, which stored a pack of 1": {
    line: { qty: 10, unitsPerBox: 1, subtotal: 400 },
    made: LATER,
    day: "12",
    pack: 24,
    costs: [OLD(2)],
    answers: [answer("box", "piece")],
    pieces: 120,
    cost: 240,
  },
  "20 loose at pack 1, sold for 300.00, after a pack of 20 (Boxes) was set back to 1": {
    line: { qty: 20, unitsPerBox: 1 },
    made: LATER,
    day: "12",
    pack: 1,
    costs: [OLD(20), OWN(1)],
    answers: [answer("box", undefined, 20)],
    pieces: 20,
    cost: 20,
  },
  "24 loose on an open order, pack 4 set on the variants table, sold for 84.00": {
    line: { qty: 24, unitsPerBox: 4, subtotal: 84, ...ORDERED },
    made: LATER,
    day: "12",
    pack: 4,
    costs: [OLD(1)],
    answers: [answer("kept", undefined, 4)],
    pieces: 24,
    cost: 24,
  },
  "recurring 2 boxes of 12, set up before Boxes, pack emptied, then Pieces, next bill": {
    line: { ...SPLIT, invoice: { recurringInvoice: { createdAt: SOLD } } },
    made: LATER,
    day: "12",
    costs: [OLD(12), OWN(1)],
    answers: [answer("box"), answer("piece", undefined, 12, at("11T09:00"))],
    pieces: 24,
    cost: 24,
  },
};

/** The row as both services read it; `shelf` pieces of it came back on 20 March. */
function world(row: Row, shelf = 0) {
  const { line, made = SOLD, day = "05", pack = 12, costs = [OLD(2)], todaysCost = 2 } = row;
  const prisma = createMockPrisma();
  const item = {
    id: "line-1",
    productId: "p1",
    subtotal: 300,
    taxRate: 0,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    unitLabel: null,
    createdAt: made,
    updatedAt: made,
    product: { name: "Widget", isTobacco: false, unitsPerBox: pack },
    ...line,
  };
  const sale = { id: "inv-1", status: "SENT", orderId: "o1", customerId: "c1" };
  const invoice = { ...sale, issueDate: at(`${day}T00:00`), total: 300, taxAmount: 0 };
  prisma.invoice.findMany.mockImplementation(async (a: any) =>
    a.where.writtenOffAt ? [] : [{ ...invoice, items: [item] }],
  );
  prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 300, taxAmount: 0 } });
  prisma.product.findMany.mockResolvedValue([
    { id: "p1", costingMethod: "AVERAGE", standardCost: null, averageCost: todaysCost },
  ]);
  const costRows = costs
    .map(({ on, written = on, cost, notes = null }) => ({
      productId: "p1",
      effectiveAt: on,
      createdAt: written,
      avgCostAfter: cost,
      notes,
    }))
    .sort((a, b) => +a.effectiveAt - +b.effectiveAt);
  const back = { productId: "p1", reference: "RET-ret-0001", quantity: shelf, createdAt: MEMO };
  prisma.stockMovement.findMany.mockImplementation(async (a: any) =>
    a.where.type === "RETURN" ? [back] : costRows,
  );
  prisma.auditLog.findMany.mockResolvedValue(
    (row.answers ?? []).map((a, i) => ({ id: `a${i}`, entityId: "p1", ...a })),
  );
  if (!shelf) return prisma;
  prisma.creditNote.findMany.mockResolvedValue([{ id: "cn1", createdAt: MEMO, amount: 0 }]);
  const returned = {
    id: "ret-0001",
    kind: "STANDARD",
    customerId: "c1",
    orderId: "o1",
    creditNoteId: "cn1",
    refundMethod: "CREDIT_NOTE",
    refundedAt: MEMO,
    items: [
      {
        productId: "p1",
        qty: item.qty,
        neverBilledQty: 0,
        sourceOrderId: null,
        sourceInvoiceItemId: "line-1",
      },
    ],
  };
  prisma.return.findMany.mockImplementation(async (a: any) =>
    a.where.creditNoteId || a.where.OR ? [returned] : [],
  );
  return prisma;
}

const none = {} as any;
const MARCH = ["2026-03-01", "2026-03-31"] as const;
const REPORTS = {
  "profit and loss": (prisma: any) =>
    new BookkeepingService(prisma, none, none, none, none, none).getProfitAndLoss(...MARCH),
  "gross margin": (prisma: any) =>
    new AnalyticsService(
      prisma,
      { hasAddon: async () => false } as any,
      { get: async () => null } as any,
      none,
    ).getGrossMarginTrend(...MARCH),
};

describe.each(Object.entries(REPORTS))("W-1999: cost of goods, %s", (_name, run) => {
  it.each(Object.entries(TABLE))("%s", async (_case, row) => {
    const sold = await run(world(row));
    const back = await run(world(row, row.pieces));
    const given = row.back ?? row.cost;
    expect([sold.cogs, back.returnedCost, back.cogs]).toEqual([row.cost, given, row.cost - given]);
  });

  it("half of 10 boxes returned: 120.00 back, 120.00 left", async () => {
    const back = await run(world(TABLE["10 boxes of 12 at 2.00 a piece"], 60));
    expect([back.returnedCost, back.cogs]).toEqual([120, 120]);
  });

  it("1 of 2 boxes returned after the pack was emptied and set again: 12.00 back, 12.00 left", async () => {
    const row = TABLE["2 boxes ordered and billed at pack 12, pack emptied, 12 again, Pieces"];
    const back = await run(world(row, 12));
    expect([back.returnedCost, back.cogs]).toEqual([12, 12]);
  });
});
