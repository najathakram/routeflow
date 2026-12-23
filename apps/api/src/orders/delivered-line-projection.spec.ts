/**
 * W-1726 PR1: `projectedHeldForCut`, the one projection the decider's partly-invoiced fact, the lock re-check and the
 * runner gate all read. A decrease-only cut on a partly invoiced order is judged on the lines it would LEAVE; every other
 * shape answers null (today's pre-edit judging). Acme figures only.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { projectedHeldForCut, projectedPassHolds } from "./delivered-line-projection";
import { shouldSkipInPlaceResync } from "./merge-idempotency";

type Line = Record<string, any>;
const line = (over: Line = {}): Line => ({
  id: "l1",
  productId: "p1",
  qty: 40,
  invoicedQty: 20,
  deliveredQty: 40,
  unitPrice: 5,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitLabel: null,
  ...over,
});

interface FakeOpts {
  invoices?: Array<{ id: string; items: string[] }>;
  notes?: Array<{ items: Array<{ invoiceItemId: string | null; qty: number; amount: number }> }>;
  returns?: Array<{ sourceInvoiceItemId: string | null; qty: number }>;
  creditPayment?: boolean;
}
const fakeDb = (o: FakeOpts = {}) => {
  const invoices = o.invoices ?? [
    { id: "inv-1", items: ["ii-1"] },
    { id: "inv-2", items: ["ii-2"] },
  ];
  return {
    invoice: {
      findMany: jest.fn(async () =>
        invoices.map((i) => ({ id: i.id, items: i.items.map((id) => ({ id })) })),
      ),
    },
    creditNote: { findMany: jest.fn(async () => o.notes ?? []) },
    returnItem: { findMany: jest.fn(async () => o.returns ?? []) },
    invoiceItem: {
      findMany: jest.fn(async () => [
        { id: "ii-1", qty: 20, boxes: null, pieces: null, unitsPerBox: null, product: null },
      ]),
    },
    invoicePayment: { findFirst: jest.fn(async () => (o.creditPayment ? { id: "pay-1" } : null)) },
  };
};

const cut = (qty: number, extra: Line = {}) => ({ items: [{ id: "l1", qty, ...extra }] });
const project = (
  held: Line[],
  dto: Parameters<typeof projectedHeldForCut>[3],
  db: any = fakeDb(),
  diff = true,
) => projectedHeldForCut(db, "order-1", held as any, dto, diff);

describe("W-1726 projectedHeldForCut: what a decrease-only cut leaves", () => {
  it("a decrease-only cut 40 to 20 against invoiced 20 projects a not-partly-invoiced order", async () => {
    const held = [line()];
    expect(shouldSkipInPlaceResync(held)).toBe(true); // partly invoiced before the cut
    const out = await project(held, cut(20));
    expect(out).not.toBeNull(); // wrong value on master: no such export, the stub answers null
    expect(out![0]).toMatchObject({ id: "l1", qty: 20, invoicedQty: 20 });
    expect(shouldSkipInPlaceResync(out!)).toBe(false);
    expect(held[0].qty).toBe(40); // the input is never mutated
  });

  it("40 to 25 against invoiced 20, and a cut on X while Y stays 10 with 5 invoiced, still read partly invoiced", async () => {
    const a = await project([line()], cut(25));
    expect(a).not.toBeNull();
    expect(shouldSkipInPlaceResync(a!)).toBe(true);

    const held = [
      line({ id: "x", qty: 40, invoicedQty: 40 }),
      line({ id: "y", qty: 10, invoicedQty: 5 }),
    ];
    const b = await project(held, { items: [{ id: "x", qty: 30 }] });
    expect(b).not.toBeNull();
    expect(b!.find((l: any) => l.id === "x")).toMatchObject({ qty: 30, invoicedQty: 40 });
    expect(shouldSkipInPlaceResync(b!)).toBe(true);
  });

  const nulls: Array<[string, Line[], any, boolean]> = [
    ["not partly invoiced before the edit", [line({ invoicedQty: 40 })], cut(20), true],
    ["nothing invoiced", [line({ invoicedQty: 0 })], cut(20), true],
    ["a raise", [line()], cut(45), true],
    [
      "a raise beside a cut",
      [line(), line({ id: "l2" })],
      {
        items: [
          { id: "l1", qty: 20 },
          { id: "l2", qty: 41 },
        ],
      },
      true,
    ],
    [
      "an added line",
      [line()],
      {
        items: [
          { id: "l1", qty: 20 },
          { productId: "p9", qty: 3 },
        ],
      },
      true,
    ],
    ["an entry naming no held line", [line()], { items: [{ id: "nope", qty: 20 }] }, true],
    ["a remove entry", [line()], { items: [{ id: "l1", action: "DELETE" }] }, true],
    ["a cancel entry", [line()], { items: [{ id: "l1", action: "CANCEL" }] }, true],
    [
      "a substitution",
      [line()],
      { items: [{ id: "l1", qty: 20, substituteProductId: "p9" }] },
      true,
    ],
    ["a quantity of 0", [line()], cut(0), true],
    ["a negative quantity", [line()], cut(-1), true],
    ["a price raise", [line()], cut(20, { unitPrice: 6 }), true],
    ["a unit line", [line({ unitLabel: "case" })], cut(20), true],
    ["a billOnly entry", [line()], cut(20, { billOnly: true }), true],
    ["a deliveredTo entry", [line()], cut(20, { deliveredTo: 0 }), true],
    ["replaceAll", [line()], { replaceAll: true, items: [{ id: "l1", qty: 20 }] }, true],
    ["a non-diff payload", [line()], cut(20), false],
    ["no items", [line()], {}, true],
    ["an entry that lowers nothing", [line()], { items: [{ id: "l1", notes: "x" }] }, true],
  ];
  it.each(nulls)("null for %s", async (_name, held, dto, diff) => {
    expect(await project(held, dto, fakeDb(), diff)).toBeNull();
  });

  it("a lower price is not a raise: the cut still projects", async () => {
    expect(await project([line()], cut(20, { unitPrice: 4 }))).not.toBeNull();
  });

  it("reads nothing from the database when the pre-edit lines are not partly invoiced", async () => {
    const db = fakeDb();
    await project([line({ invoicedQty: 40 })], cut(20), db);
    expect(db.invoice.findMany).not.toHaveBeenCalled();
    expect(db.creditNote.findMany).not.toHaveBeenCalled();
  });

  describe("null while a credit stands", () => {
    it("a live credit note on any invoice of the order", async () => {
      const db = fakeDb({ notes: [{ items: [{ invoiceItemId: "ii-1", qty: 2, amount: 10 }] }] });
      expect(await project([line()], cut(20), db)).toBeNull();
    });
    it("a return item citing an invoice line", async () => {
      const db = fakeDb({ returns: [{ sourceInvoiceItemId: "ii-1", qty: 1 }] });
      expect(await project([line()], cut(20), db)).toBeNull();
    });
    it("an uncited note (no items)", async () => {
      expect(await project([line()], cut(20), fakeDb({ notes: [{ items: [] }] }))).toBeNull();
    });
    it("credit applied as a payment does not count: the cut gives it back (W-2591)", async () => {
      expect(await project([line()], cut(20), fakeDb({ creditPayment: true }))).not.toBeNull();
    });
    it("no credit at all: the cut projects", async () => {
      expect(await project([line()], cut(20), fakeDb())).not.toBeNull();
    });
  });

  it("a boxed raise sent as boxes and pieces with no qty is never read as a decrease", async () => {
    // 2 boxes of 12 = 24 held; 3 boxes with no qty resolves to 36, a raise (a raw `entry.qty ?? 0` would read a cut)
    const boxed = line({ qty: 24, invoicedQty: 12, boxes: 2, pieces: 0, unitsPerBox: 12 });
    expect(await project([boxed], { items: [{ id: "l1", boxes: 3 }] })).toBeNull();
    // and a boxed decrease resolves through the same function: 24 to 12 is a cut of one box
    const ok = await project([boxed], { items: [{ id: "l1", qty: 12 }] });
    expect(ok).not.toBeNull();
    expect(ok![0]).toMatchObject({ qty: 12, invoicedQty: 12 });
  });

  it("source pin: the file calls resolveEditedLineQty and reads no raw entry.qty", () => {
    const src = readFileSync(join(__dirname, "delivered-line-projection.ts"), "utf8")
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    expect(src).toMatch(/resolveEditedLineQty\(/);
    expect(src).not.toMatch(/\.qty\b[^;\n]*entry|\bentry\.qty\b|\be\.qty\b/);
  });
});

describe("W-1726 projectedPassHolds: the written rows re-check", () => {
  it("true when the written rows are not partly invoiced", () => {
    expect(projectedPassHolds([{ qty: 20, invoicedQty: 20 }])).toBe(true);
  });
  it("false when a written row still reads partly invoiced (an invoiced quantity above the cut quantity is not one)", () => {
    expect(projectedPassHolds([{ qty: 25, invoicedQty: 20 }])).toBe(false);
    expect(
      projectedPassHolds([
        { qty: 20, invoicedQty: 20 },
        { qty: 10, invoicedQty: 5 },
      ]),
    ).toBe(false);
  });
});
