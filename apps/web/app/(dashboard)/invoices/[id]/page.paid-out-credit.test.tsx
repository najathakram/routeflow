import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-3415: a check that left credit, and the credit was paid out. The bounce window says before the press what the customer
 * will owe again, as the void window does; the button never waits for that read. After a bounce or a void the message names
 * the invoice that was made.
 */
const mockGet = jest.fn();
const mockPatch = jest.fn();
const mockDelete = jest.fn();
const mockToast = jest.fn();
let mockMark: string | null = null;
let mockTotal = "300.00";
let mockStatus: string | null = null;
let mockLegacy: string | null = null;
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
    get: (...a: unknown[]) => mockGet(...a),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
  },
}));
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: () => ({ isPending: true, isError: false }),
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({ data: undefined, isLoading: false, isError: false, mutate: jest.fn() });
  const hooks = Object.fromEntries(
    Object.keys(actual)
      .filter((k) => /^use[A-Z]/.test(k))
      .map((k) => [k, idle]),
  );
  return {
    ...actual,
    ...hooks,
    useSetCheckStatus: actual.useSetCheckStatus,
    useDeleteInvoicePayment: actual.useDeleteInvoicePayment,
    usePaymentVoidImpact: actual.usePaymentVoidImpact, // the REAL reads and writes: only the network is faked
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-1042",
        status: mockStatus ?? (mockTotal === "300.00" ? "PAID" : "PARTIAL"),
        feeForPaymentId: mockMark,
        legacyDocumentId: mockLegacy,
        total: mockTotal,
        paidAmount: "300.00",
        balanceDue: "0.00",
        issueDate: "2026-11-01T00:00:00.000Z",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [
          {
            id: "pay-check",
            method: "CHECK",
            amount: "300.00",
            status: "PAID",
            reference: "4410",
            paidAt: "2026-11-02T15:00:00.000Z",
            createdAt: "2026-11-02T15:00:00.000Z",
          },
        ],
        orderId: null,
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

const impactIs = (read: () => Promise<unknown>) =>
  mockGet.mockImplementation((url: string) =>
    url.endsWith("/payments/pay-check/void-impact") ? read() : Promise.resolve({ data: {} }),
  );
const paidOut = (paidOutBillable: boolean) => async () => ({
  data: { reasonRequired: true, credit: 200, paidOut: 200, paidOutBillable },
});
async function openBounce() {
  renderWithProviders(<InvoiceDetailPage />);
  await screen.findByText("4410", { exact: false });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^Check/ }));
  await user.click(await screen.findByRole("menuitem", { name: /Mark bounced/ }));
  return screen.findByRole("dialog");
}
const press = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole("button", { name: "Mark Bounced" }));
const sent = () => waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));

describe("invoices/[id]: credit paid out of a check (W-3415)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMark = null;
    mockTotal = "300.00";
    mockStatus = null;
    mockLegacy = null;
    seedSession("OPERATOR");
    mockPatch.mockResolvedValue({ data: { success: true, checkStatus: "BOUNCED" } });
  });
  afterEach(() => seedSession(null));

  it("T22 names 200.00 before the press", async () => {
    impactIs(paidOut(true));
    const dialog = await openBounce();
    expect(
      await within(dialog).findByText(
        "$200.00 of this credit was already paid back to the customer. They will owe it again, on a new invoice.",
      ),
    ).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("T22 the button works while the read runs", async () => {
    impactIs(() => new Promise(() => undefined));
    press(await openBounce());
    await sent();
  });

  it("T22 and after it failed", async () => {
    impactIs(() => Promise.reject(new Error("down")));
    const dialog = await openBounce();
    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith("/invoices/inv-1/payments/pay-check/void-impact"),
    );
    press(dialog);
    await sent();
  });

  it("T23 a customer who can't be billed is said so", async () => {
    impactIs(paidOut(false));
    const dialog = await openBounce();
    expect(await within(dialog).findByText(/This customer can't be billed/)).toHaveTextContent(
      "$200.00 of this credit was already paid back.",
    );
  });

  it("the fee hint and the message name the fee's own invoice", async () => {
    mockMark = "paid-back:pay-0";
    impactIs(async () => ({ data: { reasonRequired: false, credit: 0 } }));
    mockPatch.mockResolvedValue({
      data: {
        success: true,
        checkStatus: "BOUNCED",
        feeInvoice: { id: "i-9", invoiceNumber: "INV-91" },
        check: { paidBack: { amount: 100, invoice: { id: "i-8", invoiceNumber: "INV-90" } } },
      },
    });
    const dialog = await openBounce();
    expect(dialog).toHaveTextContent("The fee goes on its own invoice.");
    press(dialog);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          description: "$100.00 that was paid back is owed again on INV-90. The fee is on INV-91.",
        }),
      ),
    );
  });

  it.each(["DRAFT", "VOID"])(
    "the fee hint says so before the press on a %s one too",
    async (status) => {
      mockMark = "paid-back:pay-0";
      mockStatus = status;
      impactIs(async () => ({ data: { reasonRequired: false, credit: 0 } }));
      expect(await openBounce()).toHaveTextContent("The fee goes on its own invoice.");
      expect(mockPatch).not.toHaveBeenCalled();
    },
  );

  it("an opening balance keeps the ordinary hint", async () => {
    mockLegacy = "doc-1";
    impactIs(async () => ({ data: { reasonRequired: false, credit: 0 } }));
    expect(await openBounce()).toHaveTextContent("Adds a non-taxable fee line to the invoice");
  });

  it("a returned-check fee's invoice keeps the ordinary hint", async () => {
    mockMark = "pay-0";
    impactIs(async () => ({ data: { reasonRequired: false, credit: 0 } }));
    expect(await openBounce()).toHaveTextContent("Adds a non-taxable fee line to the invoice");
  });

  it("a void names the new invoice", async () => {
    mockTotal = "400.00"; // partly paid: Void payment shows on the row
    impactIs(paidOut(true));
    mockDelete.mockResolvedValue({
      data: {
        id: "inv-1",
        paidBack: { amount: 200, invoice: { id: "i-8", invoiceNumber: "INV-90" } },
      },
    });
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("4410", { exact: false });
    fireEvent.click(screen.getByTitle("Void payment"));
    const dialog = await screen.findByRole("dialog");
    const button = within(dialog).getByRole("button", { name: "Void payment" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Payment voided",
          description: "$200.00 that was paid back is owed again on INV-90.",
        }),
      ),
    );
  });
});
