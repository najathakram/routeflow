import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, within, renderWithProviders } from "@/test-utils/render";
import FinancePaymentsPage from "./page";

/**
 * UXG-R10 C5 PR-2: below md the payments list is a card list (payment number, customer, method
 * and status, amount, with View invoice and Void on the card), the table is md and up only, the
 * three summary tiles are one sideways row, search stays outside the Filters panel and the sort
 * control sits beside the Filters button.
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
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ setTitle: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));

const mockUsePayments = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoicePayments: (...a: unknown[]) => mockUsePayments(...a),
  useInvoices: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Foods" }] } }),
}));

function makePayment(overrides: Record<string, unknown>) {
  return {
    method: "CASH",
    status: "PAID",
    createdAt: "2026-10-01T10:00:00.000Z",
    paidAt: "2026-10-01T10:00:00.000Z",
    settledAt: null,
    reference: null,
    invoice: {
      id: "inv-1",
      invoiceNumber: "INV-1",
      customerId: "cust-1",
      customer: { id: "cust-1", businessName: "Acme Foods" },
    },
    ...overrides,
  };
}

const PAYMENTS = [
  makePayment({ id: "pay-a", paymentNumber: "PAY-A", amount: 40 }),
  makePayment({
    id: "pay-b",
    paymentNumber: "PAY-B",
    amount: 75.5,
    method: "CHECK",
    status: "VOID",
    reference: "CHK-9",
    invoice: {
      id: "inv-2",
      invoiceNumber: "INV-2",
      customerId: "cust-2",
      customer: { id: "cust-2", businessName: "Acme Bakery" },
    },
  }),
];

const SUMMARY = { totalReceived: 115.5, count: 2, advanceBalance: 0 };

const cardList = (container: HTMLElement) =>
  within(container.querySelector("ul.md\\:hidden") as HTMLElement).getAllByRole("listitem");

describe("FinancePaymentsPage — phone cards", () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockUsePayments.mockReset();
    mockUsePayments.mockReturnValue({
      data: {
        data: PAYMENTS,
        meta: { total: 2, page: 1, limit: 25, totalPages: 1 },
        summary: SUMMARY,
      },
      isLoading: false,
    });
  });

  it("renders one card per payment with number, customer, method, status and amount", () => {
    const { container } = renderWithProviders(<FinancePaymentsPage />);
    const cards = cardList(container);
    expect(cards).toHaveLength(2);
    const link = within(cards[0]).getByRole("link", { name: "PAY-A" });
    expect(link).toHaveAttribute("href", "/finance/payments/pay-a");
    expect(within(cards[0]).getByText("Acme Foods")).toBeInTheDocument();
    expect(within(cards[0]).getByText("Cash")).toBeInTheDocument();
    expect(within(cards[0]).getByText("Paid")).toBeInTheDocument();
    expect(within(cards[0]).getByText("$40.00")).toBeInTheDocument();
    expect(within(cards[1]).getByText("Check")).toBeInTheDocument();
    expect(within(cards[1]).getByText("Void")).toBeInTheDocument();
    expect(within(cards[1]).getByText("$75.50")).toBeInTheDocument();
    expect(within(cards[1]).getByText("CHK-9")).toBeInTheDocument();
    // The table's amount is green, not danger, so the card's is not danger either.
    expect(within(cards[1]).getByText("$75.50").className).not.toContain("text-danger");
  });

  it("W-2591: a payment moved whole to credit says so on the card and in the table, once each", () => {
    mockUsePayments.mockReturnValue({
      data: {
        data: [makePayment({ id: "pay-m", paymentNumber: "PAY-M", amount: "0.00" }), PAYMENTS[0]],
        meta: { total: 2, page: 1, limit: 25, totalPages: 1 },
        summary: SUMMARY,
      },
      isLoading: false,
    });
    const { container } = renderWithProviders(<FinancePaymentsPage />);
    const cards = cardList(container);
    expect(within(cards[0]).getByText("Moved to credit")).toBeInTheDocument();
    expect(within(cards[1]).queryByText("Moved to credit")).toBeNull();
    expect(within(screen.getByRole("table")).getAllByText("Moved to credit")).toHaveLength(1);
  });

  it("W-2591: Bank date and Reference leave the table below lg, so Amount fits a tablet", () => {
    renderWithProviders(<FinancePaymentsPage />);
    const [head, ...rows] = within(screen.getByRole("table")).getAllByRole("row");
    const below = (row: HTMLElement) =>
      [...row.children].flatMap((c, i) =>
        /\bhidden\b.*\blg:table-cell\b/.test(c.className) ? [i] : [],
      );
    const named = (text: RegExp) => [...head.children].findIndex((c) => text.test(c.textContent!));
    const hidden = [named(/^Bank date/), named(/^Reference$/)];
    expect(hidden).not.toContain(-1);
    for (const row of [head, ...rows]) expect(below(row)).toEqual(hidden);
  });

  it("puts View invoice and Void on the card, Void last and 16px from its neighbour, no View receipt", async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<FinancePaymentsPage />);
    const cards = cardList(container);
    // The card is the link to the receipt, so there is no View receipt action.
    expect(within(cards[0]).queryByText("View receipt")).toBeNull();
    const view = within(cards[0]).getByRole("link", { name: "View invoice INV-1" });
    expect(view).toHaveAttribute("href", "/invoices/inv-1");
    expect(view.className).toContain("min-h-[44px]");
    const voidBtn = within(cards[0]).getByRole("button", { name: "Void payment PAY-A" });
    expect(voidBtn.className).toContain("min-h-[44px]");
    expect(voidBtn.className).toContain("min-w-[44px]");
    expect(voidBtn.className).toContain("ml-2");
    expect(voidBtn.previousElementSibling).toBe(view);
    expect(voidBtn.nextElementSibling).toBeNull();
    // A void payment has no Void action.
    expect(within(cards[1]).queryByRole("button", { name: /^Void payment/ })).toBeNull();
    expect(within(cards[1]).getByRole("link", { name: "View invoice INV-2" })).toBeInTheDocument();
    // The confirm step is the page's own.
    await user.click(voidBtn);
    expect(screen.getByRole("heading", { name: "Void payment?" })).toBeInTheDocument();
  });

  it("shows the table only from md up", () => {
    renderWithProviders(<FinancePaymentsPage />);
    const wrapper = screen.getByRole("table").closest("div.hidden") as HTMLElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper.className).toContain("md:block");
  });

  it("scrolls the three summary tiles sideways in one row below md, a three-column grid from md up", () => {
    renderWithProviders(<FinancePaymentsPage />);
    const row = screen.getByText("Total received").closest("[data-kpi-row]") as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.className).toContain("overflow-x-auto");
    expect(row.className).toContain("snap-x");
    expect(row.className).toContain("md:grid");
    expect(row.className).toContain("md:grid-cols-3");
    const cells = row.querySelectorAll("[data-kpi-cell]");
    expect(cells).toHaveLength(3);
    expect((cells[0] as HTMLElement).className).toContain("w-[46%]");
    expect((cells[0] as HTMLElement).className).toContain("shrink-0");
  });

  it("keeps search outside the Filters panel and counts only the other filters", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FinancePaymentsPage />);
    const search = screen.getByPlaceholderText(/Search payment #/) as HTMLElement;
    const button = screen.getByRole("button", { name: "Filters" });
    const panel = document.getElementById(button.getAttribute("aria-controls")!) as HTMLElement;
    expect(panel).not.toContainElement(search);
    expect(search.className).toContain("w-full");
    expect(panel).toContainElement(screen.getByLabelText("From"));
    expect(panel).toContainElement(screen.getByLabelText("To"));
    expect(panel).toContainElement(screen.getByLabelText("Method"));
    expect(panel).toContainElement(screen.getByLabelText("Status"));
    expect(panel).toContainElement(screen.getByLabelText("Customer"));
    expect(panel).toContainElement(screen.getByRole("button", { name: "Export CSV" }));
    await user.type(search, "acme");
    expect(screen.getByRole("button", { name: "Filters" })).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Method"), "CASH");
    expect(screen.getByRole("button", { name: "Filters (1)" })).toBeInTheDocument();
  });

  it("keeps the desktop filter bar: search and every control are direct items of one flex-wrap bar, no flex-1 column", () => {
    renderWithProviders(<FinancePaymentsPage />);
    const search = screen.getByPlaceholderText(/Search payment #/) as HTMLElement;
    const bar = search.parentElement as HTMLElement;
    expect(bar.className).toContain("md:flex-wrap");
    expect(bar.className).toContain("md:items-center");
    expect(bar.className).not.toContain("md:items-start");
    expect(bar.className).not.toContain("flex-1");
    // Every wrapper between the bar and a control takes no box from md up.
    const controls = [
      screen.getByLabelText("From"),
      screen.getByLabelText("To"),
      screen.getByLabelText("Method"),
      screen.getByLabelText("Status"),
      screen.getByLabelText("Customer"),
      screen.getByRole("button", { name: "Clear" }),
      screen.getByRole("button", { name: "Export CSV" }),
    ];
    for (const control of controls) {
      let node = control.parentElement as HTMLElement;
      while (node !== bar) {
        expect(node.className).toContain("md:contents");
        node = node.parentElement as HTMLElement;
      }
    }
  });

  it("does not repeat the reference in the meta line when the reference is the card title", () => {
    mockUsePayments.mockReturnValue({
      data: {
        data: [makePayment({ id: "pay-c", paymentNumber: null, reference: "CHK-77", amount: 10 })],
        meta: { total: 1, page: 1, limit: 25, totalPages: 1 },
        summary: SUMMARY,
      },
      isLoading: false,
    });
    const { container } = renderWithProviders(<FinancePaymentsPage />);
    const card = cardList(container)[0];
    expect(within(card).getAllByText("CHK-77")).toHaveLength(1);
  });

  it("still shows the reference in the meta line when the card is titled by the payment number", () => {
    const { container } = renderWithProviders(<FinancePaymentsPage />);
    const card = cardList(container)[1];
    expect(within(card).getByText("PAY-B")).toBeInTheDocument();
    expect(within(card).getByText("CHK-9")).toBeInTheDocument();
  });

  it("dims a void payment card like the table row, and no other card", () => {
    const { container } = renderWithProviders(<FinancePaymentsPage />);
    const cards = cardList(container).map((li) => li.querySelector("[data-record-card]")!);
    expect(cards[0].className).not.toContain("opacity-50");
    expect(cards[1].className).toContain("opacity-50");
  });

  it("clears every filter with a text Clear button", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FinancePaymentsPage />);
    await user.selectOptions(screen.getByLabelText("Status"), "VOID");
    expect(screen.getByRole("button", { name: "Filters (1)" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByRole("button", { name: "Filters" })).toBeInTheDocument();
  });

  it("has a phone sort control beside the Filters button; the direction button says what a tap does", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FinancePaymentsPage />);
    const select = screen.getByLabelText("Sort payments by") as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
      ["paidAt", "Date"],
      ["settledAt", "Bank date"],
      ["paymentNumber", "Payment #"],
      ["amount", "Amount"],
    ]);
    const filters = screen.getByRole("button", { name: "Filters" });
    const control = select.closest("div.md\\:hidden") as HTMLElement;
    expect(control.parentElement).toBe(filters.parentElement);
    const last = () => mockUsePayments.mock.calls.at(-1)![0];
    expect(last()).toMatchObject({ sortBy: "paidAt", sortDir: "desc" });
    const dir = screen.getByRole("button", { name: "Sort ascending" });
    expect(dir.className).toContain("h-11");
    expect(dir.className).toContain("w-11");
    await user.click(dir);
    expect(last()).toMatchObject({ sortBy: "paidAt", sortDir: "asc" });
    expect(screen.getByRole("button", { name: "Sort descending" })).toBeInTheDocument();
    await user.selectOptions(select, "amount");
    expect(last()).toMatchObject({ sortBy: "amount", sortDir: "desc" });
  });

  it("is one header row below md with the description hidden", () => {
    renderWithProviders(<FinancePaymentsPage />);
    const desc = screen.getByText("All payments recorded against invoices");
    expect(desc.className).toContain("hidden");
    expect(desc.className).toContain("md:block");
    expect(screen.getByRole("button", { name: "Record payment" }).className).toContain(
      "min-h-[44px]",
    );
  });

  it.each([
    ["loading", { data: undefined, isLoading: true }],
    [
      "empty",
      {
        data: { data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 1 } },
        isLoading: false,
      },
    ],
  ])("while %s, no cards or sort render", (_n, state) => {
    mockUsePayments.mockReturnValue(state);
    const { container } = renderWithProviders(<FinancePaymentsPage />);
    expect(container.querySelector("ul.md\\:hidden")).toBeNull();
    expect(screen.queryByLabelText("Sort payments by")).toBeNull();
  });

  it("uses the contents filter panel layout (its controls stay direct items of the bar)", () => {
    renderWithProviders(<FinancePaymentsPage />);
    const button = screen.getByRole("button", { name: /^Filters/ });
    const root = button.parentElement!.parentElement as HTMLElement;
    const panel = document.getElementById(button.getAttribute("aria-controls")!) as HTMLElement;
    expect(panel.parentElement).toBe(root);
    expect(root.className.split(" ")).toContain("md:contents");
  });

  it("offers only sort values the payments list endpoint really sorts by (class pin against the query allowlist)", () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "../../../../../api/src/invoices/payment-list-query.ts"),
      "utf8",
    );
    const block = /const validSortFields[^=]*=\s*\{([\s\S]*?)\n  \};/.exec(source);
    expect(block).not.toBeNull();
    const allowed = Array.from(block![1].matchAll(/^\s*(\w+)\s*:/gm)).map((m) => m[1]);
    expect(allowed.length).toBeGreaterThan(3);
    renderWithProviders(<FinancePaymentsPage />);
    const select = screen.getByLabelText("Sort payments by") as HTMLSelectElement;
    for (const o of Array.from(select.options)) expect(allowed).toContain(o.value);
  });

  it("shows the receipt paperclip on a card whenever the payment has an image, with or without a reference", () => {
    mockUsePayments.mockReturnValue({
      data: {
        data: [
          makePayment({ id: "pay-d", paymentNumber: "PAY-D", amount: 5, imageKey: "k1" }),
          makePayment({ id: "pay-e", paymentNumber: "PAY-E", amount: 6 }),
        ],
        meta: { total: 2, page: 1, limit: 25, totalPages: 1 },
        summary: SUMMARY,
      },
      isLoading: false,
    });
    const { container } = renderWithProviders(<FinancePaymentsPage />);
    const list = cardList(container);
    expect(within(list[0]).getByTitle("Has receipt image")).toBeInTheDocument();
    expect(within(list[1]).queryByTitle("Has receipt image")).toBeNull();
  });
});
