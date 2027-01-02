import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/** W-3624: each action the server refuses says a sentence of ours: true for the refusal, never the server's text. */
const mockToast = jest.fn();
let mockError: unknown;
let mockInvoice: Record<string, unknown>;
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
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
const mockRefuse = () => ({
  data: undefined,
  isLoading: false,
  isError: false,
  isPending: false,
  mutate: (_v: unknown, o?: { onError?: (e: unknown) => void }) => o?.onError?.(mockError),
  mutateAsync: jest.fn(),
});
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) if (/^use[A-Z]/.test(key)) hooks[key] = () => mockRefuse();
  return {
    ...actual,
    ...hooks,
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  };
});
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => mockRefuse(),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const payment = (over: Record<string, unknown>) => ({
  id: "p1",
  amount: "10.00",
  status: "PAID",
  paidAt: "2026-09-02T00:00:00.000Z",
  ...over,
});
const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-1",
  status: "SENT",
  total: "35.00",
  paidAmount: "0.00",
  balanceDue: "35.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email: "ap@acme.test" },
  items: [],
  payments: [],
  ...over,
});
const user = () => userEvent.setup({ pointerEventsCheck: 0 });
const last = (name: string | RegExp) => screen.getAllByRole("button", { name }).at(-1)!;
const menu = async (item: string) => {
  await user().click(screen.getByRole("button", { name: "More actions" }));
  await user().click(await screen.findByRole("menuitem", { name: item }));
};

type Row = [
  string,
  Record<string, unknown>,
  () => Promise<void>,
  string,
  string,
  real: [message: string, shown: string],
];
const PLACES: Row[] = [
  [
    "reminder",
    { status: "OVERDUE", isOverdue: true },
    async () => void fireEvent.click(last(/send reminder/i)),
    "Failed to send reminder",
    "The reminder wasn't sent. Refresh to see where this invoice stands.",
    ["Restore the customer first", "This customer has been removed. Restore it first."],
  ],
  [
    "write-off",
    {},
    async () => {
      await menu("Write off");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Bankrupt" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Write off" }));
    },
    "Failed to write off invoice",
    "This invoice can't be written off as it stands now. Refresh to see its status.",
    [
      "Cannot write off an invoice with status PAID",
      "This invoice can't be written off. Its status is paid.",
    ],
  ],
  [
    "payment",
    {},
    async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Record payment" })[0]);
      await waitFor(() => expect(document.getElementById("invoice-payment-form")).not.toBeNull());
      fireEvent.submit(document.getElementById("invoice-payment-form")!);
    },
    "Failed to record payment",
    "The payment wasn't recorded. Refresh to see what is still open on this invoice.",
    [
      "Payment exceeds remaining balance of 15.00",
      "This payment is more than the $15.00 still open on this invoice. Enter $15.00 or less.",
    ],
  ],
  [
    "check",
    { payments: [payment({ method: "CHECK", checkStatus: "RECORDED" })] },
    async () => {
      await user().click(screen.getByRole("button", { name: "Check" }));
      await user().click(await screen.findByRole("menuitem", { name: "Mark deposited" }));
    },
    "Failed to update check status",
    "The check wasn't updated. Refresh to see where it stands.",
    [
      "Cannot move check from CLEARED to DEPOSITED",
      "This check is cleared now, so it can't be marked deposited.",
    ],
  ],
  [
    "remove credit",
    {
      payments: [
        payment({
          method: "CREDIT_NOTE",
          creditNoteId: "cn-1",
          creditNote: { id: "cn-1", creditNoteNumber: "CN-1" },
        }),
      ],
    },
    async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove credit" }));
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: /^remove/i }),
      );
    },
    "Failed to remove credit",
    "The credit wasn't removed. Refresh to see what is applied now.",
    [
      "This credit memo has no active application to that invoice",
      "This credit memo has no active application to that invoice.",
    ],
  ],
  [
    "revert",
    {},
    async () => {
      await menu("More options");
      fireEvent.click(last("Revert to draft"));
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: /revert/i }),
      );
    },
    "Failed to revert the invoice to draft",
    "Only a sent invoice with no payments can go back to draft. Refresh to see where it stands.",
    [
      "Cannot revert to Draft: this invoice has payments recorded. Void it instead.",
      "This invoice has payments recorded, so it can't go back to draft. Void those payments first.",
    ],
  ],
  [
    "unvoid",
    { status: "VOID" },
    async () => {
      fireEvent.click(screen.getByRole("button", { name: "Unvoid" }));
      fireEvent.change(screen.getByLabelText("Why are you unvoiding this invoice? (optional)"), {
        target: { value: "Voided by mistake" },
      });
      fireEvent.click(last("Unvoid"));
    },
    "Failed to unvoid the invoice",
    "This invoice is no longer void. Reload it to see where it stands.",
    [
      "Only VOID invoices can be unvoided. Current status: DRAFT",
      "This invoice is no longer void. Reload it to see where it stands.",
    ],
  ],
];

describe("W-3624: a refused action on the invoice page", () => {
  beforeEach(() => {
    mockToast.mockClear();
    seedSession("TENANT_ADMIN");
  });
  afterEach(() => seedSession(null));

  const says = async ([, over, act, title]: Row, message: string, copy: string, code?: string) => {
    mockError = { response: { status: 400, data: { message, code } } };
    mockInvoice = invoice(over);
    renderWithProviders(<InvoiceDetailPage />);
    await act();
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    expect(mockToast.mock.calls.map((c) => c[0])).toEqual([
      expect.objectContaining({ title, description: copy, variant: "error" }),
    ]);
  };

  it.each(PLACES)("%s: our sentence, not an unknown server text", (...row) =>
    says(row, "raw server text", row[4]),
  );
  it.each(PLACES)("%s: the server's real refusal keeps its facts", (...row) =>
    says(row, ...row[5]),
  );

  it("remove credit: a memo of a deleted invoice is named, with the step", () => {
    const said =
      "Credit memo CN-1 came from a deleted invoice. Void that credit memo first, then try again.";
    return says(
      PLACES.find(([place]) => place === "remove credit")!,
      said,
      said,
      "CREDIT_NOTE_SOURCE_GONE",
    );
  });
});
