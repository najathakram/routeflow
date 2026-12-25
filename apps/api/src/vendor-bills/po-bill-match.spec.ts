import { ConflictException } from "@nestjs/common";
import { buildPOLine, caseCostFromPieceCost, costPerSellingUnit } from "@routeflow/pricing";
import { Prisma } from "@prisma/client";
import { assertBillWithinPo, findPoMatchViolations } from "./po-bill-match";

const po = (productId: string, qtyOrdered: number, unitCost: number) => ({
  productId,
  qtyOrdered,
  unitCost,
});
const bill = (productId: string | null, qty: number, unitCost: number, description = "Widget") => ({
  productId,
  description,
  qty,
  unitCost,
});
const reasons = (v: { reason: string }[]) => v.map((x) => x.reason).sort();

describe("findPoMatchViolations — the bill-vs-PO hard gate (units/PO step 7)", () => {
  it("passes a bill that matches the PO exactly (equal qty and price are NOT an overrun)", () => {
    expect(findPoMatchViolations([po("p1", 24, 2.5)], [bill("p1", 24, 2.5)])).toEqual([]);
  });

  it("passes a bill for LESS than the PO (a partial invoice is legitimate)", () => {
    expect(findPoMatchViolations([po("p1", 24, 2.5)], [bill("p1", 10, 2)])).toEqual([]);
  });

  it("blocks more pieces than ordered — the quantity AND the whole-bill money", () => {
    const v = findPoMatchViolations([po("p1", 24, 2.5)], [bill("p1", 25, 2.5)]);
    expect(reasons(v)).toEqual(["QTY_EXCEEDS_PO", "TOTAL_EXCEEDS_PO"]);
    expect(v.find((x) => x.reason === "QTY_EXCEEDS_PO")).toMatchObject({
      productId: "p1",
      billed: "25",
      allowed: "24",
    });
    expect(v.find((x) => x.reason === "TOTAL_EXCEEDS_PO")).toMatchObject({
      billed: "62.5",
      allowed: "60",
    });
  });

  it("sums a product billed on several lines before comparing to what was ordered", () => {
    const v = findPoMatchViolations(
      [po("p1", 24, 2.5)],
      [bill("p1", 12, 2.5), bill("p1", 13, 2.5)],
    );
    expect(reasons(v)).toEqual(["QTY_EXCEEDS_PO", "TOTAL_EXCEEDS_PO"]);
    expect(v.find((x) => x.reason === "QTY_EXCEEDS_PO")!.billed).toBe("25");
  });

  it("sums a product ordered on several PO lines", () => {
    expect(
      findPoMatchViolations([po("p1", 10, 2.5), po("p1", 14, 2.5)], [bill("p1", 24, 2.5)]),
    ).toEqual([]);
  });

  it("blocks a per-piece price above the PO's", () => {
    const v = findPoMatchViolations([po("p1", 24, 2.5)], [bill("p1", 24, 2.6)]);
    expect(reasons(v)).toEqual(["PRICE_EXCEEDS_PO", "TOTAL_EXCEEDS_PO"]);
    expect(v.find((x) => x.reason === "PRICE_EXCEEDS_PO")).toMatchObject({
      billed: "2.6",
      allowed: "2.5",
    });
  });

  it("tolerates a cent of entry rounding per line — a 3-pack billed at 10.00 against a 3.33/pc PO passes", () => {
    // 3 pcs @ 3.33 = 9.99 on the PO; the supplier bills one 3-pack at 10.00 = 3.3333/pc
    expect(findPoMatchViolations([po("p1", 3, 3.33)], [bill("p1", 3, 3.3333)])).toEqual([]);
    // exactly one cent over is still rounding …
    expect(findPoMatchViolations([po("p1", 1, 2.5)], [bill("p1", 1, 2.51)])).toEqual([]);
    // … two cents is not
    expect(reasons(findPoMatchViolations([po("p1", 1, 2.5)], [bill("p1", 1, 2.52)]))).toEqual([
      "PRICE_EXCEEDS_PO",
      "TOTAL_EXCEEDS_PO",
    ]);
  });

  it("a mixed-cost PO can't have its cheap lines billed at its dear price (whole-bill money)", () => {
    // PO: 5 @ $2 + 5 @ $3 = $25. The old per-product max-cost check let 10 @ $3 = $30 through.
    const poLines = [po("p1", 5, 2), po("p1", 5, 3)];
    expect(findPoMatchViolations(poLines, [bill("p1", 5, 2), bill("p1", 5, 3)])).toEqual([]);
    const v = findPoMatchViolations(poLines, [bill("p1", 10, 3)]);
    expect(reasons(v)).toEqual(["TOTAL_EXCEEDS_PO"]);
    expect(v[0]).toMatchObject({ billed: "30", allowed: "25" });
  });

  it("closes the review's hole: 20 pcs at the dear line's price on a 10 @ $10 + 10 @ $1 PO", () => {
    const v = findPoMatchViolations([po("p1", 10, 10), po("p1", 10, 1)], [bill("p1", 20, 10)]);
    expect(reasons(v)).toEqual(["TOTAL_EXCEEDS_PO"]);
    expect(v[0]).toMatchObject({ billed: "200", allowed: "110" });
  });

  it("blocks a mapped line whose product is not on the PO", () => {
    const v = findPoMatchViolations([po("p1", 24, 2.5)], [bill("p2", 1, 1, "Gadget")]);
    expect(v).toEqual([
      { reason: "NOT_ON_PO", productId: "p2", description: "Gadget", billed: "1", allowed: "" },
    ]);
  });

  it("blocks an UNMAPPED line — money the PO never authorised (the review's freight/qty-100 exploit)", () => {
    const v = findPoMatchViolations(
      [po("p1", 24, 2.5)],
      [bill("p1", 24, 2.5), bill(null, 100, 50, "Widget")],
    );
    expect(v).toEqual([
      {
        reason: "UNMAPPED_LINE",
        productId: "",
        description: "Widget",
        billed: "5000",
        allowed: "",
      },
    ]);
  });

  it("reports every violation, on different lines", () => {
    const v = findPoMatchViolations(
      [po("p1", 5, 2), po("p2", 5, 2)],
      [bill("p1", 9, 2, "A"), bill("p2", 5, 4, "B")],
    );
    expect(reasons(v)).toEqual(["PRICE_EXCEEDS_PO", "QTY_EXCEEDS_PO", "TOTAL_EXCEEDS_PO"]);
  });
});

describe("check X (SA-1207 P2a): line money is judged in the line's own unit", () => {
  // 5 boxes + 2 loose, pack 24, 5.00 a box: 122 pcs, 0.2083 a piece, stored total 25.42.
  const poLine = (totalCost = 25.42) => ({
    productId: "p1",
    qtyOrdered: 122,
    unitCost: 0.2083,
    totalCost,
  });
  /** A lot: qty 1 of 122 pieces at `cost`, as billLineToPieces hands it over (pieces, per piece 4 dp). */
  const lot = (cost: number) => ({
    productId: "p1",
    description: "Widget",
    qty: 122,
    unitCost: Math.round((cost / 122) * 1e4) / 1e4,
    ownQty: 1,
    ownUnitCost: cost,
  });

  it("passes a lot at the PO's own stored total (it read 0.2084 a piece and was refused)", () => {
    expect(findPoMatchViolations([poLine()], [lot(25.42)])).toEqual([]);
  });

  it("allows the larger of the two stored figures, plus a cent", () => {
    // pieces x unitCost = 25.4126; the stored total is the larger one here
    expect(findPoMatchViolations([poLine(25.45)], [lot(25.46)])).toEqual([]);
    expect(reasons(findPoMatchViolations([poLine(25.45)], [lot(25.47)]))).toContain(
      "PRICE_EXCEEDS_PO",
    );
    // and pieces x unitCost is the larger one here
    expect(findPoMatchViolations([poLine(25.0)], [lot(25.42)])).toEqual([]);
  });

  it("refuses a lot two cents above both figures, and passes one cent above", () => {
    expect(findPoMatchViolations([poLine()], [lot(25.43)])).toEqual([]);
    expect(reasons(findPoMatchViolations([poLine()], [lot(25.44)]))).toEqual([
      "PRICE_EXCEEDS_PO",
      "TOTAL_EXCEEDS_PO",
    ]);
  });

  it("the whole bill is held to the larger of the two PO sums, plus a cent a line", () => {
    const lines = [
      { productId: "p1", qtyOrdered: 10, unitCost: 1, totalCost: 10.02 },
      { productId: "p2", qtyOrdered: 10, unitCost: 2, totalCost: 19.98 },
    ];
    const one = (productId: string, cost: number) => ({
      productId,
      description: productId,
      qty: 10,
      unitCost: cost / 10,
      ownQty: 1,
      ownUnitCost: cost,
    });
    expect(findPoMatchViolations(lines, [one("p1", 10.02), one("p2", 19.98)])).toEqual([]);
    const v = findPoMatchViolations(lines, [one("p1", 10.03), one("p2", 20.01)]);
    expect(v.find((x) => x.reason === "TOTAL_EXCEEDS_PO")).toMatchObject({
      billed: "30.04",
      allowed: "30",
    });
  });

  it("a piece line carries no own-unit fields and is judged as before", () => {
    expect(findPoMatchViolations([poLine()], [bill("p1", 122, 0.2083)])).toEqual([]);
    expect(reasons(findPoMatchViolations([poLine()], [bill("p1", 122, 0.2085)]))).toContain(
      "PRICE_EXCEEDS_PO",
    );
  });

  it("R-005 stays a hard 409 with the same code", () => {
    expect(() => assertBillWithinPo("PO-1", [poLine()], [lot(25.5)])).toThrow(ConflictException);
  });
});

describe("assertBillWithinPo", () => {
  it("is a no-op for a bill within the PO", () => {
    expect(() =>
      assertBillWithinPo("PO-2026-0001", [po("p1", 5, 2)], [bill("p1", 5, 2)]),
    ).not.toThrow();
  });

  it("throws a 409 BILL_EXCEEDS_PO naming the PO, the line and what to do", () => {
    let err: unknown;
    try {
      assertBillWithinPo("PO-2026-0001", [po("p1", 5, 2)], [bill("p1", 6, 2, "Flour 25lb")]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictException);
    const body = (err as ConflictException).getResponse() as Record<string, any>;
    expect(body.code).toBe("BILL_EXCEEDS_PO");
    expect(body.poNumber).toBe("PO-2026-0001");
    expect(body.message).toMatch(/PO-2026-0001/);
    expect(body.message).toMatch(/"Flour 25lb": billed 6 pcs, PO-2026-0001 allows 5/);
    expect(body.message).toMatch(/the bill totals 12, PO-2026-0001 authorised 10/);
    expect(body.message).toMatch(/Edit the purchase order to match the invoice first/);
    expect(body.violations).toHaveLength(2);
  });

  it("explains an unmapped line in operator terms", () => {
    let err: unknown;
    try {
      assertBillWithinPo("PO-2026-0001", [po("p1", 5, 2)], [bill(null, 1, 30, "Freight")]);
    } catch (e) {
      err = e;
    }
    const body = (err as ConflictException).getResponse() as Record<string, any>;
    expect(body.message).toMatch(/"Freight" isn't linked to a product on PO-2026-0001/);
    expect(body.message).toMatch(/freight and other charges belong on their own bill/);
  });
});

describe("findPoMatchViolations — a bill at the order's real case price (W-3052)", () => {
  // 100 cases of 12 ordered at 9.9996 a case: stored as 0.8333 a piece, 999.96 in all.
  const stored = { ...po("p1", 1200, 0.8333), totalCost: 999.96 };
  const cases = (qty: number, caseCost: number, piece: number) => ({
    ...bill("p1", qty * 12, piece),
    ownQty: qty,
    ownUnitCost: caseCost,
  });

  it.each([
    ["10.00", [cases(100, 10, 0.8333)]],
    ["10.00 on two lines", [cases(50, 10, 0.8333), cases(50, 10, 0.8333)]],
    ["10.0001, still 0.8333 a piece", [cases(100, 10.0001, 0.8333)]],
  ])("passes %s", (_, lines) => {
    expect(findPoMatchViolations([stored], lines)).toEqual([]);
  });

  it("still blocks 10.01", () => {
    expect(reasons(findPoMatchViolations([stored], [cases(100, 10.01, 0.8342)]))).toEqual([
      "PRICE_EXCEEDS_PO",
      "TOTAL_EXCEEDS_PO",
    ]);
  });

  it("widens the bill total by rounding only: a mixed-cost PO still caps its cheap lines", () => {
    const mixed = [
      { ...po("p1", 2000, 0.0037), totalCost: 7.4 },
      { ...po("p1", 2000, 14.965), totalCost: 29930 },
    ];
    const dear = { ...bill("p1", 4000, 14.9623), ownQty: 2000, ownUnitCost: 29.9245 };
    expect(reasons(findPoMatchViolations(mixed, [dear]))).toEqual(["TOTAL_EXCEEDS_PO"]);
    // the same with a line only the new rule passes
    expect(
      reasons(findPoMatchViolations([po("p1", 1200, 0.5), stored], [cases(200, 10, 0.8333)])),
    ).toEqual(["TOTAL_EXCEEDS_PO"]);
  });
});

describe("findPoMatchViolations — a case cost filled in cents on an older order (W-3069)", () => {
  const ordered = (productId: string, cases: number, caseCost: number, packSize: number) => ({
    productId,
    ...buildPOLine({ cases, caseCost, packSize }),
  });
  /** A bill line of whole cases, converted to pieces as the service does. */
  const billed = (productId: string, cases: number, price: number, pack: number) => ({
    productId,
    description: productId,
    qty: cases * pack,
    unitCost: new Prisma.Decimal(price).div(pack).toDecimalPlaces(4),
    ownQty: cases,
    ownUnitCost: price,
  });

  it.each([
    [100, 100],
    [60, 60],
    [300, 100],
  ])("R-4659 fault 1: %i cases of A and %i of B save", (a, b) => {
    const order = [ordered("a", a, 4.15, 24), ordered("b", b, 15.52, 150)];
    const lines = [billed("a", a, 4.15, 24), billed("b", b, 15.525, 150)];
    expect(findPoMatchViolations(order, lines)).toEqual([]);
  });

  it.each([100, 500])("R-4659 fault 2: one product twice on an older order, %i + %i", (n) => {
    const order = [ordered("p", n, 9.9996, 12), ordered("p", n, 10.8, 12)];
    const lines = [billed("p", n, 10, 12), billed("p", n, 10.8, 12)];
    expect(findPoMatchViolations(order, lines)).toEqual([]);
  });

  it("R-4659 fault 3: an older draft's 11.0004 line beside a newly filled one", () => {
    const order = [ordered("p", 100, 10, 12), ordered("q", 100, 11, 12)];
    const lines = [billed("q", 100, 11.0004, 12), billed("p", 100, 10, 12)];
    expect(findPoMatchViolations(order, lines)).toEqual([]);
  });

  it.each([12, 24, 100])("one cent a case more is refused at %i a case", (pack) => {
    const lines = [billed("p", 100, 10.01, pack)];
    expect(findPoMatchViolations([ordered("p", 100, 10, pack)], lines)).not.toEqual([]);
  });

  it("random bills: none that passed with the old fill is refused, within 0.00005 a piece", () => {
    let seed = 3069;
    const rnd = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
    const cents = (n: number) => Math.max(1, Math.round(n * 100)) / 100;
    let passedBefore = 0;
    for (let n = 0; n < 4000; n++) {
      const products = ["a", "b"].map((id) => ({
        id,
        pack: [2, 6, 12, 24, 48, 100, 101, 150, 199][int(0, 8)],
        pc: int(100, 20000) / 10000,
      }));
      const lines = Array.from({ length: int(1, 4) }, () => {
        const p = products[int(0, 1)];
        const old = Number(costPerSellingUnit(p.pc, p.pack).toFixed(4));
        const filled = caseCostFromPieceCost(p.pc, p.pack);
        const caseCost = [old, filled, cents(p.pc * p.pack + (rnd() - 0.5) / 50)][int(0, 2)];
        const cases = int(1, 500);
        const billCases = int(0, 3) ? cases : int(1, cases);
        const typed = rnd() < 0.4;
        return {
          order: ordered(p.id, cases, caseCost, p.pack),
          before: billed(p.id, billCases, typed ? caseCost : old, p.pack),
          after: billed(p.id, billCases, typed ? caseCost : filled, p.pack),
        };
      });
      const order = lines.map((l) => l.order);
      const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
      const limit = Math.max(
        sum(order.map((o) => o.qtyOrdered * o.unitCost)),
        sum(order.map((o) => o.totalCost)),
      );
      /** The check as it was before W-3052: own money within a line, and within the order's larger sum. */
      const passedOld = (xs: ReturnType<typeof billed>[]) =>
        sum(xs.map((x) => x.ownQty * x.ownUnitCost)) <= limit + 0.01 * xs.length + 1e-9 &&
        xs.every((x) =>
          order.some(
            (o) =>
              o.productId === x.productId &&
              x.ownQty * x.ownUnitCost - 0.01 <=
                Math.max(x.qty * o.unitCost, (o.totalCost * x.qty) / o.qtyOrdered) + 1e-9,
          ),
        ) &&
        products.every(
          (p) =>
            sum(xs.filter((x) => x.productId === p.id).map((x) => x.qty)) <=
            sum(order.filter((o) => o.productId === p.id).map((o) => o.qtyOrdered)),
        );
      const after = lines.map((l) => l.after);
      const accepted = findPoMatchViolations(order, after).length === 0;
      if (passedOld(lines.map((l) => l.before))) {
        passedBefore++;
        expect([n, accepted]).toEqual([n, true]);
      }
      if (accepted) {
        const over = sum(after.map((x) => x.ownQty * x.ownUnitCost)) - limit - 0.01 * after.length;
        expect(over).toBeLessThanOrEqual(0.00005 * sum(after.map((x) => x.qty)) + 1e-9);
      }
    }
    expect(passedBefore).toBeGreaterThan(2000);
  });
});
