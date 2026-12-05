import {
  pairOf,
  planUpdateFromOrder,
  type PlanInvoiceLine,
  type PlanOrderLine,
} from "./update-from-order.plan";

// B1659 PR-C1, C1-1 / C1-13 / C1-14: the pure row plan. Dummy figures only.
const inv = (id: string, o: Partial<PlanInvoiceLine>): PlanInvoiceLine => ({
  id,
  productId: null,
  description: id,
  qty: 1,
  unitPrice: 1,
  subtotal: 1,
  orderItemId: null,
  unitsPerBox: null,
  nsf: false,
  ...o,
});
const ord = (id: string, o: Partial<PlanOrderLine>): PlanOrderLine => ({
  id,
  productId: null,
  name: null,
  description: id,
  bill: { qty: 1, unitPrice: 1, subtotal: 1 },
  billedElsewhere: 0,
  unitsPerBox: null,
  ...o,
});
const fig = (qty: number, unitPrice: number) => ({ qty, unitPrice, subtotal: qty * unitPrice });

/** The B1659 shape: 3 matching linked lines, 2 unlinked pairs that differ (120.00 vs 100.00), 2 unbilled order lines, a fee, an NSF line. */
function shape() {
  const order = [
    ord("o1", { productId: "p1", bill: fig(10, 5) }),
    ord("o2", { productId: "p2", bill: fig(4, 2.5) }),
    ord("o3", { productId: "p3", bill: fig(1, 30) }),
    ord("o4", { productId: "p4", bill: fig(10, 10) }),
    ord("o5", { productId: "p5", bill: fig(10, 10) }),
    ord("o6", { productId: "p6", bill: fig(2, 7) }),
    ord("o7", { productId: "p7", bill: fig(3, 3) }),
  ];
  const invoice = [
    inv("i1", { productId: "p1", orderItemId: "o1", ...fig(10, 5) }),
    inv("i2", { productId: "p2", orderItemId: "o2", ...fig(4, 2.5) }),
    inv("i3", { productId: "p3", orderItemId: "o3", ...fig(1, 30) }),
    inv("i4", { productId: "p4", ...fig(10, 12) }),
    inv("i5", { productId: "p5", ...fig(10, 12) }),
    inv("fee", { description: "Handling", ...fig(1, 25) }),
    inv("nsf", { description: "NSF fee", nsf: true, ...fig(1, 30) }),
  ];
  return { order, invoice };
}

describe("planUpdateFromOrder (B1659 C1)", () => {
  it("C1-1: rows are classified and nothing is preselected", () => {
    const p = planUpdateFromOrder(shape());
    const kinds = Object.fromEntries(p.rows.map((r) => [r.key, r.kind]));
    expect(kinds).toEqual({
      "order:o1": "MATCH",
      "order:o2": "MATCH",
      "order:o3": "MATCH",
      "order:o4": "DIFFERS",
      "order:o5": "DIFFERS",
      "order:o6": "WILL_ADD",
      "order:o7": "WILL_ADD",
      "invoice:fee": "KEPT_FEE",
    });
    for (const r of p.rows.filter((x) => x.kind === "DIFFERS")) {
      expect(r.choice).toBeNull();
      expect(r.allowed).toEqual(["KEEP_INVOICE", "USE_ORDER"]);
    }
    expect(p.rows.some((r) => r.key === "invoice:nsf")).toBe(false); // untouched, not a row
    expect(p.missing).toEqual(["order:o4", "order:o5"]);
  });

  it("C1-1: a choice for every DIFFERS row leaves nothing missing; an invalid choice counts as missing", () => {
    const p = planUpdateFromOrder({
      ...shape(),
      choices: { "order:o4": "KEEP_INVOICE", "order:o5": "REMOVE" },
    });
    expect(p.missing).toEqual(["order:o5"]);
    expect(p.rows.find((r) => r.key === "order:o4")).toMatchObject({
      choice: "KEEP_INVOICE",
      orderDelta: 20,
      lowersOrderLine: false,
    });
  });

  it("C1-22: Keep invoice on a line the invoice bills lower marks the order line lowered", () => {
    const s = shape();
    s.invoice[3] = inv("i4", { productId: "p4", ...fig(10, 8) });
    const p = planUpdateFromOrder({ ...s, choices: { "order:o4": "KEEP_INVOICE" } });
    expect(p.rows.find((r) => r.key === "order:o4")).toMatchObject({
      orderDelta: -20,
      lowersOrderLine: true,
    });
  });

  it("C1-13: a custom line pairs by name only when exactly one live name matches", () => {
    const one = planUpdateFromOrder({
      order: [ord("c1", { name: "Pallet", description: "Pallet", bill: fig(1, 50) })],
      invoice: [inv("x", { description: "Pallet", ...fig(1, 50) })],
    });
    expect(one.rows.map((r) => [r.key, r.kind])).toEqual([["order:c1", "MATCH"]]);
    const two = planUpdateFromOrder({
      order: [
        ord("c1", { name: "Pallet", description: "Pallet", bill: fig(1, 50) }),
        ord("c2", { name: "Pallet", description: "Pallet", bill: fig(1, 50) }),
      ],
      invoice: [inv("x", { description: "Pallet", ...fig(1, 50) })],
    });
    expect(two.rows.find((r) => r.key === "invoice:x")).toMatchObject({
      kind: "UNPAIRED",
      allowed: ["KEEP_AS_EXTRA", "REMOVE"],
    });
    expect(two.rows.every((r) => r.kind !== "KEPT_FEE")).toBe(true);
  });

  it("C1-14: two invoice lines that bill one order line are one GROUP row, USE_ORDER only", () => {
    const p = planUpdateFromOrder({
      order: [ord("o1", { productId: "p1", bill: fig(12, 25) })],
      invoice: [
        inv("a", { productId: "p1", ...fig(10, 30) }),
        inv("b", { productId: "p1", ...fig(2, 0) }),
      ],
    });
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0]).toMatchObject({
      key: "order:o1",
      kind: "GROUP",
      allowed: ["USE_ORDER"],
      invoice: { qty: 12, subtotal: 300 },
    });
    expect(p.rows[0].invoiceLines).toHaveLength(2);
    expect(p.missing).toEqual(["order:o1"]);
  });

  it("C1-15: a product line with no live order line is UNPAIRED; a product on two live lines too", () => {
    const p = planUpdateFromOrder({
      order: [
        ord("o1", { productId: "p1", bill: fig(1, 1) }),
        ord("o2", { productId: "p1", bill: fig(1, 1) }),
      ],
      invoice: [inv("x", { productId: "p9", ...fig(1, 9) }), inv("y", { productId: "p1" })],
    });
    expect(p.rows.filter((r) => r.kind === "UNPAIRED").map((r) => r.key)).toEqual([
      "invoice:x",
      "invoice:y",
    ]);
  });

  it("C1-7: a lone 6-of-10 partial is DIFFERS on quantity, and an order line billed in full elsewhere adds nothing", () => {
    const p = planUpdateFromOrder({
      order: [
        ord("o1", { productId: "p1", bill: fig(10, 5) }),
        ord("o2", { productId: "p2", bill: fig(0, 5), billedElsewhere: 4 }),
      ],
      invoice: [inv("i1", { productId: "p1", orderItemId: "o1", ...fig(6, 5) })],
    });
    expect(p.rows.map((r) => [r.key, r.kind])).toEqual([["order:o1", "DIFFERS"]]);
  });
});

describe("pairOf, the one pairing rule (draft and sibling lines)", () => {
  const order = [
    ord("a", { productId: "P" }),
    ord("b", { productId: "Q" }),
    ord("c", { productId: "Q" }),
    ord("d", { name: "Delivery help" }),
  ];
  const live = new Set(order.map((o) => o.id));
  const pair = (o: Partial<PlanInvoiceLine>) => pairOf(inv("x", o), order, live);

  it("a live link wins, then one product, then one custom name", () => {
    expect(pair({ orderItemId: "b", productId: "P" })).toEqual({ id: "b", ambiguous: false });
    expect(pair({ productId: "P" })).toEqual({ id: "a", ambiguous: false });
    expect(pair({ description: "Delivery help" })).toEqual({ id: "d", ambiguous: false });
  });

  it("a dead link falls back to the product; two live hits are ambiguous; NSF and fees pair nothing", () => {
    expect(pair({ orderItemId: "gone", productId: "P" }).id).toBe("a");
    expect(pair({ productId: "Q" })).toEqual({ id: null, ambiguous: true });
    expect(pair({ productId: "none" })).toEqual({ id: null, ambiguous: false });
    expect(pair({ description: "Handling" })).toEqual({ id: null, ambiguous: false });
    expect(pair({ productId: "P", nsf: true })).toEqual({ id: null, ambiguous: false });
  });
});
