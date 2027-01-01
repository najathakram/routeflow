import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { apiClient } from "@/lib/api-client";
import InvoiceDetailPage from "./page";

let mockStatus = "SENT";
let mockEmail: string | null = "buyer@acme.test";
let mockBalance = "107.00";
let mockExtra: Record<string, unknown> = {};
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
  useReadOnlyGate: () => ({ readOnly: false, line: null, hintId: "ro-line" }),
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
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockStatus,
        total: "107.00",
        paidAmount: "0.00",
        balanceDue: mockBalance,
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods", email: mockEmail },
        items: [],
        payments: [],
        orderId: "o1",
        order: { orderNumber: "SO-100", status: "DELIVERED" },
        sendState: { state: "markedSentNotEmailed", lastSentAt: null },
        ...mockExtra,
      },
      isLoading: false,
      isError: false,
    }),
  };
});
// The permissions read settles after the first paint; a fixed answer keeps the inventory steady.
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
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

/** The viewport: every `(max-width: Npx)` query answers from this width. */
function setWidth(width: number) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (q: string) => {
      const max = /max-width:\s*(\d+)px/.exec(q);
      return {
        matches: max ? width <= Number(max[1]) : false,
        media: q,
        onchange: null,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        addListener: jest.fn(),
        removeListener: jest.fn(),
        dispatchEvent: () => false,
      };
    },
  });
}
const user = () => userEvent.setup({ pointerEventsCheck: 0 });

beforeEach(() => {
  jest.clearAllMocks();
  mockStatus = "SENT";
  mockEmail = "buyer@acme.test";
  mockBalance = "107.00";
  mockExtra = {};
  setWidth(1440);
  seedSession("OPERATOR");
});
afterEach(() => seedSession(null));

/** W-1870 r2 P-SAVED-toolbar: at 1440 the second-tier actions sit behind More options; the bar is one row. */
const SECOND_TIER = ["Send reminder", "Revert to draft", "Give credit"];
const names = () =>
  within(screen.getByTestId("invoice-action-bar"))
    .queryAllByRole("button")
    .map((b) => b.getAttribute("aria-label") ?? (b.textContent ?? "").trim());
const onBar = (n: string) => names().some((t) => t.startsWith(n));

describe("the bar at 1440", () => {
  beforeEach(() => {
    mockExtra = { dueDate: "2999-01-01T00:00:00.000Z", isOverdue: false };
  });

  it("second-tier actions are behind More options, then all appear; the first tier stays", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    for (const n of SECOND_TIER) expect(onBar(n)).toBe(false);
    expect(onBar("Final")).toBe(false);
    for (const n of ["Print", "PDF", "Adjust prices", "More actions", "Record payment"])
      expect(onBar(n)).toBe(true);
    expect(onBar("Email invoice")).toBe(true);
    const u = user();
    await u.click(screen.getByRole("button", { name: "More actions" }));
    await u.click(await screen.findByRole("menuitem", { name: "More options" }));
    for (const n of SECOND_TIER) expect(onBar(n)).toBe(true);
    expect(onBar("Final")).toBe(true); // the Draft / Final preview switch
  });

  it.each([
    [10, true],
    [0, false],
  ])(
    "190.00 paid on 185.00 with %s off its line: Adjust prices is there: %s (W-3647)",
    (discount, there) => {
      mockStatus = "PAID";
      mockBalance = "0.00";
      const item = {
        id: "l1",
        description: "Cola",
        qty: 10,
        unitPrice: 19.5,
        subtotal: 185,
        discount,
      };
      const payment = { id: "p1", amount: "190.00", status: "PAID", method: "ZELLE" };
      // the server's answer (W-3907)
      const pricesOpen = there;
      mockExtra = { ...mockExtra, total: "185.00", items: [item], payments: [payment], pricesOpen };
      renderWithProviders(<InvoiceDetailPage />);
      expect(onBar("Adjust prices")).toBe(there);
    },
  );

  it.each([true, false])(
    "paid with a credit memo, and the server says %s: Adjust prices is there just then (W-3907)",
    (pricesOpen) => {
      mockStatus = "PAID";
      mockBalance = "0.00";
      const payment = { id: "p1", amount: "450.00", status: "PAID", method: "CREDIT_NOTE" };
      mockExtra = { ...mockExtra, total: "450.00", payments: [payment], pricesOpen };
      renderWithProviders(<InvoiceDetailPage />);
      expect(onBar("Adjust prices")).toBe(pricesOpen);
    },
  );

  it("a late invoice keeps Send reminder on the bar", () => {
    mockStatus = "OVERDUE";
    mockExtra = { dueDate: "2026-01-01T00:00:00.000Z", isOverdue: true };
    renderWithProviders(<InvoiceDetailPage />);
    expect(onBar("Send reminder")).toBe(true);
  });

  it("Record payment is the first control on the bar", () => {
    renderWithProviders(<InvoiceDetailPage />);
    expect(names()[0]).toBe("Record payment");
    expect(names()[1]).toBe("Email invoice");
  });

  it("Packing slip (ORDERS permission) is behind More options, then on the bar", async () => {
    (apiClient.get as jest.Mock).mockResolvedValue({
      data: { role: "OPERATOR", groups: ["ORDERS"], isAccountAdmin: false },
    });
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByRole("button", { name: "Packing slip", hidden: true }); // mounted, folded
    expect(onBar("Packing slip")).toBe(false);
    const u = user();
    await u.click(screen.getByRole("button", { name: "More actions" }));
    await u.click(await screen.findByRole("menuitem", { name: "More options" }));
    expect(onBar("Packing slip")).toBe(true);
  });
});

describe("the bar at 768", () => {
  it("Record payment comes first, ahead of Email invoice", () => {
    setWidth(768);
    renderWithProviders(<InvoiceDetailPage />);
    expect(names()).toEqual(["Record payment", "Email invoice", "More actions"]);
  });
});

describe("the letterhead below sm", () => {
  const tokens = (el: Element | null) => (el?.className ?? "").split(" ");
  it("stacks, clears the ribbon, and only sm and up keep the row and the right padding", () => {
    renderWithProviders(<InvoiceDetailPage />);
    const left = screen.getByText(/^Invoice$/).parentElement as HTMLElement;
    const head = left.parentElement as HTMLElement;
    const right = head.lastElementChild as HTMLElement;
    expect(tokens(head)).toEqual(
      expect.arrayContaining(["flex-col", "sm:flex-row", "pt-8", "sm:pt-0"]),
    );
    expect(tokens(right)).toEqual(expect.arrayContaining(["sm:pr-14", "sm:shrink-0"]));
    expect(tokens(right)).not.toContain("pr-14");
    expect(tokens(right)).not.toContain("shrink-0");
  });
});
