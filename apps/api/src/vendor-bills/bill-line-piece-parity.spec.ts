import { Prisma } from "@prisma/client";
import { billLinePieceView } from "@routeflow/pricing";
import { VendorBillsService } from "./vendor-bills.service";

// The service imports these at module scope for scanInvoice(); mock them so loading it here
// never reaches a real SDK or native binary (same as vendor-bills.receive-units.spec.ts).
jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: jest.fn() } })),
}));
jest.mock("sharp", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    rotate: jest.fn().mockReturnThis(),
    jpeg: jest.fn().mockReturnThis(),
    toBuffer: jest.fn(),
  })),
}));

// W-2213 P1: the web's piece view (billLinePieceView, number math) must equal what receive books.
// The reference is the REAL private `lineInventoryDelta` (it uses no `this`), so a change there
// turns this spec red.
const receiveDelta = (item: { qty: number; unitCost: number; packSize: number }) =>
  (
    VendorBillsService.prototype as unknown as {
      lineInventoryDelta: (i: typeof item) => { qty: Prisma.Decimal; unitCost: Prisma.Decimal };
    }
  ).lineInventoryDelta.call(null, item);

describe("web piece cost equals costDecimal", () => {
  it.each([
    [50, 3],
    [0.0001, 7],
    [19999.99, 1000],
    [50, 5],
    [50, 12],
    [33.335, 7],
    [0.0005, 2],
    [0.00005, 2],
    [0.00026, 2],
    [1.00005, 1],
    [9.99, 24],
    [123.4567, 6],
  ])("unitCost %s over a pack of %s", (unitCost, pack) => {
    const item = { qty: 3, unitCost, packSize: pack };
    const web = billLinePieceView(item);
    const api = receiveDelta(item);
    expect(new Prisma.Decimal(web.pieceCost).equals(api.unitCost)).toBe(true);
    expect(new Prisma.Decimal(web.pieces).equals(api.qty)).toBe(true);
  });

  it("double rounding is the receipt's: 5 dp costs", () => {
    expect(billLinePieceView({ qty: 1, unitCost: 0.00005, packSize: 2 }).pieceCost).toBe(0.0001);
    expect(billLinePieceView({ qty: 1, unitCost: 0.00026, packSize: 2 }).pieceCost).toBe(0.0002);
  });
});
