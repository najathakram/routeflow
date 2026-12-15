import { basisFromRows } from "./delivered-basis-by-line";
import { remainingToBill, routeOriginLineIds } from "./remaining-to-bill";

const row = (orderItemId: string, qty: number, driverId: string | null) => ({
  orderItemId,
  type: "PARTIAL",
  quantityDelivered: qty,
  routeRunStopId: null,
  driverId,
});

describe("remainingToBill (W-2168)", () => {
  // A: route 6 of 10, nothing invoiced. B: office 4 of 10. C: no row (qty 5), 2 invoiced.
  const lines = [
    { id: "A", qty: 10, invoicedQty: 0 },
    { id: "B", qty: 10, invoicedQty: 0 },
    { id: "C", qty: 5, invoicedQty: 2 },
  ];
  const rows = [row("A", 6, "drv"), row("B", 4, null)];
  const basis = basisFromRows(rows);
  const routeLines = routeOriginLineIds(rows);

  it("one fixture, two scopes: evidence gives min on every evidenced line; routeHeld gives min only on route-origin lines and qty elsewhere", () => {
    const of = (scope: "evidence" | "routeHeld") =>
      lines.map((li) => remainingToBill(li, basis, scope, routeLines));
    expect(of("evidence")).toEqual([6, 4, 3]);
    expect(of("routeHeld")).toEqual([6, 10, 3]);
  });

  it("leaves nothing to bill when more is invoiced than the figure", () => {
    const left = remainingToBill(
      { id: "A", qty: 10, invoicedQty: 8 },
      basis,
      "routeHeld",
      routeLines,
    );
    expect(left).toBeLessThanOrEqual(0.001); // callers keep only > 0.001
  });
});
