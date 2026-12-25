import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-1474 R4w PR-1 (S3): the invoice Record payment form opens on the business's default method (else the first
 * enabled one, never a switched-off one), keeps a "Record again" row's own method, shows Check number and no
 * Reference for Check, and applies the default again on a second open.
 */
let mockMethods: { methods: string[]; defaultMethod: string | null; lastMethod?: string } = {
  methods: ["CHECK", "OTHER"],
  defaultMethod: null,
};
const mockToast = jest.fn();
let mockInvoiceOverride: Record<string, unknown> = {};
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (url: string) => ({
      data: url === "/invoices/payments/methods" ? mockMethods : {},
    })),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: () => ({ isPending: true, isError: false }),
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
        customerId: "c1",
        invoiceNumber: "INV-0031",
        status: "PARTIAL",
        total: "100.00",
        paidAmount: "40.00",
        balanceDue: "60.00",
        issueDate: "2026-11-01T00:00:00.000Z",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [
          {
            id: "pay-void",
            method: "ZELLE",
            amount: "25.00",
            status: "VOID",
            reference: "Z-9",
            paidAt: "2026-11-03T15:00:00.000Z",
            createdAt: "2026-11-03T15:00:00.000Z",
            voidedAt: "2026-11-20T15:00:00.000Z",
          },
        ],
        orderId: "o1",
        ...mockInvoiceOverride,
      },
      isLoading: false,
      isError: false,
    }),
  };
});
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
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

const openDialog = async () => {
  // W-1870 V6: ONE control is named "Record payment" (the toolbar's); it opens the form directly.
  fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
  await screen.findByRole("dialog");
};
const method = () =>
  within(screen.getByRole("dialog")).getByLabelText("Payment method *") as HTMLSelectElement;

describe("invoices/[id] Record payment: method picker (W-1474 R4w)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceOverride = {};
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("with no default it opens on the first enabled method, never Cash or ACH", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await openDialog();
    await waitFor(() => expect(method().value).toBe("CHECK"));
    expect(Array.from(method().options).map((o) => o.text)).toEqual(["Check", "Other"]);
  });

  it("with no default it keeps ACH when ACH is enabled", async () => {
    mockMethods = { methods: ["CASH", "ACH", "OTHER"], defaultMethod: null };
    renderWithProviders(<InvoiceDetailPage />);
    await openDialog();
    await waitFor(() => expect(method().options.length).toBe(3));
    expect(method().value).toBe("ACH");
  });

  it("opens on the business default", async () => {
    mockMethods = { methods: ["CASH", "CHECK", "OTHER"], defaultMethod: "CHECK" };
    renderWithProviders(<InvoiceDetailPage />);
    await openDialog();
    await waitFor(() => expect(method().value).toBe("CHECK"));
  });

  it("W-2957: opens on the customer's last method, before the business default, on every open", async () => {
    mockMethods = {
      methods: ["CASH", "CHECK", "ZELLE", "OTHER"],
      defaultMethod: "CHECK",
      lastMethod: "ZELLE",
    };
    renderWithProviders(<InvoiceDetailPage />);
    await openDialog();
    await waitFor(() => expect(method().value).toBe("ZELLE"));
    fireEvent.change(method(), { target: { value: "CASH" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openDialog();
    await waitFor(() => expect(method().value).toBe("ZELLE"));
  });

  it("shows Check number and no Reference for Check", async () => {
    mockMethods = { methods: ["CASH", "CHECK", "OTHER"], defaultMethod: "CHECK" };
    renderWithProviders(<InvoiceDetailPage />);
    await openDialog();
    await waitFor(() => expect(method().value).toBe("CHECK"));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByLabelText("Check number")).toBeInTheDocument();
    expect(within(dialog).queryByText(/Reference #/)).toBeNull();
  });

  it("a second open applies the default again", async () => {
    mockMethods = { methods: ["CASH", "CHECK", "OTHER"], defaultMethod: "CHECK" };
    renderWithProviders(<InvoiceDetailPage />);
    await openDialog();
    await waitFor(() => expect(method().value).toBe("CHECK"));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openDialog();
    await waitFor(() => expect(method().value).toBe("CHECK"));
  });

  it("Record again keeps the voided row's method over the default, even a switched-off one", async () => {
    mockMethods = {
      methods: ["CASH", "CHECK", "OTHER"],
      defaultMethod: "CHECK",
      lastMethod: "CASH",
    };
    renderWithProviders(<InvoiceDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Record again" }));
    await screen.findByRole("dialog");
    await waitFor(() => expect(method().value).toBe("ZELLE"));
    expect(Array.from(method().options).map((o) => o.text)).toContain("Zelle");
  });

  it("Record again on a check carries its number into Check number", async () => {
    mockInvoiceOverride = {
      payments: [
        {
          id: "pay-void",
          method: "CHECK",
          amount: "25.00",
          status: "VOID",
          reference: "4410",
          paidAt: "2026-11-03T15:00:00.000Z",
          createdAt: "2026-11-03T15:00:00.000Z",
          voidedAt: "2026-11-20T15:00:00.000Z",
        },
      ],
    };
    renderWithProviders(<InvoiceDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Record again" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Check number") as HTMLInputElement).value).toBe("4410");
  });
});
