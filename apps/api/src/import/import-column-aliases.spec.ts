import {
  PRODUCT_IMPORT_COLUMNS,
  CUSTOMER_IMPORT_COLUMNS,
  INVENTORY_IMPORT_COLUMNS,
} from "@routeflow/types";
import {
  PRODUCT_IMPORT_COLUMNS as API_PRODUCT_IMPORT_COLUMNS,
  CUSTOMER_IMPORT_COLUMNS as API_CUSTOMER_IMPORT_COLUMNS,
  INVENTORY_IMPORT_COLUMNS as API_INVENTORY_IMPORT_COLUMNS,
} from "./import-column-aliases";

// The API mirrors the shared import-column alias lists (it may not value-import @routeflow/types
// at runtime). A spec runs through ts-jest, so it can — and pins the mirror to the source.
describe("import column alias mirror", () => {
  it("product columns equal @routeflow/types PRODUCT_IMPORT_COLUMNS", () => {
    expect(API_PRODUCT_IMPORT_COLUMNS).toEqual(PRODUCT_IMPORT_COLUMNS);
  });

  it("T14 (W-2407) Cost per box sits straight after Cost in both lists, never first (B1404)", () => {
    for (const list of [API_PRODUCT_IMPORT_COLUMNS, PRODUCT_IMPORT_COLUMNS]) {
      const fields = list.map((c) => c.field);
      expect(fields.indexOf("costPerBox")).toBe(fields.indexOf("standardCost") + 1);
      expect(fields[0]).not.toBe("costPerBox");
      expect(list.find((c) => c.field === "costPerBox")).toEqual({
        field: "costPerBox",
        canonical: "Cost per box",
        aliases: [
          "Cost per box",
          "Box Cost",
          "Case Cost",
          "Cost per case",
          "Pack Cost",
          "Cost per pack",
          "Cost/Box",
          "Cost (per box)",
        ],
      });
    }
  });

  it("customer columns equal @routeflow/types CUSTOMER_IMPORT_COLUMNS", () => {
    expect(API_CUSTOMER_IMPORT_COLUMNS).toEqual(CUSTOMER_IMPORT_COLUMNS);
  });

  it("inventory columns equal @routeflow/types INVENTORY_IMPORT_COLUMNS", () => {
    expect(API_INVENTORY_IMPORT_COLUMNS).toEqual(INVENTORY_IMPORT_COLUMNS);
  });
});
