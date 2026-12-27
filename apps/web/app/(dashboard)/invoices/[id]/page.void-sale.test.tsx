import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * IF-1S.5 PR 5b: "Void sale" in the invoice More menu shows only where the server offered it (`voidSaleOffered`), and is
 * disabled while the workspace is read-only. Clicking it opens the dialog.
 */
let mockStatus = "SENT";
let mockOffered: boolean | undefined = true;
let mockDenied: string[] = [];
let mockInvoiceFirst = false;
let mockOrderStatus = "CONFIRMED";
let mockPaid = "0.00";
let mockCounterSale = false;
let mockGoods: unknown = null;
const mockVoid = jest.fn();
jest.mock("@/lib/invoice-first-business", () => ({
  useInvoiceFirstBusiness: () => mockInvoiceFirst,
  useInvoiceLedSwitch: () => mockInvoiceFirst,
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
let mockReadOnly = false;
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: mockReadOnly, line: null, hintId: "ro-line" }),
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: false,
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  });
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) {
    if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  }
  return {
    ...actual,
    ...hooks,
    useVoidInvoice: () => ({ mutate: mockVoid, isPending: false }),
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockStatus,
        total: "107.00",
        paidAmount: mockPaid,
        balanceDue: mockStatus === "PAID" ? "0.00" : "107.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [],
        orderId: "o1",
        order: { status: mockOrderStatus, counterSale: mockCounterSale },
        voidSaleOffered: mockOffered,
        goodsStillOut: mockGoods,
      },
      isLoading: false,
      isError: false,
    }),
  };
});
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const openMenu = () =>
  userEvent
    .setup({ pointerEventsCheck: 0 })
    .click(screen.getByRole("button", { name: "More actions" }));

describe("invoices/[id]: Void sale (IF-1S.5 PR 5b)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStatus = "SENT";
    mockReadOnly = false;
    mockOffered = true;
    mockDenied = [];
    mockInvoiceFirst = false;
    mockOrderStatus = "CONFIRMED";
    mockPaid = "0.00";
    mockCounterSale = false;
    mockGoods = null;
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("shows Void sale in the More menu when the server offered it, and opens the dialog", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await openMenu();
    fireEvent.click(await screen.findByText("Void sale"));
    expect(await screen.findByRole("dialog", { name: /void sale inv-0014/i })).toBeInTheDocument();
  });

  it.each([[false], [undefined]])(
    "is not in the menu when voidSaleOffered is %s",
    async (offered) => {
      mockOffered = offered;
      renderWithProviders(<InvoiceDetailPage />);
      await openMenu();
      expect(await screen.findByText("Void invoice")).toBeInTheDocument();
      expect(screen.queryByText("Void sale")).not.toBeInTheDocument();
    },
  );

  it("is not in the menu for an operator whose FINANCE group is off (the route's own gate)", async () => {
    mockDenied = ["FINANCE"];
    renderWithProviders(<InvoiceDetailPage />);
    await openMenu();
    await screen.findByText("Void invoice");
    expect(screen.queryByText("Void sale")).not.toBeInTheDocument();
  });

  it.each([
    [true, "DELIVERED", false],
    [true, "CONFIRMED", true],
    [false, "DELIVERED", false],
  ])(
    "W-2588: invoice-first %s, order %s: plain Void invoice offered %s",
    async (first, status, offered) => {
      mockInvoiceFirst = first;
      mockOrderStatus = status;
      renderWithProviders(<InvoiceDetailPage />);
      await openMenu();
      await screen.findByText("Void sale");
      expect(screen.queryByText("Void invoice") !== null).toBe(offered);
    },
  );

  it.each([
    ["a draft", "DRAFT", "DELIVERED", true],
    ["a refused delivery", "SENT", "REFUSED", false],
    ["a sale billed on two invoices", "SENT", "DELIVERED", false],
  ])("W-2588: invoice-first, %s keeps plain Void invoice", async (_n, status, order, offered) => {
    mockInvoiceFirst = true;
    mockStatus = status;
    mockOrderStatus = order;
    mockOffered = offered;
    renderWithProviders(<InvoiceDetailPage />);
    await openMenu();
    expect(await screen.findByText("Void invoice")).toBeInTheDocument();
  });

  // The server takes the plain Void wherever it doesn't take Void sale (invoice-sale-void-guard.db.spec.ts), so it stays.
  it.each([
    ["the setting off, or two live invoices", "SENT", false],
    ["part paid, not offered", "PARTIAL", false],
    ["the offer not read yet", "SENT", undefined],
  ])(
    "W-2857: a delivered sale keeps Void invoice, and it works: %s",
    async (_n, status, offered) => {
      mockStatus = status;
      mockOrderStatus = "DELIVERED";
      mockOffered = offered;
      renderWithProviders(<InvoiceDetailPage />);
      await openMenu();
      expect(screen.queryByText("Void sale")).not.toBeInTheDocument();
      fireEvent.click(await screen.findByText("Void invoice"));
      const box = await screen.findByRole("dialog", { name: "Void invoice?" });
      fireEvent.change(within(box).getByRole("textbox"), { target: { value: "Wrong customer" } });
      fireEvent.click(within(box).getByRole("button", { name: "Void invoice" }));
      expect(mockVoid.mock.calls[0][0]).toEqual({ id: "inv-1", reason: "Wrong customer" });
    },
  );

  it.each([
    ["Finance", ["FINANCE"], false],
    ["voiding a till sale", ["COUNTER"], true],
  ])(
    "W-2857: a person without the right for %s sees no Void sale, so Void invoice stays",
    async (_n, denied, till) => {
      mockOrderStatus = "DELIVERED";
      mockDenied = denied;
      mockCounterSale = till;
      renderWithProviders(<InvoiceDetailPage />);
      await openMenu();
      expect(await screen.findByText("Void invoice")).toBeInTheDocument();
      expect(screen.queryByText("Void sale")).not.toBeInTheDocument();
    },
  );

  it("a business that starts with invoices: a person without the right for Void sale sees neither, both are refused", async () => {
    mockInvoiceFirst = true;
    mockOrderStatus = "DELIVERED";
    mockDenied = ["FINANCE"];
    renderWithProviders(<InvoiceDetailPage />);
    await openMenu();
    expect(screen.queryByText("Void invoice")).not.toBeInTheDocument();
    expect(screen.queryByText("Void sale")).not.toBeInTheDocument();
  });

  it("W-2588: a paid sale the server offers has Void sale, what the Change customer notice points at", async () => {
    mockStatus = "PAID";
    mockPaid = "107.00";
    mockInvoiceFirst = true;
    mockOrderStatus = "DELIVERED";
    renderWithProviders(<InvoiceDetailPage />);
    await openMenu();
    expect(await screen.findByText("Void sale")).toBeInTheDocument();
    expect(screen.queryByText("Reopen invoice")).not.toBeInTheDocument();
    expect(screen.queryByText("Void invoice")).not.toBeInTheDocument();
  });

  it("is disabled while the workspace is read-only", async () => {
    mockReadOnly = true;
    renderWithProviders(<InvoiceDetailPage />);
    await openMenu();
    expect((await screen.findByText("Void sale")).closest("[role=menuitem]")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it.each([
    ["with the finance right", [], 1],
    ["without it", ["FINANCE"], 0],
  ])("W-3319 a void invoice's sign for goods still out, %s", (_name, denied, buttons) => {
    mockStatus = "VOID";
    mockOffered = false;
    mockOrderStatus = "DELIVERED";
    mockDenied = denied;
    mockGoods = {
      orderId: "o1",
      orderNumber: "ORD-00001",
      driver: false,
      added: [],
      stock: [{ name: "Acme Widget", from: 90, to: 100 }],
      lines: [{ orderItemId: "oi-1", name: "Acme Widget", qty: 10, unitLabel: null }],
    };
    renderWithProviders(<InvoiceDetailPage />);
    expect(
      screen.getByText(
        "Voiding this invoice didn't put these goods back in stock: 10 Acme Widget.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: "Put goods back in stock" })).toHaveLength(
      buttons,
    );
  });
});
