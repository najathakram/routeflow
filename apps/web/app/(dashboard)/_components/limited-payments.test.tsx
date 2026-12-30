import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { STAFF_ACCESS_COPY, StaffAccessProvider, StaffAccessValue } from "@/lib/staff-access";
import { LimitedInvoice } from "./staff-access/LimitedInvoice";

/** W-3531 C3: a person with "Invoices and payments" records a payment on an invoice, also one larger than is owed. */

const ID = "11111111-1111-4111-8111-111111111111";
const CUST = "22222222-2222-4222-8222-222222222222";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/invoices/11111111-1111-4111-8111-111111111111",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
  useOptionalAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (url: string) => mockGet(url),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

const invoice = {
  id: ID,
  invoiceNumber: "INV-0001",
  status: "SENT",
  customerId: CUST,
  customer: { id: CUST, businessName: "Acme Co", email: "jo@acme.test" },
  issueDate: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  subtotal: "150.00",
  total: "150.00",
  paidAmount: 50,
  balanceDue: 100,
  items: [],
  payments: [
    {
      id: "p0",
      amount: "50.00",
      method: "CASH",
      status: "PAID",
      reference: "R-7",
      paidAt: "2026-12-02T00:00:00.000Z",
      createdAt: "2026-12-02T00:00:00.000Z",
      imageUrl: "k",
    },
  ],
};
let answer: Record<string, unknown> = invoice;
const refused = (status: number, message: string) =>
  Object.assign(new Error(message), {
    isAxiosError: true,
    response: { status, data: { message, statusCode: status } },
  });
const RECORD = "/invoices/payments/record";
const KEEP = "Record it and keep the rest as credit";

const show = (mayRecordPayments = true) =>
  renderWithProviders(
    <StaffAccessValue value={{ limited: true, mayRecordPayments }}>
      <LimitedInvoice id={ID} />
    </StaffAccessValue>,
  );
/** Opens the form and types an amount. */
const type = async (amount: string) => {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Record payment" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Record payment" }));
  const field = dialog.getByPlaceholderText("0.00");
  await user.clear(field);
  await user.type(field, amount);
  return { user, dialog, field };
};
const invoiceReads = () => mockGet.mock.calls.filter(([u]) => u === `/invoices/${ID}`).length;

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  answer = invoice;
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({ data: url === `/invoices/${ID}` ? answer : {} }),
  );
  mockPost.mockResolvedValue({
    data: { payments: [{ id: "p1" }], paymentGroupId: "g1", excess: 30 },
  });
});

it("owed 100, typed 130: one payment pays the invoice in full and says what is kept", async () => {
  show();
  const { user, dialog } = await type("130");
  await user.click(dialog.getByRole("button", { name: KEEP }));
  expect(
    await screen.findByText(
      "Payment of $130.00 recorded. $30.00 is kept as credit for this customer.",
    ),
  ).toBeInTheDocument();
  expect(mockPost).toHaveBeenCalledTimes(1);
  const [url, body, config] = mockPost.mock.calls[0];
  expect(url).toBe(RECORD);
  expect(body).toEqual({
    customerId: CUST,
    totalAmount: 130,
    method: expect.any(String),
    paidAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    allocations: [{ invoiceId: ID, amount: 100, seenBalance: 100 }],
    scopeInvoiceIds: [ID],
  });
  expect(config.headers["Idempotency-Key"]).toEqual(expect.any(String));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("a double click sends one, and the photo goes to the first payment", async () => {
  let land: (v: unknown) => void = () => {};
  mockPost.mockImplementationOnce(() => new Promise((r) => (land = r)));
  show();
  const { user, dialog } = await type("130");
  const file = new File(["x"], "slip.png", { type: "image/png" });
  await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, file);
  await user.dblClick(dialog.getByRole("button", { name: KEEP }));
  expect(mockPost).toHaveBeenCalledTimes(1);
  land({ data: { payments: [{ id: "p1" }, { id: "p2" }], paymentGroupId: "g1", excess: 30 } });
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
  expect(mockPost.mock.calls[1][0]).toBe("/invoices/payments/p1/image");
});

it("typed 40: the ordinary payment on this invoice", async () => {
  mockPost.mockResolvedValue({ data: { ...invoice, createdPaymentId: "p1" } });
  show();
  const { user, dialog } = await type("40");
  expect(dialog.queryByRole("button", { name: KEEP })).toBeNull();
  await user.click(dialog.getByRole("button", { name: "Record payment" }));
  expect(await screen.findByText("Payment of $40.00 recorded.")).toBeInTheDocument();
  expect(mockPost).toHaveBeenCalledTimes(1);
  expect(mockPost.mock.calls[0][0]).toBe(`/invoices/${ID}/payments`);
  expect(mockPost.mock.calls[0][1]).toMatchObject({ amount: 40 });
});

it("what is owed moved meanwhile (409): reads the invoice again and keeps what was typed", async () => {
  mockPost.mockRejectedValue(refused(409, "The balance changed."));
  show();
  const { user, dialog, field } = await type("130");
  const before = invoiceReads();
  answer = { ...invoice, paidAmount: 70, balanceDue: 80 };
  await user.click(dialog.getByRole("button", { name: KEEP }));
  expect(await screen.findByText("Failed to record payment")).toBeInTheDocument();
  await waitFor(() => expect(invoiceReads()).toBeGreaterThan(before));
  expect(await dialog.findByText("This is more than the $80.00 owed.")).toBeInTheDocument();
  expect(field).toHaveValue(130);
});

it("typed 130 and pressed Record payment: says what is wrong, once", async () => {
  mockPost.mockRejectedValue(refused(400, "RAW SERVER TEXT"));
  show();
  const { user, dialog } = await type("130");
  await user.click(dialog.getByRole("button", { name: "Record payment" }));
  expect(await screen.findByText("Failed to record payment")).toBeInTheDocument();
  expect(screen.getAllByText("This is more than the $100.00 owed.")).toHaveLength(2); // the form's and the message's
});

it.each([
  ["130", KEEP],
  ["40", "Record payment"],
])("payments were taken off his access while he typed %s: one message", async (amount, press) => {
  let access = "INVOICES_AND_PAYMENTS";
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data: url === "/users/me/permissions" ? { groups: [], access } : { ...answer },
    }),
  );
  const err = refused(403, "RAW SERVER TEXT");
  Object.assign(err.response.data, { code: "ACCESS_NOT_INCLUDED" });
  mockPost.mockRejectedValue(err);
  const everywhere = jest.fn(); // the app-wide message (app/providers.tsx)
  const queryClient = new QueryClient({
    mutationCache: new MutationCache({
      onError: (e, _v, _c, m) => handleMutationError(e, m, everywhere, { push: jest.fn() }),
    }),
  });
  renderWithProviders(
    <StaffAccessProvider pending={null}>
      <LimitedInvoice id={ID} />
    </StaffAccessProvider>,
    { queryClient },
  );
  const { user, dialog } = await type(amount);
  access = "INVOICES_ONLY";
  await user.click(dialog.getByRole("button", { name: press }));
  expect(await screen.findByText(STAFF_ACCESS_COPY.paymentsByAdmin)).toBeInTheDocument();
  expect(document.querySelectorAll('li[data-state="open"]')).toHaveLength(1);
  expect(screen.getByText(STAFF_ACCESS_COPY.changed)).toBeInTheDocument();
  expect(everywhere).not.toHaveBeenCalled();
});

it("no answer to 130: no second payment, and the status check finds the first one", async () => {
  mockPost.mockRejectedValueOnce(refused(503, "RAW SERVER TEXT"));
  show();
  const { user, dialog } = await type("130");
  await user.click(dialog.getByRole("button", { name: KEEP }));
  const check = await dialog.findByRole("button", { name: "Check payment status" });
  expect(dialog.queryByRole("button", { name: KEEP })).toBeNull();
  expect(dialog.getByRole("button", { name: "Record payment" })).toBeDisabled();
  mockPost.mockResolvedValueOnce({ data: { state: "found", payments: [{ id: "p1" }] } });
  await user.click(check);
  expect(await screen.findByText("This payment was recorded.")).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mockPost.mock.calls.filter(([url]) => url === RECORD)).toHaveLength(1);
});

it("the shared walk-in customer keeps no credit", async () => {
  answer = { ...invoice, customer: { ...invoice.customer, isWalkIn: true } };
  show();
  const { dialog } = await type("130");
  expect(dialog.getByText("This is more than the $100.00 owed.")).toBeInTheDocument();
  expect(dialog.queryByRole("button", { name: KEEP })).toBeNull();
});

it("the payments are read only: no void, refund, credit, write-off, edit or photo", async () => {
  show();
  expect(await screen.findByText(/Cash · R-7/)).toBeInTheDocument();
  expect(screen.getByText(STAFF_ACCESS_COPY.wrongAmount)).toBeInTheDocument();
  for (const gone of [/void/i, /refund/i, /credit/i, /write off/i, /^edit/i, /photo|image/i]) {
    expect(screen.queryByRole("button", { name: gone })).toBeNull();
    expect(screen.queryByRole("link", { name: gone })).toBeNull();
  }
});

it("nothing owed: no Record payment. Invoices only: neither the button nor the payments", async () => {
  answer = { ...invoice, status: "PAID", paidAmount: 150, balanceDue: 0 };
  const { unmount } = show();
  expect(await screen.findByText(/Cash · R-7/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Record payment" })).toBeNull();
  unmount();
  answer = invoice;
  show(false);
  expect(await screen.findByText(STAFF_ACCESS_COPY.paymentsByAdmin)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Record payment" })).toBeNull();
  expect(screen.queryByText(/Cash · R-7/)).toBeNull();
});

it("W-3620: an invoice issued before its customer changed is issued or emailed again, its order not delivered", async () => {
  answer = {
    ...invoice,
    status: "DRAFT",
    pendingMirror: true,
    sendLocked: null,
    order: { status: "CONFIRMED", orderNumber: "ORD-9" },
  };
  show();
  expect(await screen.findByRole("button", { name: "Issue and email" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Issue invoice" })).toBeEnabled();
});
