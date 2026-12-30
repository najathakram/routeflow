import * as React from "react";
import userEvent from "@testing-library/user-event";
import {
  act,
  screen,
  within,
  waitFor,
  createTestQueryClient,
  renderWithProviders,
} from "@/test-utils/render";
import { BILL_COLUMNS } from "./_components/BillsList";
import ExpensesPage from "./page";

/**
 * W-2855: the supplier's invoice number on the bills list, and the business's choice of columns
 * (a TENANT_ADMIN chooses, everyone at the business sees it, stored by the server).
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(""),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
let mockRole = "TENANT_ADMIN";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: mockRole } }),
}));

const mockGet = jest.fn();
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    post: jest.fn(),
  },
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: { data: [] } }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
}));
const BILL = {
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "RECEIVED",
  billDate: "2026-01-05T00:00:00.000Z",
  dueDate: "2099-01-05T00:00:00.000Z",
  totalOwed: 200,
  totalPaid: 50,
  items: [{ id: "i1", productId: "p1" }],
  createdAt: "2026-01-05T00:00:00.000Z",
  updatedAt: "2026-01-05T00:00:00.000Z",
};
const BILLS = [
  {
    ...BILL,
    id: "b-a",
    billNumber: "BILL-A",
    supplierInvoiceNumber: "INV1001",
    purchaseOrder: { id: "po-1", poNumber: "PO-7" },
  },
  { ...BILL, id: "b-b", billNumber: "BILL-B", supplierInvoiceNumber: null },
];
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: BILLS, meta: { total: 2, page: 1, limit: 20, totalPages: 1 } },
    isLoading: false,
    isError: false,
  }),
  useCreateVendorBill: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

/** The server's stored choice. */
let stored: string[] = [];
beforeEach(() => {
  mockRole = "TENANT_ADMIN";
  stored = [];
  mockGet.mockReset();
  mockPatch.mockReset();
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data: url === "/settings" ? { timezone: "UTC", listColumns: { vendorBills: stored } } : {},
    }),
  );
  mockPatch.mockImplementation((_url: string, body: { hidden: string[] }) => {
    stored = body.hidden;
    return Promise.resolve({ data: body });
  });
});

const table = () => screen.getByRole("table");
const headers = () =>
  within(table())
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.trim() ?? "")
    .filter(Boolean);
const cards = (c: HTMLElement) =>
  within(c.querySelector("ul.md\\:hidden") as HTMLElement).getAllByRole("listitem");
const ready = () => screen.findAllByText("BILL-A");
const openPicker = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await screen.findByRole("button", { name: "Columns" }));

describe("bills list: the supplier's invoice number", () => {
  it("is a column right after Supplier, with a spoken 'not recorded' for a bill without one", async () => {
    const { container } = renderWithProviders(<ExpensesPage />);
    await ready();
    const h = headers();
    expect(h[h.findIndex((x) => x.startsWith("Supplier")) + 1]).toBe("Supplier's invoice no.");
    expect(within(table()).getByText("INV1001")).toBeInTheDocument();
    expect(within(table()).getByText("not recorded")).toHaveClass("sr-only");
    const [a, b] = cards(container);
    expect(a).toHaveTextContent("Supplier's invoice no. INV1001");
    expect(b).not.toHaveTextContent("Supplier's invoice no.");
  });

  it("the search box says it finds that number", async () => {
    renderWithProviders(<ExpensesPage />);
    await ready();
    expect(screen.getByLabelText("Search bills")).toHaveAttribute(
      "placeholder",
      "Bill #, supplier or supplier's invoice no.",
    );
  });

  it("every table header has its entry in the column list", async () => {
    renderWithProviders(<ExpensesPage />);
    await ready();
    const labels = BILL_COLUMNS.map((c) => c.label);
    expect(headers()).toEqual(labels);
  });
});

it("W-3323, sorted by Status: a bill that credit paid stands with the Paid ones", async () => {
  const user = userEvent.setup();
  const [a, b] = BILLS;
  BILLS[1] = { ...b, totalPaid: 200 };
  try {
    renderWithProviders(<ExpensesPage />);
    await ready();
    const order = () =>
      within(table())
        .getAllByText(/^BILL-[AB]$/)
        .map((el) => el.textContent);
    const status = within(table()).getByRole("columnheader", { name: /^Status/ });
    await user.click(status);
    const first = order();
    await user.click(status);
    expect([first, order()].sort()).toEqual([
      ["BILL-A", "BILL-B"],
      ["BILL-B", "BILL-A"],
    ]);
  } finally {
    [BILLS[0], BILLS[1]] = [a, b];
  }
});

describe("bills list: the business's columns", () => {
  it("hides the stored columns from the table and the cards, and keeps Bill # and Supplier", async () => {
    stored = ["billNumber", "supplier", "supplierInvoiceNumber", "balance", "status", "nope"];
    const { container } = renderWithProviders(<ExpensesPage />);
    await ready();
    const h = headers().join("|");
    expect(h).toContain("Bill #");
    expect(h).toContain("Supplier");
    expect(h).not.toMatch(/invoice no|Balance|Status/);
    expect(within(table()).queryByText("INV1001")).toBeNull();
    const [a] = cards(container);
    expect(a).not.toHaveTextContent("INV1001");
    expect(a).not.toHaveTextContent("Balance");
  });

  it("no column shows before the stored choice has arrived", () => {
    mockGet.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<ExpensesPage />);
    expect(screen.queryByText("INV1001")).toBeNull();
    expect(headers().join("|")).toMatch(/^Bill #\|Supplier *$/);
  });

  it("a failed settings read shows everything and offers no button", async () => {
    mockGet.mockImplementation((url: string) =>
      url === "/settings" ? Promise.reject(new Error("x")) : Promise.resolve({ data: {} }),
    );
    renderWithProviders(<ExpensesPage />);
    await waitFor(() => expect(within(table()).getByText("INV1001")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });

  it("an admin's ticks save the whole set, two quick ticks keep both, Reset saves none", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ExpensesPage />);
    await ready();
    await openPicker(user);
    // Visible, not only the screen reader's copy.
    const sentence =
      "Choose what this list shows. Saved for everyone in your business. Bill # and Supplier always show.";
    const seen = screen.getAllByText(sentence).filter((el) => !el.closest(".sr-only"));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveAttribute("aria-hidden", "true");
    // 44 px targets on a phone.
    expect(screen.getByRole("checkbox", { name: "Paid" }).closest("label")).toHaveClass(
      "max-md:min-h-[44px]",
    );
    for (const name of ["Reset to default", "Done"])
      expect(screen.getByRole("button", { name })).toHaveClass("max-md:min-h-[44px]");
    expect(screen.queryByRole("checkbox", { name: "Bill #" })).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Status" }));
    await user.click(screen.getByRole("checkbox", { name: "Paid" }));
    await waitFor(() => expect(stored).toEqual(["status", "paid"]));
    expect(mockPatch).toHaveBeenLastCalledWith("/settings/list-columns", {
      list: "vendorBills",
      hidden: ["status", "paid"],
    });
    expect(screen.getByRole("checkbox", { name: "Status" })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() => expect(stored).toEqual([]));
  });

  it("a refused save puts the column back", async () => {
    const user = userEvent.setup();
    mockPatch.mockRejectedValue({ response: { status: 500, data: {} } });
    renderWithProviders(<ExpensesPage />);
    await ready();
    await openPicker(user);
    await user.click(screen.getByRole("checkbox", { name: "Paid" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Paid" })).toBeChecked());
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });

  it("the button and the open window stay when a later settings read fails", async () => {
    const user = userEvent.setup();
    const { queryClient } = renderWithProviders(<ExpensesPage />);
    await ready();
    await openPicker(user);
    mockGet.mockImplementation((url: string) =>
      url === "/settings" ? Promise.reject(new Error("x")) : Promise.resolve({ data: {} }),
    );
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["settings"] });
    });
    await waitFor(() => expect(queryClient.getQueryState(["settings"])?.status).toBe("error"));
    expect(screen.getByRole("checkbox", { name: "Paid" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Columns", hidden: true })).toBeInTheDocument();
  });

  it("a second tick after leaving and coming back keeps the first, still being saved", async () => {
    const user = userEvent.setup();
    const sent: string[][] = [];
    let answer = () => {};
    mockPatch.mockImplementation((_url: string, body: { hidden: string[] }) => {
      sent.push(body.hidden);
      return new Promise((resolve) => {
        answer = () => {
          stored = body.hidden;
          resolve({ data: body });
        };
      });
    });
    const queryClient = createTestQueryClient();
    queryClient.setDefaultOptions({ queries: { retry: false, gcTime: Infinity } });
    const first = renderWithProviders(<ExpensesPage />, { queryClient });
    await ready();
    await openPicker(user);
    await user.click(screen.getByRole("checkbox", { name: "Status" }));
    first.unmount();
    renderWithProviders(<ExpensesPage />, { queryClient });
    await ready();
    expect(headers()).not.toContain("Status");
    await openPicker(user);
    await user.click(screen.getByRole("checkbox", { name: "Paid" }));
    await act(async () => answer());
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual(["status", "paid"]);
  });

  it("a late bill still says Overdue on its card and row with Due date hidden", async () => {
    stored = ["dueDate"];
    BILLS[1]!.dueDate = "2020-01-05T00:00:00.000Z";
    const { container } = renderWithProviders(<ExpensesPage />);
    await ready();
    const [a, b] = cards(container);
    expect(a).not.toHaveTextContent(/Due |Overdue/);
    expect(b).toHaveTextContent("Overdue");
    expect(b).not.toHaveTextContent("Due Jan");

    const row = (no: string) => within(table()).getByText(no).closest("tr") as HTMLTableRowElement;
    expect(row("BILL-A")).not.toHaveTextContent("Overdue");
    expect(row("BILL-B").cells[1]).toHaveTextContent("Overdue");
    expect(row("BILL-B")).toHaveClass("!border-l-red-400");
    BILLS[1]!.dueDate = "2099-01-05T00:00:00.000Z";
  });

  it("OPERATOR sees the business's choice and no button", async () => {
    mockRole = "OPERATOR";
    stored = ["paid"];
    renderWithProviders(<ExpensesPage />);
    await ready();
    expect(headers()).not.toContain("Paid");
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });
});
