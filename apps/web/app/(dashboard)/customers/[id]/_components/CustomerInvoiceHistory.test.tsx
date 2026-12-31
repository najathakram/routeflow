import * as React from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { CustomerInvoiceHistory } from "./CustomerInvoiceHistory";

// W-1468: the customer page's invoice history is server-paged, server-filtered and server-sorted.
const useInvoices = jest.fn();
const refetch = jest.fn();
/**
 * R-581: the PDF hook behaves as TanStack Query v5's useMutation does. Each download is a promise the test settles;
 * `mutateAsync` returns it, while `mutate`'s per-call callbacks fire ONLY for the latest call (each mutate() detaches
 * the observer from the one before), so a flat mock can't hide a lost first download.
 */
type Download = {
  id: string;
  resolve: (v: { url: string; blob: Blob }) => void;
  reject: (e: unknown) => void;
};
const downloads: Download[] = [];
let latestMutate: object | null = null;
const startDownload = (id: string) =>
  new Promise<{ url: string; blob: Blob }>((resolve, reject) =>
    downloads.push({ id, resolve, reject }),
  );
jest.mock("@/lib/api/invoices", () => ({
  getInvoiceList: jest.requireActual("@/lib/api/invoices").getInvoiceList,
  useInvoices: (...a: unknown[]) => useInvoices(...a),
  useDownloadInvoicePdf: () => ({
    mutate: (
      id: string,
      cbs?: {
        onSuccess?: (v: { url: string; blob: Blob }) => void;
        onError?: (e: unknown) => void;
      },
    ) => {
      const mine = {};
      latestMutate = mine;
      startDownload(id).then(
        (v) => latestMutate === mine && cbs?.onSuccess?.(v),
        (e) => latestMutate === mine && cbs?.onError?.(e),
      );
    },
    mutateAsync: (id: string) => startDownload(id),
    isPending: false,
  }),
}));
const settle = (i: number, how: "ok" | "fail") =>
  act(async () => {
    if (how === "ok") downloads[i].resolve({ url: "u", blob: new Blob(["%PDF"]) });
    else downloads[i].reject(new Error("boom"));
  });
/** Anchor clicks, by the file name each anchor saved. */
function captureSaves() {
  const saved: string[] = [];
  const realCreate = document.createElement.bind(document);
  const spy = jest.spyOn(document, "createElement").mockImplementation((tag: string) => {
    const el = realCreate(tag);
    if (tag === "a")
      (el as HTMLAnchorElement).click = () => saved.push((el as HTMLAnchorElement).download);
    return el;
  });
  Object.assign(URL, { createObjectURL: jest.fn(() => "blob:x"), revokeObjectURL: jest.fn() });
  return { saved, restore: () => spy.mockRestore() };
}
let mockSold = false;
let mockNote = false;
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({
    show: (id: string) => (id === "note" ? mockNote : mockSold),
    loading: false,
    picker: null,
  }),
}));
// The person's saved preferences, as the server keeps them between two visits.
let mockPrefs: Record<string, string> = {};
jest.mock("@/lib/api/users", () => ({
  usePreferences: () => ({ data: mockPrefs }),
  useSavePreferences: () => ({
    mutate: (patch: Record<string, string>) => {
      mockPrefs = { ...mockPrefs, ...patch };
    },
  }),
}));
const mockSoldAsked = jest.fn();
jest.mock("@/lib/api/invoices-sold", () => ({
  useInvoicesSold: (list: { data?: { data: { id: string }[] } }, on: boolean) => {
    mockSoldAsked(
      on,
      list.data?.data.map((inv) => inv.id),
    );
    return () => [{ name: "Acme Bolt", headline: "3 pcs" }];
  },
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

// IF-9b: rows per page come from the list kit (the person's choice, else the business default, else 20).
let mockLimit = 20;
const mockSetLimit = jest.fn((n: number) => {
  mockLimit = n;
});
jest.mock("@/components/list-kit/useListPageSize", () => ({
  useListPageSize: () => ({
    limit: mockLimit,
    setLimit: (n: number) => mockSetLimit(n),
    limits: [10, 20, 50, 100],
    ready: true,
  }),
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
  downloads.length = 0;
  latestMutate = null;
  apiGet.mockReset();
  downloadCsv.mockReset();
  toast.mockReset();
  mockLimit = 20;
  mockSold = false;
  mockNote = false;
  mockPrefs = {};
  mockSetLimit.mockClear();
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

describe("W-3824 private note and remembered sort", () => {
  const note = "Acme: deliver to the back door";
  it("shows each invoice's private note in the list", () => {
    mockNote = true;
    rows = [row("1", { staffNote: note })];
    view();
    expect(screen.getByRole("columnheader", { name: "Note" })).toBeInTheDocument();
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit, private note on INV-1" })).toBeInTheDocument();
  });
  it("hides it when the business hid the column", () => {
    rows = [row("1", { staffNote: note })];
    view();
    expect(document.body).not.toHaveTextContent(note);
    expect(screen.queryByRole("button", { name: /private note/ })).not.toBeInTheDocument();
  });
  it("keeps the chosen sort when the customer is opened again", () => {
    const first = view();
    fireEvent.click(screen.getByRole("button", { name: "Total" }));
    fireEvent.click(screen.getByRole("button", { name: "Total" }));
    expect(lastParams()).toMatchObject({ sortBy: "total", sortOrder: "asc" });
    first.unmount();
    useInvoices.mockClear();
    view();
    expect(useInvoices.mock.calls[0][0]).toMatchObject({ sortBy: "total", sortOrder: "asc" });
    expect(mockPrefs).toEqual({ "list.customerInvoices.sort": "total:asc" });
  });
  it.each(["status:asc", "status", ""])(
    "a saved sort this tab doesn't have (%p) is newest first",
    (value) => {
      mockPrefs = { "list.customerInvoices.sort": value };
      view();
      expect(lastParams()).toMatchObject({ sortBy: "issueDate", sortOrder: "desc" });
    },
  );
});

describe("W-3656 what was sold", () => {
  it("the tab asks for the page's invoices and shows it; the CSV does not ask", async () => {
    mockSold = true;
    apiGet.mockResolvedValue({ data: { data: rows, meta: { total: 1 } } });
    view();
    expect(mockSoldAsked).toHaveBeenLastCalledWith(true, [row("1").id]);
    expect(screen.getByRole("columnheader", { name: "What was sold" })).toBeInTheDocument();
    expect(screen.getByRole("listitem")).toHaveTextContent("Acme Bolt · 3 pcs");
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    await act(async () => {});
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(apiGet.mock.calls[0][0]).toBe("/invoices");
  });
  it("the column is off for the business: no cell, no request", () => {
    view();
    expect(mockSoldAsked).toHaveBeenLastCalledWith(false, expect.anything());
    expect(document.body).not.toHaveTextContent(/What was sold|Acme Bolt/);
  });
});

describe("T10 paging", () => {
  it("starts on page 1 of 20 newest first (IF-9b: was 25) and pages through the server", () => {
    total = 60;
    view();
    expect(useInvoices.mock.calls[0][0]).toEqual({
      customerId: "c1",
      page: 1,
      limit: 20,
      sortBy: "issueDate",
      sortOrder: "desc",
    });
    expect(screen.getByText("Showing 1–20 of 60 invoices")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastParams().page).toBe(2);
    expect(screen.getByText("Showing 21–40 of 60 invoices")).toBeInTheDocument();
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
    expect(screen.getByText("Showing 21–30 of 30 invoices")).toBeInTheDocument();
  });

  it("hides the footer when there are no invoices", () => {
    rows = [];
    total = 0;
    view();
    expect(screen.queryByText(/Showing/)).not.toBeInTheDocument();
  });
});

describe("IF-9b rows per page", () => {
  it("125 invoices at 100 per page: page 1 holds 100, page 2 the other 25, no invoice twice", () => {
    mockLimit = 100;
    const all = Array.from({ length: 125 }, (_, i) => row(String(i + 1)));
    total = 125;
    useInvoices.mockImplementation((params: { page: number; limit: number }) => ({
      data: {
        data: all.slice((params.page - 1) * params.limit, params.page * params.limit),
        meta: {
          total,
          page: params.page,
          limit: params.limit,
          totalPages: Math.ceil(total / params.limit),
        },
      },
      isLoading: false,
      isError: false,
      refetch,
    }));
    view();
    expect(lastParams().limit).toBe(100);
    const seen = new Set<string>();
    const pageOne = screen.getAllByRole("link", { name: /^INV-\d+$/ }).map((a) => a.textContent!);
    expect(pageOne).toHaveLength(100);
    pageOne.forEach((n) => seen.add(n));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastParams()).toEqual(expect.objectContaining({ page: 2, limit: 100 }));
    const pageTwo = screen.getAllByRole("link", { name: /^INV-\d+$/ }).map((a) => a.textContent!);
    expect(pageTwo).toHaveLength(25);
    pageTwo.forEach((n) => {
      expect(seen.has(n)).toBe(false);
      seen.add(n);
    });
    expect(seen.size).toBe(125);
  });

  it("a pick in the kit pager is kept and goes back to page 1", () => {
    total = 60;
    view();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(lastParams().page).toBe(2);
    fireEvent.change(screen.getByRole("combobox", { name: /Rows per page/ }), {
      target: { value: "50" },
    });
    expect(mockSetLimit).toHaveBeenCalledWith(50);
    expect(lastParams()).toEqual(expect.objectContaining({ page: 1, limit: 50 }));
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
  it("downloads that row's PDF through the shared hook, named by its invoice number", async () => {
    rows = [row("1"), row("2")];
    total = 2;
    view();
    const cap = captureSaves();
    fireEvent.click(screen.getByRole("button", { name: "Download invoice INV-2 as PDF" }));
    expect(downloads.map((d) => d.id)).toEqual(["2"]);
    await settle(0, "ok");
    expect(cap.saved).toEqual(["INV-2.pdf"]);
    cap.restore();
  });

  it("R-581: two overlapping downloads both save, and each spinner clears [mutate's callbacks: INV-1 lost, stuck]", async () => {
    rows = [row("1"), row("2")];
    total = 2;
    view();
    const cap = captureSaves();
    const button = (n: string) =>
      screen.getByRole("button", { name: `Download invoice INV-${n} as PDF` });
    fireEvent.click(button("1"));
    fireEvent.click(button("2"));
    expect(downloads.map((d) => d.id)).toEqual(["1", "2"]);
    expect(button("1")).toBeDisabled();
    expect(button("2")).toBeDisabled();
    await settle(0, "ok");
    expect(cap.saved).toEqual(["INV-1.pdf"]);
    expect(button("1")).not.toBeDisabled();
    expect(button("2")).toBeDisabled();
    await settle(1, "ok");
    expect(cap.saved).toEqual(["INV-1.pdf", "INV-2.pdf"]);
    expect(button("2")).not.toBeDisabled();
    cap.restore();
  });

  it("R-581: the first of two overlapping downloads failing still says so and clears its spinner", async () => {
    rows = [row("1"), row("2")];
    total = 2;
    view();
    const button = (n: string) =>
      screen.getByRole("button", { name: `Download invoice INV-${n} as PDF` });
    fireEvent.click(button("1"));
    fireEvent.click(button("2"));
    await settle(0, "fail");
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Couldn't download the PDF" }),
    );
    expect(button("1")).not.toBeDisabled();
  });

  it("a failed PDF says so instead of failing silently", async () => {
    view();
    fireEvent.click(screen.getByRole("button", { name: "Download invoice INV-1 as PDF" }));
    await settle(0, "fail");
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
