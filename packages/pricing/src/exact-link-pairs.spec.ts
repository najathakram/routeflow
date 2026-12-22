import { exactLinkPairs, type LinkInvoiceLine, type LinkOrderLine } from "./exact-link-pairs";

/**
 * B1659 R-13 (decision amendment 2): the ONE exact-pair rule behind the relink, the back-sync stamp, Update from
 * order and the repair script. A pure table: which invoice lines may take a link back, and why the rest may not.
 */
const order = (o: Partial<LinkOrderLine> & { id: string }): LinkOrderLine => ({
  productId: "p1",
  name: null,
  status: "PENDING",
  qty: 10,
  subtotal: 280,
  unitsPerBox: 0,
  ...o,
});
const inv = (i: Partial<LinkInvoiceLine> & { id: string }): LinkInvoiceLine => ({
  productId: "p1",
  description: "Thing",
  orderItemId: null,
  qty: 10,
  subtotal: 280,
  unitsPerBox: 0,
  ...i,
});
const run = (invoiceLines: LinkInvoiceLine[], orderLines: LinkOrderLine[]) =>
  Object.fromEntries(
    exactLinkPairs(invoiceLines, orderLines).map((v) => [
      v.invoiceItemId,
      [v.verdict, v.orderItemId],
    ]),
  );

describe("exactLinkPairs (B1659 R-13)", () => {
  it("an exact pair: quantity, rounded subtotal and pack agree -> PAIR", () => {
    expect(run([inv({ id: "i1" })], [order({ id: "o1" })])).toEqual({ i1: ["PAIR", "o1"] });
  });

  it("a stored subtotal that differs by a rounding crumb still pairs", () => {
    expect(run([inv({ id: "i1", subtotal: 280.004 })], [order({ id: "o1" })])).toEqual({
      i1: ["PAIR", "o1"],
    });
  });

  it("money differs (the prod shape: 120.00 against 100.00) -> LINE_MONEY_DIFF, no link", () => {
    expect(run([inv({ id: "i1", subtotal: 120 })], [order({ id: "o1", subtotal: 100 })])).toEqual({
      i1: ["LINE_MONEY_DIFF", "o1"],
    });
  });

  it("quantity differs (12 at 30.00 against 10 at 28.00) -> QTY_DIFF, no link", () => {
    expect(
      run(
        [inv({ id: "i1", qty: 12, subtotal: 360 })],
        [order({ id: "o1", qty: 10, subtotal: 280 })],
      ),
    ).toEqual({ i1: ["QTY_DIFF", "o1"] });
  });

  it("pack differs -> PACK_DIFF, no link", () => {
    expect(
      run([inv({ id: "i1", unitsPerBox: 12 })], [order({ id: "o1", unitsPerBox: 24 })]),
    ).toEqual({
      i1: ["PACK_DIFF", "o1"],
    });
    expect(
      run([inv({ id: "i1", unitsPerBox: null })], [order({ id: "o1", unitsPerBox: 0 })]),
    ).toEqual({
      i1: ["PAIR", "o1"],
    });
  });

  it("two live order lines of the product -> AMBIGUOUS, no guess", () => {
    expect(run([inv({ id: "i1" })], [order({ id: "o1" }), order({ id: "o2" })])).toEqual({
      i1: ["AMBIGUOUS", null],
    });
  });

  it("a CANCELLED line is not a candidate: one cancelled + one live pairs with the live one", () => {
    expect(
      run([inv({ id: "i1" })], [order({ id: "o1", status: "CANCELLED" }), order({ id: "o2" })]),
    ).toEqual({ i1: ["PAIR", "o2"] });
  });

  it("only a CANCELLED line -> NO_ORDER_LINE, no link", () => {
    expect(run([inv({ id: "i1" })], [order({ id: "o1", status: "CANCELLED" })])).toEqual({
      i1: ["NO_ORDER_LINE", null],
    });
  });

  it("two invoice lines on one order line (10 at 30.00 and 2 at 0.00 against 12) -> neither is linked", () => {
    expect(
      run(
        [inv({ id: "i1", qty: 10, subtotal: 300 }), inv({ id: "i2", qty: 2, subtotal: 0 })],
        [order({ id: "o1", qty: 12, subtotal: 300 })],
      ),
    ).toEqual({ i1: ["AMBIGUOUS", "o1"], i2: ["AMBIGUOUS", "o1"] });
  });

  it("an order line another invoice line already names is taken: no second link (L-426)", () => {
    expect(
      run([inv({ id: "i1" }), inv({ id: "i2", orderItemId: "o1" })], [order({ id: "o1" })]),
    ).toEqual({ i1: ["AMBIGUOUS", "o1"] });
  });

  it("a linked invoice line gets no row at all", () => {
    expect(run([inv({ id: "i1", orderItemId: "o1" })], [order({ id: "o1" })])).toEqual({});
  });

  it("a custom line pairs by name only when exactly one live line has that name (F1)", () => {
    const custom = inv({ id: "i1", productId: null, description: "Custom tray" });
    const named = (id: string) => order({ id, productId: null, name: "Custom tray" });
    expect(run([custom], [named("o1")])).toEqual({ i1: ["PAIR", "o1"] });
    expect(run([custom], [named("o1"), named("o2")])).toEqual({ i1: ["AMBIGUOUS", null] });
  });

  it("W-2743: capitals and outer spaces do not make a different custom name", () => {
    const custom = inv({ id: "i1", productId: null, description: " custom tray" });
    expect(run([custom], [order({ id: "o1", productId: null, name: "Custom Tray " })])).toEqual({
      i1: ["PAIR", "o1"],
    });
  });

  it("a custom line whose amounts differ is not linked", () => {
    const custom = inv({ id: "i1", productId: null, description: "Custom tray", subtotal: 50 });
    expect(
      run([custom], [order({ id: "o1", productId: null, name: "Custom tray", subtotal: 40 })]),
    ).toEqual({
      i1: ["LINE_MONEY_DIFF", "o1"],
    });
  });

  it("a fee line (no product, no name match) and an NSF line are never order lines: no row", () => {
    const fee = inv({ id: "i1", productId: null, description: "Delivery surcharge" });
    const nsf = inv({ id: "i2", productId: null, systemKind: "NSF_FEE", description: "NSF fee" });
    expect(run([fee, nsf], [order({ id: "o1", productId: null, name: "Custom tray" })])).toEqual(
      {},
    );
  });
});
