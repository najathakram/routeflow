import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, within, waitFor, renderWithProviders } from "@/test-utils/render";
import { INVOICE_COLUMNS } from "./invoice-columns";
import InvoicesPage from "./page";

/** W-2863: the business's choice of columns on the invoices list. A buyer (CUSTOMER) is never asked. */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => "/invoices",
  useSearchParams: () => new URLSearchParams(""),
}));
const mockPush = jest.fn();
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
const mockEmpty = { rows: false, late: false, status: "SENT" };
const FIVE = ["Acme Pod 30K 5-CT", "Acme Bolt", "Acme Nut", "Acme Tea", "Other lines"].map(
  (name, i) => ({ name, headline: `${i + 3} pcs` }),
);
let sold: typeof FIVE | "late" | "fails" | "unread" = FIVE;
const soldReads = () => mockGet.mock.calls.filter(([url]) => url === "/invoices/sold");
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: () => {
    const rows = mockEmpty.rows
      ? []
      : [
          {
            id: "inv-1",
            invoiceNumber: "INV1001",
            status: mockEmpty.status,
            total: 100,
            balanceDue: 40,
            toCollect: "TO_COLLECT",
            isOverdue: mockEmpty.late,
            createdAt: "2026-01-01T00:00:00.000Z",
            issueDate: "2026-01-05T00:00:00.000Z",
            dueDate: "2099-02-05T00:00:00.000Z",
            customer: { businessName: "Acme Foods" },
            staffNote: "Call Acme first",
          },
        ];
    return {
      data: { data: rows, meta: { total: rows.length, page: 1, limit: 20, totalPages: 1 } },
      isLoading: false,
      isError: false,
    };
  },
  useInvoiceKpiSummary: () => ({ data: undefined }),
  useDeleteInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/bookkeeping", () => ({
  ...jest.requireActual("@/lib/api/bookkeeping"),
  useBookkeepingSummary: () => ({ data: undefined }),
}));

// The pager reads /settings on its own (before W-2863); left out so only the column read is counted.
jest.mock("@/components/list-kit/useListPageSize", () => ({
  useListPageSize: () => ({ limit: 20, setLimit: jest.fn(), limits: [20], ready: true }),
}));

let stored: string[] = [];
beforeEach(() => {
  mockRole = "TENANT_ADMIN";
  sold = FIVE;
  mockPush.mockReset();
  mockEmpty.rows = false;
  mockEmpty.late = false;
  mockEmpty.status = "SENT";
  stored = [];
  mockGet.mockReset();
  mockPatch.mockReset();
  mockGet.mockImplementation((url: string) => {
    if (url === "/invoices/sold" && sold === "late") return new Promise(() => {});
    if (url === "/invoices/sold" && sold === "fails") return Promise.reject(new Error("offline"));
    if (url === "/invoices/sold")
      return Promise.resolve({ data: sold === "unread" ? [] : [{ id: "inv-1", sold }] });
    return Promise.resolve({
      data: url === "/settings" ? { listColumns: { invoices: stored } } : {},
    });
  });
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
const card = (c: HTMLElement) => c.querySelector("ul.md\\:hidden li") as HTMLElement;
const row = () => within(table()).getAllByRole("row")[1]!;
const ready = () => screen.findByRole("button", { name: "Columns" });
// The note shares the cell of "What was sold", under its header (W-3656).
const HEADED = INVOICE_COLUMNS.filter((c) => !["source", "toCollect", "note"].includes(c.id));

describe("invoices list: the business's columns", () => {
  it("every table header has its entry in the column list", async () => {
    renderWithProviders(<InvoicesPage />);
    await ready();
    expect(headers()).toEqual(HEADED.map((c) => c.label));
  });

  it("hides the stored columns from the table and the card, never Invoice # or Customer", async () => {
    stored = INVOICE_COLUMNS.map((c) => c.id);
    const { container } = renderWithProviders(<InvoicesPage />);
    await ready();
    expect(headers()).toEqual(["Invoice #", "Customer"]);
    for (const where of [row(), card(container)]) {
      expect(where).toHaveTextContent("INV1001");
      expect(where).toHaveTextContent("Acme Foods");
      expect(where).not.toHaveTextContent(
        /\$|2026|2099|Sent|To collect|Manual|Balance|Due|Call Acme|note|Pod|lines/i,
      );
    }
  });

  it.each([
    ["SENT", "Overdue"],
    ["VOID", "Void"],
    ["DRAFT", "Draft"],
  ])("with Status and Due Date hidden, a late %s invoice says %s", async (status, word) => {
    mockEmpty.late = true;
    mockEmpty.status = status;
    stored = ["status", "dueDate"];
    const { container } = renderWithProviders(<InvoicesPage />);
    await ready();
    expect(row()).toHaveTextContent(word);
    expect(card(container)).toHaveTextContent(word);
  });

  it("To collect has its own choice: it stays in its cell when Status is hidden", async () => {
    stored = ["status"];
    renderWithProviders(<InvoicesPage />);
    await ready();
    expect(headers()).toContain("To collect");
    expect(headers()).not.toContain("Status");
    expect(row()).toHaveTextContent("To collect");
    expect(row()).not.toHaveTextContent("Sent");
  });

  it("W-3530: staff read the note in the row and on the card, and open its box there", async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<InvoicesPage />);
    await ready();
    expect(row()).toHaveTextContent("Call Acme first");
    expect(card(container)).toHaveTextContent("Call Acme first");
    await user.click(within(row()).getByRole("button", { name: /^Edit, private note/ }));
    expect(within(row()).getByRole("textbox", { name: "Private note" })).toHaveValue(
      "Call Acme first",
    );
  });

  it("W-3656: what was sold: two products, then the rest in the row, never the invoice", async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<InvoicesPage />);
    await ready();
    expect(await screen.findAllByText("Acme Bolt")).toHaveLength(2);
    expect(soldReads()).toEqual([
      ["/invoices/sold", { params: { ids: "inv-1" }, signal: expect.anything() }],
    ]);
    for (const where of [row(), card(container)]) {
      const products = () =>
        within(where)
          .getAllByRole("listitem")
          .map((li) => li.textContent);
      const two = ["Acme Pod 30K 5-CT · 3\u00a0pcs", "Acme Bolt · 4\u00a0pcs"];
      const button = () => within(where).getByRole("button", { name: /what was sold on INV1001$/ });
      expect(products()).toEqual(two);
      expect(within(where).getByText("Acme Bolt")).toHaveClass("break-words"); // the flavor is at the end: never cut
      for (let press = 0; press < 2; press++) {
        expect(button()).toHaveTextContent("+3 more");
        expect(button()).toHaveAttribute("aria-expanded", "false");
        await user.click(button());
        expect(products()).toHaveLength(5);
        expect(button()).toHaveAttribute("aria-expanded", "true");
        await user.click(button());
        expect(products()).toEqual(two);
      }
    }
    expect(within(card(container)).getByRole("button", { name: /what was sold/ })).toHaveClass(
      "min-h-[44px]",
      "relative",
      "z-10",
    );
    expect(mockPush).not.toHaveBeenCalled();
  });

  it.each([
    [["sold"], "Note", "Call Acme first", "Acme Pod"],
    [["note"], "What was sold", "Acme Pod", "Call Acme first"],
  ])("W-3656: with %j hidden the cell is headed %s", async (hidden, header, shown, gone) => {
    stored = hidden;
    renderWithProviders(<InvoicesPage />);
    await ready();
    expect(headers()).toContain(header);
    await waitFor(() => expect(row()).toHaveTextContent(shown));
    expect(row()).not.toHaveTextContent(gone);
    expect(soldReads()).toHaveLength(hidden[0] === "sold" ? 0 : 1); // off = never asked for
  });

  it.each([
    ["late", ""],
    ["fails", "Open to see the lines"],
    ["unread", "Open to see the lines"],
    [[], ""],
    [FIVE.slice(0, 1), "Acme Pod 30K 5-CT · 3\u00a0pcs"],
  ])("W-3656: %j: the list stands, the cell keeps its height and says %j", async (answer, says) => {
    sold = answer as typeof sold;
    stored = ["note"];
    renderWithProviders(<InvoicesPage />);
    await ready();
    const cell = () => within(row()).getAllByRole("cell")[3]!;
    await waitFor(() => expect(cell().textContent).toBe(says), { timeout: 5000 });
    expect(cell().firstChild).toHaveClass("min-h-[56px]");
    expect(row()).toHaveTextContent("INV1001");
  });

  it("the empty row spans the columns that show", async () => {
    mockEmpty.rows = true;
    stored = ["date", "total"];
    renderWithProviders(<InvoicesPage />);
    await ready();
    const cell = within(table()).getByText("No invoices yet").closest("td")!;
    expect(cell).toHaveAttribute(
      "colspan",
      String(within(table()).getAllByRole("columnheader", { hidden: true }).length),
    );
  });

  it("an admin's ticks are saved for the invoices list", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoicesPage />);
    await user.click(await ready());
    // Visible, with this list's own always-shown columns (the other copy is the screen reader's).
    const seen = screen.getAllByText(
      "Choose what this list shows. Saved for everyone in your business. Invoice # and Customer always show.",
    );
    expect(seen.filter((el) => !el.closest(".sr-only"))).toHaveLength(1);
    await user.click(screen.getByRole("checkbox", { name: "Balance Due" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenLastCalledWith("/settings/list-columns", {
        list: "invoices",
        hidden: ["balance"],
      }),
    );
  });

  it("a buyer sees everything at once, with no /settings call and no button", () => {
    mockRole = "CUSTOMER";
    stored = INVOICE_COLUMNS.map((c) => c.id);
    renderWithProviders(<InvoicesPage />);
    expect(headers()).toEqual(HEADED.map((c) => c.label).filter((l) => l !== "What was sold"));
    expect(row()).not.toHaveTextContent("Acme Pod"); // W-3656: the same
    expect(soldReads()).toEqual([]);
    expect(row()).not.toHaveTextContent("Call Acme first"); // W-3530: staff only, whatever the answer holds
    expect(row()).toHaveTextContent("$40.00");
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
    expect(mockGet).not.toHaveBeenCalledWith("/settings");
  });
});
