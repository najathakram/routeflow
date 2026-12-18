import { UserRole } from "@prisma/client";
import { TobaccoController } from "./tobacco.controller";
import { principal, prismaDenying, readBody } from "../common/testing/cost-read-harness";

const as = (role: UserRole, denied: string[], method: string, body: unknown) =>
  readBody(TobaccoController, method, principal(role), prismaDenying(denied), body);
const HIDDEN: [UserRole, string[]] = [UserRole.OPERATOR, ["PRICING"]];

describe("tobacco reads follow the Pricing permission", () => {
  it("inventory, purchases, monthly, overview: value fields null with costVisible false for a hidden caller; qty, sales and tax kept", async () => {
    await expect(
      as(...HIDDEN, "getInventory", [
        { id: "p1", currentStock: 4, averageCost: 2.5, totalValue: 10 },
      ]).run(),
    ).resolves.toEqual([
      { id: "p1", currentStock: 4, averageCost: null, totalValue: null, costVisible: false },
    ]);
    await expect(
      as(...HIDDEN, "getPurchases", [{ id: "m1", quantity: 2, unitCost: 3, value: 6 }]).run(),
    ).resolves.toEqual([
      { id: "m1", quantity: 2, unitCost: null, value: null, costVisible: false },
    ]);
    await expect(
      as(...HIDDEN, "getMonthly", [
        { month: "2026-01", purchaseValue: 9, salesValue: 5, taxCollected: 1 },
      ]).run(),
    ).resolves.toEqual([
      { month: "2026-01", purchaseValue: null, salesValue: 5, taxCollected: 1, costVisible: false },
    ]);
    const overview = {
      flaggedProductCount: 1,
      inventory: { totalQty: 4, totalValue: 10 },
      purchases: { count: 1, totalQty: 2, totalValue: 6 },
      sales: { count: 1, totalQty: 1, totalValue: 5, totalTax: 1 },
    };
    await expect(as(...HIDDEN, "getOverview", overview).run()).resolves.toEqual({
      flaggedProductCount: 1,
      inventory: { totalQty: 4, totalValue: null },
      purchases: { count: 1, totalQty: 2, totalValue: null },
      sales: { count: 1, totalQty: 1, totalValue: 5, totalTax: 1 },
      costVisible: false,
    });
  });

  it("admins keep every value", async () => {
    const rows = [{ id: "p1", averageCost: 2.5, totalValue: 10 }];
    await expect(as(UserRole.TENANT_ADMIN, [], "getInventory", rows).run()).resolves.toEqual(rows);
  });

  it("GET /tobacco/reports nulls endingStockValue, totalPurchaseValue and row values for a hidden caller", async () => {
    const report = {
      id: "r1",
      totalQtyPurchased: "3",
      totalPurchaseValue: "9.00",
      totalSalesValue: "5.00",
      endingStockValue: "4.00",
      rows: [
        {
          name: "a",
          qtyPurchased: "3",
          purchaseValue: "9",
          salesValue: "5",
          endingStockValue: "4",
        },
      ],
    };
    await expect(as(...HIDDEN, "listReports", [report]).run()).resolves.toEqual([
      {
        ...report,
        totalPurchaseValue: null,
        endingStockValue: null,
        rows: [
          {
            name: "a",
            qtyPurchased: "3",
            purchaseValue: null,
            salesValue: "5",
            endingStockValue: null,
          },
        ],
        costVisible: false,
      },
    ]);
  });

  it("generate, csv and pdf refuse a hidden caller and issue no presigned URL", async () => {
    for (const m of ["generate", "downloadCsv", "downloadPdf"]) {
      const t = as(...HIDDEN, m, { url: "https://signed" });
      await expect(t.run()).rejects.toMatchObject({ status: 403 });
      expect(t.handler).not.toHaveBeenCalled();
    }
    await expect(
      as(UserRole.TENANT_ADMIN, [], "downloadCsv", { url: "https://signed" }).run(),
    ).resolves.toEqual({ url: "https://signed" });
  });

  it("sales and settings carry no cost rule", async () => {
    await expect(as(...HIDDEN, "getSales", [{ subtotal: 5 }]).run()).resolves.toEqual([
      { subtotal: 5 },
    ]);
  });
});
