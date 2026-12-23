import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, within, waitFor, renderWithProviders } from "@/test-utils/render";
import InvoicesPage from "./page";

/**
 * W-1949: a moved-in invoice shows "Moved from {A name}" in the table row AND on the phone card.
 */

let mockSearchString = "";
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockApiGet = jest.fn();
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => mockApiGet(...a) },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  usePathname: () => "/invoices",
  useSearchParams: () => new URLSearchParams(mockSearchString),
}));

jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ setTitle: jest.fn() }),
}));

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "ADMIN" } }),
}));

function makeInvoice(overrides: Record<string, unknown>) {
  return {
    customerId: "cust-1",
    status: "SENT",
    subtotal: 100,
    total: 100,
    balanceDue: 40,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    issueDate: "2026-01-05T00:00:00.000Z",
    dueDate: "2099-02-05T00:00:00.000Z",
    customer: { businessName: "Acme Foods" },
    ...overrides,
  };
}

const mockUseInvoices = jest.fn();
const INVOICES = [
  makeInvoice({
    id: "inv-a",
    invoiceNumber: "INV-A",
    movedFrom: { customerId: "c0", businessName: "Acme Old" },
  }),
  makeInvoice({ id: "inv-b", invoiceNumber: "INV-B", customer: { businessName: "Acme Bakery" } }),
];

jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: (...args: unknown[]) => mockUseInvoices(...args),
  useInvoiceKpiSummary: () => ({ data: undefined }),
  useDeleteInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

jest.mock("@/lib/api/bookkeeping", () => ({
  ...jest.requireActual("@/lib/api/bookkeeping"),
  useBookkeepingSummary: () => ({ data: undefined }),
}));

describe("InvoicesPage: moved-from label", () => {
  it("shows the label in the table row and on the phone card of the moved invoice only", () => {
    mockUseInvoices.mockReturnValue({
      data: { data: INVOICES, meta: { total: 2, page: 1, limit: 20, totalPages: 1 } },
      isLoading: false,
      isError: false,
    });
    renderWithProviders(<InvoicesPage />);
    expect(screen.getAllByText("Moved from Acme Old")).toHaveLength(2); // table + card
    expect(screen.getAllByText(/Moved from/)).toHaveLength(2);
  });

  it("V9 phone width: the card's label is plain words with a tooltip, readable (not clipped without one), no raw ids", () => {
    mockUseInvoices.mockReturnValue({
      data: {
        data: [
          makeInvoice({
            id: "inv-long",
            invoiceNumber: "INV-L",
            movedFrom: {
              customerId: "0b6f2c1e-8d4a-4f3b-9a51-6c2d7e8f9a10",
              businessName: "Acme Wholesale Foods and Beverage Distribution Group",
            },
          }),
        ],
        meta: { total: 1, page: 1, limit: 20, totalPages: 1 },
      },
      isLoading: false,
      isError: false,
    });
    const { container } = renderWithProviders(<InvoicesPage />);
    const card = container.querySelector("ul.md\\:hidden") as HTMLElement;
    expect(card).not.toBeNull();
    const label = within(card).getByTestId("moved-from");
    const words = "Moved from Acme Wholesale Foods and Beverage Distribution Group";
    expect(label).toHaveTextContent(words);
    // The card clips a long line with an ellipsis, so the full words ride along as the tooltip.
    expect(label).toHaveAttribute("title", words);
    expect(label.className).toMatch(/\btruncate\b/);
    // The customer name beside it keeps its own tooltip too, and no id reaches the screen or a tooltip.
    expect(card.textContent).not.toMatch(/0b6f2c1e|[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(card.innerHTML).not.toMatch(/0b6f2c1e/);
    expect(within(card).getByTitle("Acme Foods")).toBeInTheDocument();
  });
});
