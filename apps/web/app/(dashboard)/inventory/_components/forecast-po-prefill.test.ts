import { forecastRowToPOPrefill } from "./forecast-po-prefill";

const row = (over: object = {}) => ({
  productId: "p1",
  currentStock: 12,
  avgDailySales: 4,
  daysRemaining: 3,
  reorderPoint: 20,
  reorderQty: 30,
  ...over,
});

describe("forecastRowToPOPrefill (W-2473)", () => {
  it("a plain product orders reorderQty in pieces", () => {
    const { lines } = forecastRowToPOPrefill(row(), { unitsPerBox: null });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      productId: "p1",
      qty: "30",
      boxes: "",
      pieces: "",
      unitCost: "",
    });
    expect(lines[0].uid).toBeTruthy();
  });

  it("unit trap: a boxed product's 30 pieces are 2 cases + 6 loose pieces, never 30 boxes", () => {
    const { lines } = forecastRowToPOPrefill(row(), { unitsPerBox: 12 });
    expect(lines[0].boxes).toBe("2");
    expect(lines[0].pieces).toBe("6");
    expect(lines[0].boxes).not.toBe("30");
    expect(lines[0].qty).toBe("");
  });

  it("reorderQty 0 or missing falls back to reorder point minus stock, at least 1", () => {
    expect(forecastRowToPOPrefill(row({ reorderQty: 0 }), null).lines[0].qty).toBe("8");
    expect(forecastRowToPOPrefill(row({ reorderQty: null }), null).lines[0].qty).toBe("8");
    expect(
      forecastRowToPOPrefill(row({ reorderQty: 0, currentStock: 25 }), null).lines[0].qty,
    ).toBe("1");
    expect(
      forecastRowToPOPrefill(row({ reorderQty: 0, reorderPoint: null }), null).lines[0].qty,
    ).toBe("1");
  });

  it("carries no notes: stock figures must never reach the supplier's PO", () => {
    expect(forecastRowToPOPrefill(row(), null)).not.toHaveProperty("notes");
  });
});
