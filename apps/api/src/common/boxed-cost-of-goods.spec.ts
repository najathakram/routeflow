import { AnalyticsService } from "../analytics/analytics.service";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { readOnlyGuard } from "./testing/read-only-guard";
import { findLinesBeforePack, summarizeLinesBeforePack } from "./lines-before-pack-report";

/**
 * W-1999: what a line costs is its PIECES times a cost per piece, in both profit reports and in what a return gives back.
 * Run through the two services on made-up rows. A sale of 5 March, looked at for March.
 */
const at = (iso: string) => new Date(iso);
const SOLD_AT = at("2026-03-05T09:00:00Z");
const BEFORE = at("2026-02-01T09:00:00Z");
const AFTER = at("2026-03-10T09:00:00Z");

interface World {
  line: Record<string, unknown>;
  /** The sale day; 5 March when left out. */
  issued?: string;
  /** The product's pack today. */
  pack?: number | null;
  /** The cost snapshots; none = only today's cost is known. */
  costs?: { on: Date; cost: number }[];
  todaysCost?: number;
  answer?: { reading: "box" | "piece"; to: number; at: Date };
  /** Pieces a return on 20 March put back on the shelf, and the qty it names. */
  returned?: { shelf: number; qty: number };
}

function world({
  line,
  issued = "2026-03-05",
  pack = 12,
  costs,
  todaysCost = 2,
  answer,
  returned,
}: World) {
  const prisma = createMockPrisma();
  const memoAt = at("2026-03-20T12:00:00Z");
  const invoice = {
    id: "inv-1",
    invoiceNumber: "INV-1",
    status: "SENT",
    orderId: "o1",
    customerId: "c1",
    issueDate: at(`${issued}T00:00:00Z`),
    total: 300,
    taxAmount: 0,
    items: [
      {
        id: "line-1",
        productId: "p1",
        subtotal: 300,
        taxRate: 0,
        boxes: null,
        pieces: null,
        unitsPerBox: null,
        unitLabel: null,
        createdAt: SOLD_AT,
        product: { name: "Widget", isTobacco: false, unitsPerBox: pack },
        ...line,
      },
    ],
  };
  prisma.invoice.findMany.mockImplementation(async (a: any) =>
    a.where.writtenOffAt ? [] : [invoice],
  );
  prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 300, taxAmount: 0 } });
  prisma.product.findMany.mockResolvedValue([
    { id: "p1", costingMethod: "AVERAGE", standardCost: null, averageCost: todaysCost },
  ]);
  prisma.stockMovement.findMany.mockImplementation(async (a: any) =>
    a.where.type === "RETURN"
      ? [
          {
            reference: "RET-ret-0001",
            productId: "p1",
            quantity: returned!.shelf,
            createdAt: memoAt,
          },
        ]
      : (costs ?? [{ on: at("2026-01-01T00:00:00Z"), cost: 2 }]).map((c) => ({
          productId: "p1",
          effectiveAt: c.on,
          avgCostAfter: c.cost,
        })),
  );
  prisma.auditLog.findMany.mockResolvedValue(
    answer
      ? [
          {
            id: "a1",
            entityId: "p1",
            createdAt: answer.at,
            meta: { reading: answer.reading, to: answer.to },
          },
        ]
      : [],
  );
  if (returned) {
    prisma.creditNote.findMany.mockResolvedValue([{ id: "cn1", createdAt: memoAt, amount: 0 }]);
    prisma.return.findMany.mockImplementation(async (a: any) =>
      a.where.creditNoteId || a.where.OR
        ? [
            {
              id: "ret-0001",
              kind: "STANDARD",
              customerId: "c1",
              orderId: "o1",
              creditNoteId: "cn1",
              refundMethod: "CREDIT_NOTE",
              refundedAt: memoAt,
              items: [
                {
                  productId: "p1",
                  qty: returned.qty,
                  neverBilledQty: 0,
                  sourceOrderId: null,
                  sourceInvoiceItemId: "line-1",
                },
              ],
            },
          ]
        : [],
    );
  }
  return prisma;
}

const REPORTS = {
  "profit and loss": (prisma: any) => {
    const none = {} as any;
    return new BookkeepingService(prisma, none, none, none, none, none).getProfitAndLoss(
      "2026-03-01",
      "2026-03-31",
    );
  },
  "gross margin": (prisma: any) =>
    new AnalyticsService(
      prisma,
      { hasAddon: async () => false } as any,
      { get: async () => null } as any,
      {} as any,
    ).getGrossMarginTrend("2026-03-01", "2026-03-31"),
};

describe.each(Object.entries(REPORTS))("W-1999: cost of goods in the %s report", (_name, run) => {
  const cogs = async (w: World) => (await run(world(w))).cogs;

  it("10 boxes of 12 at 2.00 a piece: cost 240.00, profit 60.00 of 300.00 (wrong: 20.00 and 280.00)", async () => {
    const r = await run(world({ line: { qty: 10, unitsPerBox: 12 } }));
    expect([r.cogs, r.grossProfit]).toEqual([240, 60]);
  });

  it("the same with no pack stored and no answer: today's pack, 240.00", async () => {
    expect(await cogs({ line: { qty: 10 } })).toBe(240);
  });

  it("all of it returned: the cost given back is the cost charged, net 0.00", async () => {
    const r = await run(
      world({ line: { qty: 10, unitsPerBox: 12 }, returned: { shelf: 120, qty: 10 } }),
    );
    expect([r.returnedCost, r.cogs]).toEqual([240, 0]);
  });

  it("half of it returned: 120.00 back, 120.00 left", async () => {
    const r = await run(
      world({ line: { qty: 10, unitsPerBox: 12 }, returned: { shelf: 60, qty: 5 } }),
    );
    expect([r.returnedCost, r.cogs]).toEqual([120, 120]);
  });

  it("sold loose, a pack of 12 added later as pieces: 24 pieces at 1.00 stay 24.00", async () => {
    const answer = { reading: "piece", to: 12, at: AFTER } as const;
    expect(await cogs({ line: { qty: 24 }, costs: [{ on: BEFORE, cost: 1 }], answer })).toBe(24);
  });

  it("pack answered Boxes later: 2 boxes at the old 12.00 a box stay 24.00, and all returned is 0.00", async () => {
    const w: World = {
      line: { qty: 2 },
      costs: [
        { on: BEFORE, cost: 12 },
        { on: AFTER, cost: 1 },
      ],
      todaysCost: 1,
      answer: { reading: "box", to: 12, at: AFTER },
    };
    expect(await cogs(w)).toBe(24);
    const back = await run(world({ ...w, returned: { shelf: 24, qty: 2 } }));
    expect([back.returnedCost, back.cogs]).toEqual([24, 0]);
  });

  it("pack answered Boxes later and no cost from the sale day: today's pieces at today's cost, 24.00 (wrong: 2.00)", async () => {
    const answer = { reading: "box", to: 12, at: AFTER } as const;
    expect(await cogs({ line: { qty: 2 }, costs: [], todaysCost: 1, answer })).toBe(24);
  });

  it("entered after a Boxes answer with an earlier sale date: that day's cost was per box, 2 x 12.00 = 24.00", async () => {
    const answer = { reading: "box", to: 12, at: AFTER } as const;
    const line = { qty: 2, unitsPerBox: 12, createdAt: at("2026-03-12T09:00:00Z") };
    const costs = [
      { on: BEFORE, cost: 12 },
      { on: AFTER, cost: 1 },
    ];
    expect(await cogs({ line, costs, answer })).toBe(24);
  });

  it("entered before a Boxes answer with a later sale date: 24 pieces at that day's 1.00 = 24.00 (wrong: 2.00)", async () => {
    const answer = { reading: "box", to: 12, at: AFTER } as const;
    const costs = [
      { on: BEFORE, cost: 12 },
      { on: AFTER, cost: 1 },
    ];
    expect(await cogs({ line: { qty: 2 }, issued: "2026-03-15", costs, answer })).toBe(24);
  });

  it("a stored pack of 1 counts as no pack: 10 sold of a product in 5s, answered before, 100.00 (wrong: 20.00)", async () => {
    const answer = { reading: "piece", to: 5, at: BEFORE } as const;
    expect(await cogs({ line: { qty: 10, unitsPerBox: 1 }, pack: 5, answer })).toBe(100);
    const back = await run(
      world({
        line: { qty: 10, unitsPerBox: 1 },
        pack: 5,
        answer,
        returned: { shelf: 50, qty: 10 },
      }),
    );
    expect([back.returnedCost, back.cogs]).toEqual([100, 0]);
  });

  it("a line with its own unit and a line split in boxes and pieces are unchanged: 48.00", async () => {
    expect(await cogs({ line: { qty: 24, unitLabel: "Each" } })).toBe(48);
    expect(await cogs({ line: { qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12 } })).toBe(48);
  });

  it("a product with no pack is unchanged: 20.00", async () => {
    expect(await cogs({ line: { qty: 10 }, pack: null })).toBe(20);
  });
});

describe("W-1999: the list of lines from before a pack answer", () => {
  const answer = { reading: "piece", to: 12, at: AFTER } as const;
  const list = (w: World) => {
    const guarded = readOnlyGuard(world(w) as any);
    return findLinesBeforePack(guarded.db);
  };

  it("lists the line with what the reports charge and the cost if its qty was boxes", async () => {
    const rows = await list({ line: { qty: 10 }, answer });
    expect(rows).toEqual([
      {
        invoiceId: "inv-1",
        invoiceNumber: "INV-1",
        issueDate: "2026-03-05",
        lineId: "line-1",
        productId: "p1",
        qty: 10,
        saleAmount: 300,
        answer: "piece",
        pack: 12,
        costFrom: "sale day",
        unitCost: 2,
        costInReports: 20,
        costTimesPack: 240,
      },
    ]);
    expect(summarizeLinesBeforePack(rows)[0]).toBe(
      "sold for 300.00  cost in the reports 20.00  cost if every line were boxes at a piece cost 240.00",
    );
  });

  it.each([
    ["its own pack", { unitsPerBox: 12 }],
    ["its own unit", { unitLabel: "Each" }],
    ["a split", { boxes: 1, pieces: 0 }],
    ["made after the answer", { createdAt: at("2026-03-12T09:00:00Z") }],
  ])("leaves out a line with %s", async (_what, line) => {
    expect(await list({ line: { qty: 10, ...line }, answer })).toEqual([]);
  });

  it("a stored pack of 1 says nothing, so the line is listed", async () => {
    expect(await list({ line: { qty: 10, unitsPerBox: 1 }, answer })).toHaveLength(1);
  });

  it("no product was ever answered: an empty list", async () => {
    expect(await list({ line: { qty: 10 } })).toEqual([]);
    expect(summarizeLinesBeforePack([]).join()).not.toMatch(/NaN|undefined/);
  });
});
