import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DUE_SOON_DAYS,
  HISTORY_CSV_HEADERS,
  HISTORY_EXPORT_LIMIT,
  HISTORY_FILTERS,
  SEARCH_DEBOUNCE_MS,
  historyCsvRows,
  historyExportParams,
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
  limit: 20,
};

describe("constants", () => {
  it("pins the debounce and window", () => {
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
      limit: 20,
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
      limit: 20,
      sortBy: "issueDate",
      sortOrder: "desc",
      ...extra,
    });
  });

  it("sends a trimmed search only when non-empty", () => {
    expect(historyQueryParams({ ...base, search: "  INV-12 " }).search).toBe("INV-12");
    expect("search" in historyQueryParams({ ...base, search: "   " })).toBe(false);
  });

  it("W-3532: a search also looks for product words, in the list and the CSV alike", () => {
    const state = { ...base, search: "mint pod" };
    expect(historyQueryParams(state).searchProducts).toBe(true);
    expect(historyExportParams(state).searchProducts).toBe(true);
    expect("searchProducts" in historyQueryParams(base)).toBe(false);
  });

  it.each([
    "components/CommandPalette.tsx",
    "app/(dashboard)/returns/_components/FindSaleByNumber.tsx",
    "app/(dashboard)/returns/_components/RecordInlineReturnDialog.tsx",
    "app/(dashboard)/credit-notes/_components/CreditMemoForm.tsx",
  ])("W-3532: %s looks for one invoice, so it never asks for product matches", (file) => {
    expect(readFileSync(join(__dirname, "..", file), "utf8")).not.toContain("searchProducts");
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

// LT-4 (backlog row 02 follow-up): CSV export of the history. The export runs the SAME server filters as the screen,
// from page 1, up to the list API's 1,000-row ceiling, and writes the same figures the table shows.
describe("historyExportParams", () => {
  it("keeps the view's filter, search and sort, from page 1 at the export limit", () => {
    expect(HISTORY_EXPORT_LIMIT).toBe(1000);
    const p = historyExportParams({
      customerId: "c1",
      filter: "overdue",
      search: " INV-9 ",
      sortBy: "dueDate",
      sortOrder: "asc",
      page: 4,
    });
    expect(p).toEqual({
      customerId: "c1",
      page: 1,
      limit: 1000,
      sortBy: "dueDate",
      sortOrder: "asc",
      isOverdue: true,
      search: "INV-9",
      searchProducts: true,
    });
  });
});

describe("historyCsvRows", () => {
  const inv = {
    invoiceNumber: "INV-7",
    issueDate: "2026-11-01T00:00:00.000Z",
    dueDate: "2026-11-10T00:00:00.000Z",
    total: 120.5,
    paidAmount: 20,
    creditApplied: 5.1,
    advanceApplied: 0.2,
    balanceDue: 95.2,
    isOverdue: true,
    status: "PARTIAL",
  };

  it("has one header per column the table shows, with credit and advance each in their own column (R-455)", () => {
    expect(HISTORY_CSV_HEADERS).toEqual([
      "Invoice #",
      "Date",
      "Due Date",
      "Total",
      "Paid",
      "Credit",
      "Advance",
      "Balance Due",
      "Days overdue",
      "Status",
    ]);
  });

  it("writes the table's figures: cash paid, credit and advance apart, days overdue on the tenant day [folded: 25.30 paid or 5.30 credit]", () => {
    expect(historyCsvRows([inv as never], "2026-11-29")).toEqual([
      [
        "INV-7",
        "2026-11-01",
        "2026-11-10",
        "120.50",
        "20.00",
        "5.10",
        "0.20",
        "95.20",
        19,
        "Partial · Overdue by 19 days",
      ],
    ]);
  });

  it("R-581: the Status cell is the word the table shows, never the raw status [SENT]", () => {
    const sent = { ...inv, status: "SENT", paidAmount: 0, creditApplied: 0, advanceApplied: 0 };
    expect(historyCsvRows([sent as never], "2026-11-29")[0][9]).toBe("Overdue by 19 days");
    const paid = { ...inv, status: "PAID", isOverdue: false, balanceDue: 0 };
    expect(historyCsvRows([paid as never], "2026-11-29")[0][9]).toBe("Paid");
  });

  it("a row that is not overdue has an empty days cell, never 0, and missing dates are empty", () => {
    const row = {
      ...inv,
      isOverdue: false,
      issueDate: null,
      dueDate: null,
      creditApplied: 0,
      advanceApplied: 0,
    };
    expect(historyCsvRows([row as never], "2026-11-29")).toEqual([
      ["INV-7", "", "", "120.50", "20.00", "0.00", "0.00", "95.20", "", "Partial"],
    ]);
  });
});
