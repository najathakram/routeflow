import * as React from "react";
import userEvent from "@testing-library/user-event";
import { PageTitleHeading, PageTitleProvider } from "@/lib/page-title-context";
import { screen, waitFor, renderWithProviders } from "@/test-utils/render";
import InvoiceDetailPage from "./page";

/**
 * W-1870 PR-8: the "No email on file" dialog is opened by a handler, not a Radix trigger, so on close (Escape,
 * Cancel, X) Radix had nothing to return focus to and it fell to <body>. Focus goes back to the button that opened it.
 */

let mockInvoice: Record<string, unknown> | undefined;
let mockLoading = false;
let mockError = false;

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    isAuthenticated: true,
    isLoading: false,
    user: { id: "u1", role: "OPERATOR", firstName: "Ada", lastName: "Op", email: "a@example.com" },
    logout: jest.fn(),
  }),
}));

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
    useInvoice: () => ({ data: mockInvoice, isLoading: mockLoading, isError: mockError }),
  };
});

jest.mock("@/lib/api/invoice-cc", () => ({
  ...jest.requireActual("@/lib/api/invoice-cc"),
  useInvoiceCc: () => ({
    data: { recipients: [], automaticSends: false },
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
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

const draft = {
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "DRAFT",
  total: "35.00",
  paidAmount: "0",
  balanceDue: "35.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email: "ap@acme.test" },
  items: [{ id: "l1", description: "Widget", qty: 1, unitPrice: 35, subtotal: 35 }],
  payments: [],
};

function renderPage() {
  return renderWithProviders(
    <PageTitleProvider>
      <PageTitleHeading />
      <InvoiceDetailPage />
    </PageTitleProvider>,
  );
}

describe("saved invoice page (W-1870 PR-8, R-2853)", () => {
  beforeEach(() => {
    mockInvoice = draft;
    mockLoading = false;
    mockError = false;
  });

  it("loaded: exactly one h1", () => {
    renderPage();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("loading: exactly one h1 (the top bar's)", () => {
    mockInvoice = undefined;
    mockLoading = true;
    renderPage();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("not found: exactly one h1 (the top bar's)", () => {
    mockInvoice = undefined;
    mockError = true;
    renderPage();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  describe("at 390, Adjust prices from the More actions menu", () => {
    const original = window.matchMedia;
    const scrollIntoView = jest.fn();
    beforeEach(() => {
      window.matchMedia = ((query: string) => ({
        matches:
          query === "(max-width: 1023px)" ||
          query === "(max-width: 767px)" ||
          query === "(max-width: 639px)",
        media: query,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        addListener: jest.fn(),
        removeListener: jest.fn(),
        onchange: null,
        dispatchEvent: jest.fn(),
      })) as unknown as typeof window.matchMedia;
      Element.prototype.scrollIntoView = scrollIntoView;
    });
    afterEach(() => {
      window.matchMedia = original;
    });

    it("choosing it while the panel is open closes it and returns focus to More actions", async () => {
      const user = userEvent.setup();
      renderPage();
      const more = screen.getByRole("button", { name: /more actions/i });
      await user.click(more);
      await user.click(await screen.findByRole("menuitem", { name: /adjust prices/i }));
      await screen.findByText("Override unit prices on this invoice.", { exact: false });
      await user.click(more);
      await user.click(await screen.findByRole("menuitem", { name: /adjust prices/i }));
      await waitFor(() =>
        expect(
          screen.queryByText("Override unit prices on this invoice.", { exact: false }),
        ).toBeNull(),
      );
      await waitFor(() => expect(more).toHaveFocus());
    });

    it("by keyboard (Enter on the item) also ends with focus on the first price field, in view", async () => {
      const user = userEvent.setup();
      renderPage();
      screen.getByRole("button", { name: /more actions/i }).focus();
      await user.keyboard("{Enter}");
      const item = await screen.findByRole("menuitem", { name: /adjust prices/i });
      item.focus();
      await user.keyboard("{Enter}");
      await screen.findByText("Override unit prices on this invoice.", { exact: false });
      await new Promise((r) => setTimeout(r, 50)); // the menu's own focus return runs after the close
      expect(screen.getAllByRole("spinbutton")[0]).toHaveFocus();
      expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));
    });

    it("opens the panel in view and focuses its first price field once the menu has closed", async () => {
      const user = userEvent.setup();
      renderPage();
      await user.click(screen.getByRole("button", { name: /more actions/i }));
      await user.click(await screen.findByRole("menuitem", { name: /adjust prices/i }));
      await screen.findByText("Override unit prices on this invoice.", { exact: false });
      await waitFor(() => expect(screen.getAllByRole("spinbutton")[0]).toHaveFocus());
      expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));
    });
  });
});
