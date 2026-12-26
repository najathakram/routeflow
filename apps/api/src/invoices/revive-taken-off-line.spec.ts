import { takenOffLinesToRevive } from "./revive-taken-off-line";

/** W-3158: the line comes back only when every condition holds; each case breaks exactly one. */
describe("takenOffLinesToRevive", () => {
  const LINE = { id: "l1", productId: "p", status: "CANCELLED", qty: 0, deliveredQty: 40 };
  const AGG = { line: null, productId: "p", qty: 40, n: 1, packs: new Set([0]), sample: {} };
  async function run(
    opts: {
      lines?: object[];
      line?: object;
      agg?: object;
      targets?: number;
      mutations?: number;
      booked?: number;
      returned?: number;
      status?: string;
      stop?: string;
      pack?: number;
    } = {},
  ) {
    const db = {
      deliveryMutation: { count: async () => opts.mutations ?? 0 },
      stockMovement: {
        findMany: async () => [{ productId: "p", quantity: -(opts.booked ?? 40) }],
      },
      returnItem: { count: async () => opts.returned ?? 0 },
      product: { findMany: async () => [{ id: "p", unitsPerBox: opts.pack ?? null }] },
    };
    const agg = { ...AGG, ...opts.agg };
    const byTarget = new Map(
      Array.from({ length: opts.targets ?? 1 }, (_, i) => [`k${i}`, agg as any]),
    );
    const lines = opts.lines ?? [{ ...LINE, ...opts.line }];
    const order = {
      id: "o",
      status: opts.status ?? "DELIVERED",
      routeRunStopId: opts.stop ?? null,
      lineItems: lines,
    };
    return (await takenOffLinesToRevive(db, order, byTarget)).size;
  }

  it("brings the line back when all hold", async () => {
    expect(await run()).toBe(1);
  });

  it("brings it back when more are added than were delivered", async () => {
    expect(await run({ agg: { qty: 50 } })).toBe(1);
  });

  it("sizes a line stored without a split by the product's live pack", async () => {
    expect(await run({ line: { deliveredQty: 3 }, booked: 36, pack: 12 })).toBe(1);
  });

  it("compares booked and delivered rounded", async () => {
    expect(await run({ line: { deliveredQty: 0.3 }, booked: 0.1 + 0.2 })).toBe(1);
  });

  it.each([
    ["the order is partly delivered", { status: "PARTIALLY_DELIVERED" }],
    ["the order was refused", { status: "REFUSED" }],
    ["the order hangs on a route stop", { stop: "s" }],
    ["the target already has its line", { agg: { line: LINE } }],
    ["the product has a return on the order", { returned: 1 }],
    ["the only line of the product is live", { line: { status: "PENDING" } }],
    ["two cancelled lines", { lines: [LINE, { ...LINE, id: "l2" }] }],
    ["two new targets", { targets: 2 }],
    ["the cancelled line still has a quantity", { line: { qty: 40 } }],
    ["fewer are added than were delivered", { agg: { qty: 10 } }],
    ["a fraction fewer are added", { agg: { qty: 39.999 } }],
    ["nothing was delivered", { line: { deliveredQty: 0 }, booked: 0 }],
    ["another unit label", { line: { unitLabel: "Case" } }],
    ["another pack", { line: { unitsPerBox: 12 } }],
    ["another tax snapshot", { line: { trackedCategoryId: "c" } }],
    ["a delivery row", { mutations: 1 }],
    ["stock rows say something else", { booked: 30 }],
  ])("leaves a new line when %s", async (_name, opts) => {
    expect(await run(opts)).toBe(0);
  });
});
