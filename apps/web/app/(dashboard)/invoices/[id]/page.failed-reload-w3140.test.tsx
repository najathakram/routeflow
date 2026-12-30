import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { refusal } from "@/test-utils/global-error-toast";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-3140: a reload that fails after a save keeps the loaded invoice and what is open on it, and says that its figures may
 * be old. A 404 or 403 is an answer: "Invoice not found". The page's own read and payment save run for real here.
 */
const mockRead = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => (url === "/invoices/inv-1" ? mockRead() : Promise.resolve({ data: {} })),
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: false, line: null, hintId: "ro-line" }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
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
    useInvoice: actual.useInvoice,
    useRecordInvoicePayment: actual.useRecordInvoicePayment,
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

const invoice = (paid = 0) => ({
  data: {
    id: "inv-1",
    invoiceNumber: "INV-0014",
    status: paid ? "PARTIAL" : "SENT",
    total: "100.00",
    paidAmount: paid.toFixed(2),
    balanceDue: (100 - paid).toFixed(2),
    issueDate: "2026-12-01T00:00:00.000Z",
    dueDate: "2027-01-01",
    customerId: "c1",
    customer: { id: "c1", businessName: "Acme Foods" },
    items: [],
    payments: [],
  },
});
const WORDS = "Couldn't refresh this invoice. The figures may be out of date.";
const notFound = () => screen.queryByText("Invoice not found.");
const again = () => screen.getByRole("button", { name: "Try again" });

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("OPERATOR");
  mockRead.mockReset().mockResolvedValue(invoice());
  mockPost.mockReset().mockResolvedValue({ data: {} });
});
afterEach(() => seedSession(null));

/** The invoice is loaded, then its next read fails with `error`. */
async function reloadFails(error: Error) {
  const { queryClient } = renderWithProviders(<InvoiceDetailPage />);
  const menu = await screen.findByRole("button", { name: "More actions" });
  mockRead.mockRejectedValue(error);
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: ["invoices"] });
  });
  return menu;
}

it.each([
  ["a 500", refusal(500, {})],
  ["no answer", new Error("Network Error")],
])("%s keeps the page and says so, until a good read", async (_name, error) => {
  const menu = await reloadFails(error);
  expect(await screen.findByText(WORDS)).toBeInTheDocument();
  expect(notFound()).toBeNull();
  // the same button: nothing that is open on the page was closed
  expect(screen.getByRole("button", { name: "More actions" })).toBe(menu);
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);

  let done!: (r: unknown) => void;
  mockRead.mockReturnValue(new Promise((r) => (done = r)));
  fireEvent.click(again());
  await waitFor(() => expect(again()).toBeDisabled()); // busy, and still there while it runs
  await act(async () => done(invoice()));
  await waitFor(() => expect(screen.queryByText(WORDS)).toBeNull());
});

it.each([404, 403])("a %s is an answer: the not found page", async (status) => {
  await reloadFails(refusal(status, {}));
  await waitFor(() => expect(notFound()).toBeInTheDocument());
  expect(screen.queryByText(WORDS)).toBeNull();
});

it("no invoice at all: the not found page", async () => {
  mockRead.mockRejectedValue(refusal(500, {}));
  renderWithProviders(<InvoiceDetailPage />);
  await waitFor(() => expect(notFound()).toBeInTheDocument());
  expect(screen.queryByText(WORDS)).toBeNull();
});

it("$40.00 recorded, the reload fails: the page and the payment form both say so before a second one", async () => {
  renderWithProviders(<InvoiceDetailPage />);
  const openForm = async () => {
    fireEvent.click(await screen.findByTestId("record-payment-trigger"));
    return within(await screen.findByRole("dialog", { name: "Record payment" }));
  };
  const amount = () => screen.getByPlaceholderText("0.00");
  let form = await openForm();
  expect(form.queryByText(WORDS)).toBeNull();
  fireEvent.change(amount(), { target: { value: "40" } });
  mockRead.mockRejectedValue(refusal(500, {}));
  fireEvent.submit(document.getElementById("invoice-payment-form")!);
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByText(WORDS)).toBeInTheDocument();

  form = await openForm();
  expect(form.getByText(WORDS)).toBeInTheDocument();
  expect(amount()).toHaveValue(100); // the old balance
  fireEvent.change(amount(), { target: { value: "15" } });
  mockRead.mockResolvedValue(invoice(40));
  fireEvent.click(form.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByText(WORDS)).toBeNull());
  expect(amount()).toHaveValue(15); // what was typed stays (W-3745); an untouched amount would read 60
  expect(mockPost).toHaveBeenCalledTimes(1); // Try again sends no payment
});

it("a payment edited to $30.00, the reload fails: the edit form says so, and Try again shows the $30.00", async () => {
  const paid = (amount: number) => {
    const { data } = invoice(amount);
    const row = { id: "pay-1", method: "CASH", status: "PAID", createdAt: data.issueDate };
    return { data: { ...data, payments: [{ ...row, amount: amount.toFixed(2) }] } };
  };
  mockRead.mockResolvedValue(paid(40));
  await reloadFails(refusal(500, {})); // the page still shows the $40.00 the server no longer has
  fireEvent.click(screen.getByRole("button", { name: "Edit payment" }));
  const form = within(await screen.findByRole("dialog", { name: "Edit payment" }));
  expect(form.getByText(WORDS)).toBeInTheDocument();
  expect(form.getByDisplayValue("40.00")).toBeInTheDocument();
  mockRead.mockResolvedValue(paid(30));
  fireEvent.click(form.getByRole("button", { name: "Try again" }));
  expect(await form.findByDisplayValue("30.00")).toBeInTheDocument();
  expect(screen.queryByText(WORDS)).toBeNull();
});

it("a $40.00 payment voided, the reload fails: the write-off box still names $60.00, and says that it may be old", async () => {
  mockRead.mockResolvedValue(invoice(40));
  await userEvent.click(await reloadFails(refusal(500, {})));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Write off" }));
  const box = within(await screen.findByRole("dialog", { name: "Write off invoice" }));
  expect(box.getByTestId("write-off-amount")).toHaveTextContent("$60.00");
  expect(box.getByText(WORDS)).toBeInTheDocument();
  mockRead.mockResolvedValue(invoice());
  fireEvent.click(box.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(box.getByTestId("write-off-amount")).toHaveTextContent("$100.00"));
  expect(screen.queryByText(WORDS)).toBeNull();
});
