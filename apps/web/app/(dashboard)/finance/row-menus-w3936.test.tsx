import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import PaymentsPage from "./payments/page";
import NewExpensePage from "./expenses/new/page";

/**
 * W-3936: both row menus opened only through CSS focus, which Safari doesn't give a pressed button.
 * jsdom has no CSS, so this pins what the press itself does: the entries exist only after it.
 */
const mockPush = jest.fn();
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => "/finance/payments",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: [] }), post: jest.fn() },
}));
const mockPayments = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoicePayments: () => mockPayments(),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api/suppliers", () => ({ useSuppliers: () => ({ data: { data: [] } }) }));
jest.mock("@/components/SupplierSelect", () => ({ SupplierSelect: () => null }));

beforeEach(() => jest.clearAllMocks());

function showPayment(over: object) {
  mockPayments.mockReturnValue({
    data: {
      data: [
        {
          id: "p1",
          paymentNumber: "PAY-1",
          amount: 40,
          method: "CASH",
          status: "PAID",
          createdAt: "2026-10-01T10:00:00.000Z",
          paidAt: "2026-10-01T10:00:00.000Z",
          settledAt: null,
          reference: null,
          invoice: { id: "i1", invoiceNumber: "INV-1", customer: { businessName: "Acme Foods" } },
          ...over,
        },
      ],
      meta: { total: 1, page: 1, limit: 25, totalPages: 1 },
      summary: { totalReceived: 40, count: 1, advanceBalance: 0 },
    },
    isLoading: false,
  });
  renderWithProviders(<PaymentsPage />);
}

describe("a payment's row menu", () => {
  const table = () => within(screen.getByRole("table"));
  const open = () =>
    userEvent.click(table().getByRole("button", { name: "More actions for PAY-1" }));
  const entries = () => screen.queryAllByRole("menuitem").map((e) => e.textContent);

  it.each([
    ["a paid payment", {}, ["View receipt", "View invoice", "Void"]],
    ["a void payment", { status: "VOID" }, ["View receipt", "View invoice"]],
    [
      "one receipt over several invoices",
      { receiptGroup: { number: "PAY-1", invoices: [{ id: "i1", invoiceNumber: "INV-1" }] } },
      ["View receipt", "View invoice"],
    ],
  ])("%s: a press opens it, outside the table, without opening the row", async (_n, over, want) => {
    showPayment(over);
    expect(screen.queryByText("View receipt")).toBeNull();
    await open();
    expect(entries()).toEqual(want);
    expect(screen.getByRole("menu").closest("table")).toBeNull();
    expect(mockPush).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(entries()).toEqual([]));
  });

  it("View receipt opens the payment, once", async () => {
    showPayment({});
    await open();
    await userEvent.click(screen.getByRole("menuitem", { name: "View receipt" }));
    expect(mockPush.mock.calls).toEqual([["/finance/payments/p1"]]);
    // the row behind it opens the same page, but only on its own press
    await userEvent.click(table().getByText("PAY-1"));
    expect(mockPush).toHaveBeenCalledTimes(2);
  });

  it("View invoice stays a link, so it can open in a new tab", async () => {
    showPayment({});
    await open();
    const link = screen.getByRole("menuitem", { name: "View invoice" });
    expect(link).toHaveAttribute("href", "/invoices/i1");
    link.addEventListener("click", (e) => e.preventDefault()); // jsdom can't navigate
    await userEvent.click(link);
    expect(mockPush).not.toHaveBeenCalled(); // the row behind it stays shut
  });

  it("Void asks first, also by keyboard", async () => {
    showPayment({});
    table().getByRole("button", { name: "More actions for PAY-1" }).focus();
    await userEvent.keyboard("{Enter}{End}{Enter}");
    expect(screen.getByText("Void payment?")).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
  });
});

it("an expense line's menu clones and removes that line", async () => {
  renderWithProviders(<NewExpensePage />);
  await userEvent.click(screen.getByRole("button", { name: /itemi[sz]e/i }));
  const notes = () =>
    screen.getAllByPlaceholderText("Notes").map((n) => (n as HTMLInputElement).value);
  const pick = async (row: number, entry: string) => {
    await userEvent.click(screen.getByRole("button", { name: `More actions for line ${row}` }));
    expect(screen.getAllByRole("menuitem").map((e) => e.textContent)).toEqual([
      "Clone row",
      "Remove",
    ]);
    await userEvent.click(screen.getByRole("menuitem", { name: entry }));
  };
  await userEvent.type(screen.getAllByPlaceholderText("Notes")[0], "fuel");
  const before = notes();
  expect(screen.queryByText("Clone row")).toBeNull();
  await pick(1, "Clone row");
  expect(notes().filter((n) => n === "fuel")).toHaveLength(2);
  await pick(1, "Remove");
  expect(notes()).toHaveLength(before.length);
  // the menu's own line is gone: the page still takes a press
  await userEvent.click(screen.getByRole("button", { name: "Add row" }));
  expect(notes()).toHaveLength(before.length + 1);
});
