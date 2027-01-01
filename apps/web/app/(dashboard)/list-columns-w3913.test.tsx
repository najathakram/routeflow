import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { isOpenPage } from "./_components/staff-access/StaffAccessPages";
import PaymentsPage from "./finance/payments/page";
import PurchaseOrdersPage from "./purchase-orders/page";
import ReturnsPage from "./returns/page";

/** W-3913: a TENANT_ADMIN chooses what three more lists show; everyone at the business sees the same. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/list",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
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
  },
}));
jest.mock("./purchase-orders/ScanPoButton", () => ({ ScanPoButton: () => null }));

let mockEmpty = false;
const mockList = (row: object) => ({
  data: {
    data: mockEmpty ? [] : [row],
    meta: { total: mockEmpty ? 0 : 1, page: 1, limit: 20, totalPages: 1 },
    summary: { totalReceived: 999, count: 1, advanceBalance: 0 },
  },
  isLoading: false,
  isError: false,
  refetch: jest.fn(),
});
const mockPo = {
  id: "po1",
  poNumber: "PO-1",
  status: "SENT",
  supplier: { id: "s1", name: "Acme Supply" },
  items: [{}, {}, {}],
  totalAmount: "41.50",
  expectedDate: "2026-10-09T00:00:00.000Z",
};
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  usePurchaseOrders: () => mockList(mockPo),
  usePurchaseOrder: () => ({ data: { ...mockPo, items: [], notes: "Dock 2" }, isLoading: false }),
  useSuppliers: () => ({ data: [] }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api/returns", () => ({
  ...jest.requireActual("@/lib/api/returns"),
  useReturns: () =>
    mockList({
      id: "r1",
      returnNumber: "RET-1",
      status: "RECEIVED",
      reason: "DAMAGED",
      createdAt: "2026-10-09T18:00:00.000Z",
      customer: { businessName: "Acme Deli" },
      order: { orderNumber: "ORD-7" },
      items: [{}, {}, {}],
      refundEstimate: 41.5,
    }),
}));
let mockPaymentNumber: string | null = "PAY-1";
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoicePayments: () =>
    mockList({
      id: "p1",
      paymentNumber: mockPaymentNumber,
      amount: 41.5,
      method: "CHECK",
      status: "PAID",
      createdAt: "2026-10-09T18:00:00.000Z",
      paidAt: "2026-10-09T18:00:00.000Z",
      settledAt: "2026-10-12T18:00:00.000Z",
      reference: "CHK-9",
      imageKey: "k",
      invoice: { id: "i1", invoiceNumber: "INV-1", customer: { businessName: "Acme Deli" } },
    }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [] } }),
}));

type Hide = [id: string, header: string, text: RegExp];
type Case = {
  list: string;
  path: string;
  Page: React.ComponentType;
  number: string;
  always: RegExp;
  hide: Hide[];
};
const PO: Case = {
  list: "purchaseOrders",
  path: "/purchase-orders",
  Page: PurchaseOrdersPage,
  number: "PO-1",
  always: /PO # and Status always show\./,
  hide: [
    ["supplier", "Supplier", /Acme Supply/],
    ["items", "Items", /(^|\D)3(\D|$)/],
    ["total", "Total", /41\.50/],
    ["expectedDate", "Expected Date", /Oct 9|10\/0?9/],
  ],
};
const RETURNS: Case = {
  list: "returns",
  path: "/returns",
  Page: ReturnsPage,
  number: "RET-1",
  always: /Return # and Status always show\./,
  hide: [
    ["customer", "Customer", /Acme Deli/],
    ["order", "Order", /ORD-7/],
    ["reason", "Reason", /Damaged/i],
    ["date", "Date", /Oct 9/],
    ["items", "Items", /(^|\D)3(\D|$)/],
    ["value", "Value", /41\.50/],
  ],
};
const PAYMENTS: Case = {
  list: "payments",
  path: "/finance/payments",
  Page: PaymentsPage,
  number: "PAY-1",
  always: /Payment # and Status always show\./,
  hide: [
    ["paidAt", "Date", /Oct 9|10\/0?9/],
    ["settledAt", "Bank date", /Oct 12|10\/12/],
    ["invoices", "Invoice(s)", /INV-1/],
    ["customer", "Customer", /Acme Deli/],
    ["method", "Method", /Check/],
    ["reference", "Reference", /CHK-9/],
    ["amount", "Amount", /41\.50/],
  ],
};
const CASES = [PO, RETURNS, PAYMENTS];
const each = describe.each(CASES.map((c) => [c.list, c] as const));

let stored: string[] = [];
beforeEach(() => {
  mockRole = "TENANT_ADMIN";
  mockEmpty = false;
  mockPaymentNumber = "PAY-1";
  stored = [];
  window.localStorage.clear();
});
const settings = (c: Case) => {
  mockGet
    .mockReset()
    .mockImplementation((url: string) =>
      Promise.resolve({ data: url === "/settings" ? { listColumns: { [c.list]: stored } } : {} }),
    );
  mockPatch.mockReset().mockImplementation((_url: string, body: { hidden: string[] }) => {
    stored = body.hidden;
    return Promise.resolve({ data: body });
  });
};
const ready = async (c: Case) => {
  await waitFor(() => expect(screen.getAllByText(c.number).length).toBeGreaterThan(0));
};
const table = () => screen.getByRole("table");
const headers = () =>
  within(table())
    .getAllByRole("columnheader")
    .map((th) => (th.textContent ?? "").replace(/[⇅↑↓]/, "").trim())
    .filter((h) => h && h !== "Actions");
const row = (c: Case) => within(table()).getByText(c.number).closest("tr")!;
const all = (c: Case) => {
  const names: Record<string, string[]> = {
    purchaseOrders: ["PO #", "Supplier", "Status", "Items", "Total", "Expected Date"],
    returns: ["Return #", "Customer", "Order", "Reason", "Date", "Items", "Value", "Status"],
    payments: [
      "Date",
      "Bank date",
      "Payment #",
      "Invoice(s)",
      "Customer",
      "Method",
      "Reference",
      "Status",
      "Amount",
    ],
  };
  return names[c.list];
};

each("%s: the business's columns", (_name, c) => {
  beforeEach(() => settings(c));

  it("nothing hidden: every column, in today's order", async () => {
    renderWithProviders(<c.Page />);
    await ready(c);
    expect(headers()).toEqual(all(c));
  });

  it.each(c.hide)("hiding %s takes it away and nothing else", async (id, header, text) => {
    const cells = () => within(row(c)).getAllByRole("cell");
    const { unmount } = renderWithProviders(<c.Page />);
    await ready(c);
    expect(cells().some((td) => text.test(td.textContent ?? ""))).toBe(true);
    const before = cells().length;
    unmount();
    stored = [id];
    renderWithProviders(<c.Page />);
    await ready(c);
    expect(headers()).toEqual(all(c).filter((h) => h !== header));
    expect(cells()).toHaveLength(before - 1);
    expect(cells().some((td) => text.test(td.textContent ?? ""))).toBe(false);
  });

  it("all hidden, and names it can't hide: the number, the status and the actions stay", async () => {
    stored = [...c.hide.map(([id]) => id), "number", "paymentNumber", "status", "nope"];
    renderWithProviders(<c.Page />);
    await ready(c);
    const kept = all(c).filter((h) => !c.hide.some(([, header]) => header === h));
    expect(headers()).toEqual(kept);
    expect(kept).toHaveLength(2);
    expect(within(row(c)).getAllByRole("button").length).toBeGreaterThan(0);
  });

  it("nothing about the choice shows before it has arrived", async () => {
    mockGet.mockImplementation((url: string) =>
      url === "/settings" ? new Promise(() => {}) : Promise.resolve({ data: {} }),
    );
    renderWithProviders(<c.Page />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/settings"));
    expect(screen.queryByText(c.number)).toBeNull();
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });

  it("a failed settings read shows everything and offers no button", async () => {
    mockGet.mockImplementation((url: string) =>
      url === "/settings" ? Promise.reject(new Error("x")) : Promise.resolve({ data: {} }),
    );
    renderWithProviders(<c.Page />);
    await ready(c);
    expect(headers()).toEqual(all(c));
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });

  it("an admin's tick is saved for the business, staff follow it, Reset brings it back", async () => {
    const user = userEvent.setup();
    const [id, header] = c.hide[0];
    const first = renderWithProviders(<c.Page />);
    await ready(c);
    await user.click(screen.getByRole("button", { name: "Columns" }));
    expect(screen.getAllByText(c.always).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("checkbox", { name: header }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/settings/list-columns", {
        list: c.list,
        hidden: [id],
      }),
    );
    first.unmount();

    mockRole = "OPERATOR";
    const second = renderWithProviders(<c.Page />);
    await ready(c);
    expect(headers()).not.toContain(header);
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
    second.unmount();

    mockRole = "TENANT_ADMIN";
    renderWithProviders(<c.Page />);
    await ready(c);
    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(headers()).toEqual(all(c)));
    expect(stored).toEqual([]);
  });

  it("a ready-made limited access doesn't open this page", () => {
    expect(isOpenPage(c.path)).toBe(false);
  });
});

it("an opened purchase order spans the columns that show", async () => {
  stored = ["supplier", "total"];
  settings(PO);
  renderWithProviders(<PurchaseOrdersPage />);
  await ready(PO);
  const cells = within(row(PO)).getAllByRole("cell").length;
  fireEvent.click(screen.getByRole("button", { name: "View details for PO-1" }));
  const detail = (await screen.findByText("Dock 2")).closest("td")!;
  expect(detail.colSpan).toBe(cells);
});

it.each([RETURNS, PO])("an empty $list row spans the columns that show", async (c) => {
  mockEmpty = true;
  stored = [c.hide[0][0]];
  settings(c);
  renderWithProviders(<c.Page />);
  await screen.findByRole("button", { name: "Columns" });
  // without a filter an empty purchase order list has no table
  if (c === PO)
    fireEvent.change(screen.getByRole("combobox", { name: "Status" }), {
      target: { value: "SENT" },
    });
  const cell = table().querySelector("td[colspan]") as HTMLTableCellElement;
  expect(cell.colSpan).toBe(table().querySelectorAll("th").length);
  expect(cell.colSpan).toBe(all(c).length - 1 + (c === PO ? 2 : 1));
});

it("a customer's sign-in on Returns is not asked and sees every column", async () => {
  mockRole = "CUSTOMER";
  stored = ["value"];
  settings(RETURNS);
  renderWithProviders(<ReturnsPage />);
  await ready(RETURNS);
  expect(headers()).toEqual(all(RETURNS));
  expect(mockGet).not.toHaveBeenCalledWith("/settings");
});

describe("payments on a phone: the card follows the choice", () => {
  const card = () => document.querySelector("[data-record-card]") as HTMLElement;
  beforeEach(() => settings(PAYMENTS));

  it.each(PAYMENTS.hide.filter(([id]) => id !== "settledAt"))(
    "hiding %s",
    async (id, _header, text) => {
      const { unmount } = renderWithProviders(<PaymentsPage />);
      await ready(PAYMENTS);
      expect(card()).toHaveTextContent(text);
      unmount();
      stored = [id];
      renderWithProviders(<PaymentsPage />);
      await ready(PAYMENTS);
      expect(card()).not.toHaveTextContent(text);
      expect(card()).toHaveTextContent("Paid");
    },
  );

  it("all hidden: the number, View invoice and Void stay", async () => {
    stored = PAYMENTS.hide.map(([id]) => id);
    renderWithProviders(<PaymentsPage />);
    await ready(PAYMENTS);
    expect(card()).toHaveTextContent(/^PAY-1PaidView invoiceVoid$/);
    expect(within(card()).getByRole("link", { name: "View invoice" })).toHaveAttribute(
      "href",
      "/invoices/i1",
    );
  });

  it("a payment without a number doesn't show a hidden reference as its name", async () => {
    mockPaymentNumber = null;
    stored = ["reference"];
    renderWithProviders(<PaymentsPage />);
    await waitFor(() => expect(card()).not.toBeNull());
    expect(document.body).not.toHaveTextContent("CHK-9");
  });
});
