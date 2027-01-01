import * as React from "react";
import { render, screen } from "@testing-library/react";
import { CustomerInvoiceHistory } from "./CustomerInvoiceHistory";

/** W-1949: B's invoice list (the customer page's Invoices tab) labels an invoice that was moved in. */
const useInvoices = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  useInvoices: (...a: unknown[]) => useInvoices(...a),
  useDownloadInvoicePdf: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => false, loading: false, picker: null }),
}));
jest.mock("@/lib/api/invoices-sold", () => ({ useInvoicesSold: () => () => undefined }));
jest.mock("@/lib/api/users", () => ({
  usePreferences: () => ({ data: {} }),
  useSavePreferences: () => ({ mutate: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn() } }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/use-print-invoice", () => ({
  usePrintInvoice: () => ({ print: jest.fn(), printing: false }),
}));
jest.mock("@/components/account-statement/OpenBalanceButton", () => ({
  OpenBalanceButton: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("@/components/list-kit/useListPageSize", () => ({
  useListPageSize: () => ({ limit: 20, setLimit: jest.fn(), limits: [20], ready: true }),
}));

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  invoiceNumber: `INV-${id}`,
  customerId: "c1",
  status: "SENT",
  issueDate: "2026-12-01",
  dueDate: "2026-12-20",
  total: 100,
  balanceDue: 100,
  payments: [],
  ...over,
});

it("shows 'Moved from {A name}' on a moved-in invoice and nothing on the others", () => {
  useInvoices.mockReturnValue({
    data: {
      data: [
        row("1", { movedFrom: { customerId: "c0", businessName: "Acme Foods" } }),
        row("2", { movedFrom: null }),
        row("3"),
      ],
      meta: { total: 3, page: 1, limit: 20, totalPages: 1 },
    },
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  });
  render(
    <CustomerInvoiceHistory
      customerId="c1"
      statement={undefined}
      statementFailed={false}
      tenantDay="2026-12-10"
    />,
  );
  expect(screen.getAllByText(/Moved from/)).toHaveLength(1);
  expect(screen.getByText("Moved from Acme Foods")).toBeInTheDocument();
});
