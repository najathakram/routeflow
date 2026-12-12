import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

let mockInvoice: Record<string, unknown>;
let mockTracked: Array<Record<string, unknown>> = [];
let mockGroupingOn = true;

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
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
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  };
});
jest.mock("@/lib/api-client", () => {
  const actual = jest.requireActual("@/lib/api-client");
  return {
    ...actual,
    apiClient: {
      ...actual.apiClient,
      get: (url: string) =>
        Promise.resolve({
          data: url === "/settings/invoice" ? { showCategorySections: mockGroupingOn } : {},
        }),
    },
  };
});
jest.mock("@/lib/api/counter-sale", () => ({
  ...jest.requireActual("@/lib/api/counter-sale"),
  useCounterSaleGate: () => ({ capability: undefined, loading: false }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: mockTracked }),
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

const invoice = (lineGrouping: string | null) => ({
  id: "inv-1",
  invoiceNumber: "INV-0015",
  status: "SENT",
  subtotal: "10.00",
  total: "10.00",
  paidAmount: "0.00",
  balanceDue: "10.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods" },
  items: [
    {
      id: "a",
      description: "Acme Cola",
      qty: 1,
      unitPrice: 10,
      discount: 0,
      subtotal: 10,
      total: 10,
    },
  ],
  payments: [],
  lineGrouping,
});
const NOTE =
  "The lines on this invoice aren't grouped by category. The grouping setting applies only to new invoices, not to earlier or imported ones.";

beforeEach(() => {
  mockTracked = [];
  mockGroupingOn = true;
});
afterEach(() => seedSession(null));

// W-1485 PR-4 (R10): staff only, only on an ungrouped invoice, only while the setting is on. Web only (mobile is scrapped).
describe("invoice page: staff note on an ungrouped invoice (W-1485 PR-4)", () => {
  it("staff, setting on, ungrouped invoice: the note shows", async () => {
    seedSession("OPERATOR");
    mockInvoice = invoice(null);
    renderWithProviders(<InvoiceDetailPage />);
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
  });

  it("a grouped invoice shows nothing", async () => {
    seedSession("OPERATOR");
    mockInvoice = invoice("category");
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("Acme Cola");
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("the setting off shows nothing", async () => {
    seedSession("OPERATOR");
    mockGroupingOn = false;
    mockInvoice = invoice(null);
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("Acme Cola");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("a buyer (customer role) never sees it", async () => {
    seedSession("CUSTOMER");
    mockInvoice = invoice(null);
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("Acme Cola");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});
