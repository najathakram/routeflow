import {
  DEFAULT_LIST_PAGE_SIZE,
  LIST_PAGE_SIZES,
  PREF,
  PREFERENCE_KEYS,
  LIST_PAGE_SIZE_RULES,
  PRODUCT_LIST_PAGE_SIZES,
  listPageSizePrefKey,
  parseListPageSize,
  resolveListPageSize,
} from "@routeflow/types";

// IF-9b: the rows-per-page rules shared by web, mobile and (as a pinned copy) the api.

describe("list page size preference (IF-9b)", () => {
  it("list.customers.pageSize accepts 10, 20, 50, 100", () => {
    expect(listPageSizePrefKey("customers")).toBe("list.customers.pageSize");
    for (const n of [10, 20, 50, 100]) {
      expect(parseListPageSize(String(n))).toBe(n);
      expect(parseListPageSize(n)).toBe(n);
    }
    expect([...LIST_PAGE_SIZES]).toEqual([10, 20, 50, 100]);
  });

  it("refuses 37 and anything else off the list", () => {
    for (const bad of ["37", 37, "0", "-20", "20.0", "1e2", "", "abc", null, undefined, {}, [20]]) {
      expect(parseListPageSize(bad)).toBeNull();
    }
  });

  it("the person's choice wins, then the business default, then 20", () => {
    expect(resolveListPageSize("20", "100")).toBe(20);
    expect(resolveListPageSize(undefined, "100")).toBe(100);
    expect(resolveListPageSize(undefined, undefined)).toBe(20);
    expect(resolveListPageSize("37", "50")).toBe(50);
    expect(resolveListPageSize("37", "37")).toBe(DEFAULT_LIST_PAGE_SIZE);
  });

  it("each screen has its own sizes: Products alone adds 200 and defaults to 50", () => {
    expect([...PRODUCT_LIST_PAGE_SIZES]).toEqual([10, 20, 50, 100, 200]);
    expect(LIST_PAGE_SIZE_RULES.products.fallback).toBe(50);
    expect(resolveListPageSize("200", undefined, "products")).toBe(200);
    expect(resolveListPageSize("200", undefined, "customers")).toBe(20);
    expect(resolveListPageSize("200", undefined, "customerInvoices")).toBe(20);
    expect(resolveListPageSize(undefined, undefined, "products")).toBe(50);
    expect(resolveListPageSize(undefined, "20", "products")).toBe(20);
    expect(resolveListPageSize("0", undefined, "products")).toBe(50);
    expect(parseListPageSize("200")).toBeNull();
    expect(parseListPageSize("200", PRODUCT_LIST_PAGE_SIZES)).toBe(200);
  });

  it("each screen's key is allow-listed for PATCH /users/me/preferences", () => {
    expect(PREF.customersPageSize).toBe(listPageSizePrefKey("customers"));
    expect(PREF.invoicesPageSize).toBe(listPageSizePrefKey("invoices"));
    expect(PREF.productsPageSize).toBe(listPageSizePrefKey("products"));
    expect(PREF.customerInvoicesPageSize).toBe(listPageSizePrefKey("customerInvoices"));
    expect(PREFERENCE_KEYS).toEqual(
      expect.arrayContaining([
        "list.customers.pageSize",
        "list.invoices.pageSize",
        "list.products.pageSize",
        "list.customerInvoices.pageSize",
      ]),
    );
  });
});
