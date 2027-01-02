import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { API_ERROR_CODES, type RestrictionWarningError } from "@routeflow/types";
import InvoiceDetailPage from "./page";

/**
 * W-1504 PR-8a (R18): Void and Unvoid on the invoice page ask "why" every time. The reason is sent when typed (trimmed)
 * and the call is unchanged when it is left empty (the server still treats it as optional until the registry Flip).
 */
const mockToast = jest.fn();
const mockGlobalToast = jest.fn();
const mockPost = jest.fn();
let mockInvoiceStatus = "PARTIALLY_PAID";
let mockOrderStatus = "DELIVERED";
let mockPayments: object[] = [];
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: () => ({ isPending: true, isError: false }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn(),
    delete: jest.fn(),
  },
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
    useVoidInvoice: actual.useVoidInvoice, // the REAL hooks: their request bodies are under test
    useUnvoidInvoice: actual.useUnvoidInvoice,
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockInvoiceStatus,
        total: "35.00",
        paidAmount: "0.00",
        balanceDue: "35.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: mockPayments,
        orderId: "o1",
        order: { id: "o1", orderNumber: "1042", status: mockOrderStatus },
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

const warning: RestrictionWarningError = {
  code: API_ERROR_CODES.RESTRICTION_WARNING,
  message: "Some items are restricted.",
  warningHash: "rw1:abc",
  lines: [
    {
      lineKey: "l:item-1",
      productId: "p1",
      displayName: "Acme Gummies",
      outcome: "BLOCK",
      rules: [
        { id: "r1", states: ["CA"], legal: true, reasonText: "Restricted in CA: State ban." },
      ],
    },
  ],
};

const render = () =>
  renderWithProviders(<InvoiceDetailPage />, {
    queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
  });
const user = () => userEvent.setup({ pointerEventsCheck: 0 });

async function openVoid(u: ReturnType<typeof user>) {
  await u.click(screen.getByRole("button", { name: "More actions" }));
  await u.click(await screen.findByRole("menuitem", { name: /void invoice/i }));
  return screen.findByRole("dialog");
}
const confirmIn = (dialog: HTMLElement, label: string) =>
  Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.trim() === label)!;

beforeEach(() => {
  jest.clearAllMocks();
  mockPost.mockResolvedValue({ data: {} });
  seedSession("TENANT_ADMIN");
});
afterEach(() => seedSession(null));

describe("invoices/[id]: Void invoice asks why (W-1504 PR-8a)", () => {
  beforeEach(() => {
    mockInvoiceStatus = "PARTIALLY_PAID";
  });

  it("sends the typed reason, trimmed", async () => {
    render();
    const u = user();
    const dialog = await openVoid(u);
    await u.type(
      within(dialog).getByRole("textbox", { name: /why are you voiding this invoice/i }),
      "  Duplicate order  ",
    );
    await u.click(confirmIn(dialog, "Void invoice"));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0]).toEqual(["/invoices/inv-1/void", { reason: "Duplicate order" }]);
  });

  it("left empty, Void invoice is off, says why, and nothing is sent (W-1504 Flip)", async () => {
    render();
    const u = user();
    const dialog = await openVoid(u);
    expect(confirmIn(dialog, "Void invoice")).toBeDisabled();
    expect(within(dialog).getByText("Add a reason to continue.")).toBeInTheDocument();
    await u.click(confirmIn(dialog, "Void invoice"));
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("a reason typed and then cancelled is gone the next time the dialog opens", async () => {
    render();
    const u = user();
    let dialog = await openVoid(u);
    await u.type(within(dialog).getByRole("textbox"), "Typed then cancelled");
    await u.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    dialog = await openVoid(u);
    expect(within(dialog).getByRole("textbox")).toHaveValue("");
  });
});

describe("invoices/[id]: Unvoid asks why (W-1504 PR-8a)", () => {
  beforeEach(() => {
    mockInvoiceStatus = "VOID";
    mockOrderStatus = "DELIVERED";
    mockPayments = [];
  });
  const openUnvoid = async (u: ReturnType<typeof user>) => {
    await u.click(screen.getByRole("button", { name: "Unvoid" }));
    return screen.findByRole("dialog");
  };

  it("sends the typed reason, trimmed", async () => {
    render();
    const u = user();
    const dialog = await openUnvoid(u);
    await u.type(
      within(dialog).getByRole("textbox", { name: /why are you unvoiding this invoice/i }),
      " Voided by mistake ",
    );
    await u.click(confirmIn(dialog, "Unvoid"));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0]).toEqual([
      "/invoices/inv-1/unvoid",
      { reason: "Voided by mistake" },
    ]);
  });

  it("left empty, Unvoid is sent without one: the reason is optional (W-3626)", async () => {
    render();
    const u = user();
    const dialog = await openUnvoid(u);
    expect(
      within(dialog).getByRole("textbox", {
        name: "Why are you unvoiding this invoice? (optional)",
      }),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/comes back too/)).toBeNull(); // its order was not cancelled
    await u.click(confirmIn(dialog, "Unvoid"));
    await waitFor(() => expect(mockPost.mock.calls).toEqual([["/invoices/inv-1/unvoid"]]));
  });

  it("W-3626: its order cancelled too: the box says what comes back, and one call brings both", async () => {
    mockOrderStatus = "CANCELLED";
    mockPayments = [
      {
        id: "p1",
        amount: "0.00",
        method: "CASH",
        status: "PAID",
        paidAt: "2026-09-02T00:00:00.000Z",
      }, // the void made it credit
    ];
    mockPost.mockResolvedValue({
      data: {
        saleRestored: { order: "as-was", delivered: true },
        credit: { goesBack: 38, usedElsewhere: 12 },
      },
    });
    render();
    const u = user();
    const dialog = await openUnvoid(u);
    expect(dialog).toHaveTextContent(
      "The order comes back too, with the stock it took. Any money or credit that paid it goes back on the invoice when you send it, unless it was used since, the customer changed, or you take a payment or lower it first.",
    );
    await u.click(confirmIn(dialog, "Unvoid"));
    await waitFor(() => expect(mockPost.mock.calls).toEqual([["/invoices/inv-1/restore-sale"]]));
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast.mock.calls[0][0]).toMatchObject({
      variant: "success",
      description:
        "The sale is back, delivered as before. $38.00 of the customer's credit goes back on the invoice when you send it, unless you take a payment or lower it first. $12.00 was used or paid out since.",
    });
  });

  it("W-3998: no cancelled order, no payment shown: the box says the same of money", async () => {
    render();
    const dialog = await openUnvoid(user());
    expect(dialog).not.toHaveTextContent("comes back too");
    expect(dialog).toHaveTextContent(
      "Any money or credit that paid it goes back on the invoice when you send it, unless it was used since, the customer changed, or you take a payment or lower it first.",
    );
  });

  it("after a restriction warning, Sell anyway re-sends the SAME reason with the ack", async () => {
    mockPost.mockRejectedValueOnce(refusal(409, { ...warning })).mockResolvedValue({ data: {} });
    render();
    const u = user();
    const dialog = await openUnvoid(u);
    await u.type(within(dialog).getByRole("textbox"), "Voided by mistake");
    await u.click(confirmIn(dialog, "Unvoid"));
    expect(await screen.findByText("Acme Gummies")).toBeInTheDocument();
    await u.type(screen.getByLabelText(/^reason/i), "Owner approved");
    await u.click(screen.getByRole("button", { name: "Sell anyway" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(mockPost.mock.calls[0]).toEqual([
      "/invoices/inv-1/unvoid",
      { reason: "Voided by mistake" },
    ]);
    expect(mockPost.mock.calls[1]).toEqual([
      "/invoices/inv-1/unvoid",
      {
        reason: "Voided by mistake",
        restrictionOverrides: [{ lineKey: "l:item-1", reason: "Owner approved" }],
        warningHash: "rw1:abc",
      },
    ]);
  });
});
