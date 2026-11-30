import {
  DUE_SOON_DAYS,
  HISTORY_FILTERS,
  HISTORY_PAGE_SIZE,
  SEARCH_DEBOUNCE_MS,
  historyQueryParams,
  invoiceRowFigures,
  type HistoryFilter,
} from "./customer-invoice-history";
import { OPEN_INVOICE_STATUS_LIST } from "./open-invoice-status";

const base = {
  customerId: "c1",
  filter: "all" as HistoryFilter,
  search: "",
  sortBy: "issueDate" as const,
  sortOrder: "desc" as const,
  page: 1,
};

describe("constants", () => {
  it("pins the page size, debounce and window", () => {
    expect(HISTORY_PAGE_SIZE).toBe(25);
    expect(SEARCH_DEBOUNCE_MS).toBe(300);
    expect(DUE_SOON_DAYS).toBe(7);
    expect(HISTORY_FILTERS.map((f) => f.label)).toEqual([
      "All",
      "Outstanding",
      "Overdue",
      "Due soon",
      "Paid",
      "Void",
    ]);
  });
});

describe("historyQueryParams (T10-T12)", () => {
  it("all: only the paging and sort keys", () => {
    expect(historyQueryParams(base)).toEqual({
      customerId: "c1",
      page: 1,
      limit: 25,
      sortBy: "issueDate",
      sortOrder: "desc",
    });
  });

  it.each([
    ["outstanding", { statuses: [...OPEN_INVOICE_STATUS_LIST] }],
    ["overdue", { isOverdue: true }],
    ["due-soon", { dueWithinDays: 7 }],
    ["paid", { status: "PAID" }],
    ["void", { status: "VOID" }],
  ] as const)("%s adds its server param", (filter, extra) => {
    expect(historyQueryParams({ ...base, filter, page: 2 })).toEqual({
      customerId: "c1",
      page: 2,
      limit: 25,
      sortBy: "issueDate",
      sortOrder: "desc",
      ...extra,
    });
  });

  it("sends a trimmed search only when non-empty", () => {
    expect(historyQueryParams({ ...base, search: "  INV-12 " }).search).toBe("INV-12");
    expect("search" in historyQueryParams({ ...base, search: "   " })).toBe(false);
  });
});

describe("invoiceRowFigures (T14)", () => {
  const inv = {
    paidAmount: 40,
    creditApplied: 10.1,
    advanceApplied: 0.2,
    isOverdue: true,
    dueDate: "2026-11-20T00:00:00.000Z",
  };
  it("keeps credit-note money and advance money apart (R-455), and counts days overdue", () => {
    expect(invoiceRowFigures(inv, "2026-11-29")).toEqual({
      paid: 40,
      credit: 10.1,
      advance: 0.2,
      daysOverdue: 9,
    });
  });
  it("is null days when not overdue or the tenant day is unknown", () => {
    expect(invoiceRowFigures({ ...inv, isOverdue: false }, "2026-11-29").daysOverdue).toBeNull();
    expect(invoiceRowFigures(inv, undefined).daysOverdue).toBeNull();
  });
  it("defaults missing amounts to 0", () => {
    expect(invoiceRowFigures({ isOverdue: undefined, dueDate: undefined }, "2026-11-29")).toEqual({
      paid: 0,
      credit: 0,
      advance: 0,
      daysOverdue: null,
    });
  });
});
