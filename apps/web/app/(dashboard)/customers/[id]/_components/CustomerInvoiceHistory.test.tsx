import * as React from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { CustomerInvoiceHistory } from "./CustomerInvoiceHistory";

// W-1468: the customer page's invoice history is server-paged, server-filtered and server-sorted.
const useInvoices = jest.fn();
const refetch = jest.fn();
const downloadMutate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  useInvoices: (...a: unknown[]) => useInvoices(...a),
  useDownloadInvoicePdf: () => ({
    mutate: (...a: unknown[]) => downloadMutate(...a),
    isPending: false,
  }),
}));
const apiGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => apiGet(...a) },
}));
const downloadCsv = jest.fn();
jest.mock("@/lib/export", () => ({
  ...jest.requireActual("@/lib/export"),
  downloadCsv: (...a: unknown[]) => downloadCsv(...a),
}));
const toast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: (...a: unknown[]) => toast(...a) }),
}));
const print = jest.fn();
jest.mock("@/lib/use-print-invoice", () => ({
  usePrintInvoice: () => ({ print: (...a: unknown[]) => print(...a), printing: false }),
}));
jest.mock("@/components/account-statement/OpenBalanceButton", () => ({
  OpenBalanceButton: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  invoiceNumber: `INV-${id}`,
  customerId: "c1",
  status: "SENT",
  issueDate: "2026-11-01T00:00:00.000Z",
  dueDate: "2026-12-01T00:00:00.000Z",
  total: 100,
  balanceDue: 100,
  paidAmount: 0,
  creditApplied: 0,
  advanceApplied: 0,
  isOverdue: false,
  ...over,
});

let rows: unknown[] = [];
let total = 0;
let isError = false;
beforeEach(() => {
  useInvoices.mockReset();
  refetch.mockReset();
  print.mockReset();
  downloadMutate.mockReset();
  apiGet.mockReset();
  downloadCsv.mockReset();
  toast.mockReset();
  rows = [row("1")];
  total = 1;
  isError = false;
  useInvoices.mockImplementation((params: { page: number; limit: number }) => ({
    data: isError
      ? undefined
      : {
          data: rows,
          meta: {
            total,
            page: params.page,
            limit: params.limit,
            totalPages: Math.max(1, Math.ceil(total / params.limit)),
          },
        },
    isLoading: false,
    isError,
    refetch,
  }));
});

const lastParams = () => useInvoices.mock.calls[useInvoices.mock.calls.length - 1][0];
const view = () =>
  render(
    <CustomerInvoiceHistory
      customerId="c1"
      statement={undefined}
      statementFailed={false}
      tenantDay="2026-11-29"
    />,
  );

describe("T10 paging", () => {
  it("starts on page 1 of 25 newest first and pages through the server", () => {
    total = 60;
    view();
    expect(useInvoices.mock.calls[0][0]).toEqual({
      customerId: "c1",
      page: 1,
      limit: 25,
      sortBy: "issueDate",
      sortOrder: "desc",
    });
    expect(screen.getByText("Showing 1–25 of 60")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastParams().page).toBe(2);
    expect(screen.getByText("Showing 26–50 of 60")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastParams().page).toBe(3);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Previous" })).toBeEnabled();
  });

  it("steps back to the last page when the total shrinks under the current page (R-455)", () => {
    total = 60;
    const { rerender } = view();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastParams().page).toBe(3);
    total = 30; // two invoices paid or voided elsewhere, then a refetch: only 2 pages now
    rerender(
      <CustomerInvoiceHistory
        customerId="c1"
        statement={undefined}
        statementFailed={false}
        tenantDay="2026-11-29"
      />,
    );
    expect(lastParams().page).toBe(2);
    expect(screen.getByText("Showing 26–30 of 30")).toBeInTheDocument();
  });

  it("hides the footer when there are no invoices", () => {
    rows = [];
    total = 0;
    view();
    expect(screen.queryByText(/Showing/)).not.toBeInTheDocument();
  });
});

describe("T11 filters run on the server", () => {
  it.each([
    ["Outstanding", { statuses: ["SENT", "VIEWED", "PARTIAL", "OVERDUE"] }],
    ["Overdue", { isOverdue: true }],
    ["Due soon", { dueWithinDays: 7 }],
    ["Paid", { status: "PAID" }],
    ["Void", { status: "VOID" }],
  ])("the %s chip sends its param and goes back to page 1", (label, extra) => {
    total = 60;
    view();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastParams().page).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(lastParams()).toEqual(expect.objectContaining({ page: 1, ...extra }));
  });
});

describe("T12 search", () => {
  it("sends the search after 300 ms and returns to page 1", () => {
    jest.useFakeTimers();
    try {
      total = 60;
      view();
      fireEvent.click(screen.getByRole("button", { name: "Next" }));
      fireEvent.change(screen.getByRole("searchbox", { name: "Search invoices" }), {
        target: { value: "INV-12" },
      });
      expect("search" in lastParams()).toBe(false);
      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(lastParams()).toEqual(expect.objectContaining({ search: "INV-12", page: 1 }));
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("T13 sort", () => {
  it("a new header starts at desc, a second click toggles, aria-sort follows", () => {
    view();
    const th = () => screen.getByRole("columnheader", { name: /due date/i });
    expect(th()).toHaveAttribute("aria-sort", "none");
    fireEvent.click(within(th()).getByRole("button"));
    expect(lastParams()).toEqual(expect.objectContaining({ sortBy: "dueDate", sortOrder: "desc" }));
    expect(th()).toHaveAttribute("aria-sort", "descending");
    fireEvent.click(within(th()).getByRole("button"));
    expect(lastParams()).toEqual(expect.objectContaining({ sortBy: "dueDate", sortOrder: "asc" }));
    expect(th()).toHaveAttribute("aria-sort", "ascending");
  });
});

describe("T15 row figures", () => {
  it("shows cash paid, the credit and advance lines apart, and days overdue; a non-overdue row shows a dash", () => {
    rows = [
      row("1", {
        status: "PARTIAL",
        paidAmount: 40,
        creditApplied: 10.1,
        advanceApplied: 0.2,
        isOverdue: true,
        dueDate: "2026-11-20T00:00:00.000Z",
      }),
      row("2"),
    ];
    total = 2;
    view();
    const r1 = screen.getByText("INV-1").closest("tr")!;
    expect(within(r1).getByText("$40.00")).toBeInTheDocument();
    expect(within(r1).getByText("+$10.10 credit")).toBeInTheDocument();
    expect(within(r1).getByText("+$0.20 advance")).toBeInTheDocument();
    expect(within(r1).getByText("9 days")).toBeInTheDocument();
    const r2 = screen.getByText("INV-2").closest("tr")!;
    expect(within(r2).queryByText(/credit|advance/)).not.toBeInTheDocument();
    expect(within(r2).queryByText(/days?$/)).not.toBeInTheDocument();
  });
});

describe("T16 print", () => {
  it("prints that invoice once and disables only that row's button while pending", async () => {
    rows = [row("1"), row("2")];
    total = 2;
    let release: (v: boolean) => void = () => {};
    print.mockImplementation(() => new Promise<boolean>((r) => (release = r)));
    view();
    const b1 = screen.getByRole("button", { name: "Print invoice INV-1" });
    const b2 = screen.getByRole("button", { name: "Print invoice INV-2" });
    fireEvent.click(b1);
    expect(print).toHaveBeenCalledTimes(1);
    expect(print).toHaveBeenCalledWith("1");
    expect(b1).toBeDisabled();
    expect(b2).toBeEnabled();
    await act(async () => {
      release(true);
    });
    expect(b1).toBeEnabled();
  });
});

describe("states", () => {
  it("a failed read shows the error and Retry", () => {
    isError = true;
    view();
    expect(screen.getByText("Couldn't load invoices")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("an empty filtered view says no match and offers no Create", () => {
    rows = [];
    total = 0;
    view();
    expect(screen.getByText("No invoices found")).toBeInTheDocument();
    expect(screen.getByText("Create Invoice")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Paid" }));
    expect(screen.getByText("No invoices match")).toBeInTheDocument();
    expect(screen.queryByText("Create Invoice")).not.toBeInTheDocument();
  });

  // LT-4 (backlog row 02 follow-up): download one invoice's PDF from its row, and export the history as CSV.
  it("downloads that row's PDF through the shared hook, named by its invoice number", () => {
    rows = [row("1"), row("2")];
    total = 2;
    view();
    fireEvent.click(screen.getByRole("button", { name: "Download invoice INV-2 as PDF" }));
    expect(downloadMutate).toHaveBeenCalledTimes(1);
    expect(downloadMutate.mock.calls[0][0]).toBe("2");
    // the success callback saves the blob under the invoice number
    const click = jest.fn();
    const realCreate = document.createElement.bind(document);
    const spy = jest.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = realCreate(tag);
      if (tag === "a") (el as HTMLAnchorElement).click = click;
      return el;
    });
    const createUrl = jest.fn(() => "blob:x");
    const revokeUrl = jest.fn();
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: revokeUrl });
    act(() => downloadMutate.mock.calls[0][1].onSuccess({ url: "u", blob: new Blob(["%PDF"]) }));
    const anchor = spy.mock.results.find((r) => (r.value as HTMLElement).tagName === "A")
      ?.value as HTMLAnchorElement;
    expect(anchor.download).toBe("INV-2.pdf");
    expect(click).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("a failed PDF says so instead of failing silently", () => {
    view();
    fireEvent.click(screen.getByRole("button", { name: "Download invoice INV-1 as PDF" }));
    act(() => downloadMutate.mock.calls[0][1].onError(new Error("boom")));
    expect(toast).toHaveBeenCalledWith(
      // SA-C 7285813529: the house "Couldn't …" / "Try again." pattern, no "Please".
      expect.objectContaining({
        title: "Couldn't download the PDF",
        description: "Try again.",
        variant: "error",
      }),
    );
  });

  it("exports the CSV with the view's own filters from page 1 [only the page on screen: 25 rows]", async () => {
    rows = [row("1")];
    total = 30;
    apiGet.mockResolvedValue({
      data: {
        data: [
          row("1", {
            invoiceNumber: "INV-9",
            isOverdue: true,
            dueDate: "2026-11-19T00:00:00.000Z",
          }),
        ],
        meta: { total: 30 },
      },
    });
    view();
    fireEvent.click(screen.getByRole("button", { name: "Overdue" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    });
    expect(apiGet).toHaveBeenCalledWith("/invoices", {
      params: expect.objectContaining({ customerId: "c1", isOverdue: true, page: 1, limit: 1000 }),
    });
    expect(downloadCsv).toHaveBeenCalledTimes(1);
    const [filename, headers, csvRows] = downloadCsv.mock.calls[0];
    expect(filename).toMatch(/^customer-invoices-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(headers[0]).toBe("Invoice #");
    expect(csvRows[0][0]).toBe("INV-9");
    expect(headers[8]).toBe("Days overdue");
    expect(csvRows[0][8]).toBe(10);
    expect(toast).not.toHaveBeenCalled();
  });

  it("over 1,000 rows it exports the first 1,000 and says how many were left", async () => {
    apiGet.mockResolvedValue({ data: { data: [row("1")], meta: { total: 1250 } } });
    view();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    });
    expect(toast).toHaveBeenCalledWith(
      // SA-C 7285813529: a thousands separator, and how to get the rest.
      expect.objectContaining({
        title: "Exported the first 1,000 invoices",
        description: "Narrow the filters to export the rest.",
        variant: "warning",
      }),
    );
  });

  it("a failed export says so", async () => {
    apiGet.mockRejectedValue(new Error("network"));
    view();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    });
    expect(downloadCsv).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      // SA-C 7285813529: say what failed (an export, not a load), never a bare "failed".
      expect.objectContaining({
        title: "Couldn't export the CSV",
        description: "Try again.",
        variant: "error",
      }),
    );
  });
});
