import { Prisma } from "@prisma/client";
import { billLinePieceView } from "@routeflow/pricing";
import { costDecimal } from "../inventory/costing";

// W-2213 P1: the web's piece cost (billLinePieceView, number math) must equal what receive books
// (lineInventoryDelta: costDecimal(unitCost / factor), Decimal math). One table, both sides.
describe("web piece cost equals costDecimal", () => {
  it.each([
    [50, 3],
    [0.0001, 7],
    [19999.99, 1000],
    [50, 5],
    [50, 12],
    [33.335, 7],
    [0.0005, 2],
    [1.00005, 1],
    [9.99, 24],
    [123.4567, 6],
  ])("unitCost %s over a pack of %s", (unitCost, pack) => {
    const web = billLinePieceView({ qty: 1, unitCost, packSize: pack }).pieceCost;
    const api = costDecimal(costDecimal(unitCost).div(pack));
    expect(new Prisma.Decimal(web).equals(api)).toBe(true);
  });
});
