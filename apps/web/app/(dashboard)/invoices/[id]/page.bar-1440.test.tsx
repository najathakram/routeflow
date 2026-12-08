import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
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

  it("a late invoice keeps Send reminder on the bar", () => {
    mockStatus = "OVERDUE";
    mockExtra = { dueDate: "2026-01-01T00:00:00.000Z", isOverdue: true };
    renderWithProviders(<InvoiceDetailPage />);
    expect(onBar("Send reminder")).toBe(true);
  });
});
