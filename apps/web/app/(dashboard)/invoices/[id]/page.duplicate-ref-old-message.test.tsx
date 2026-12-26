import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import InvoiceDetailPage from "./page";

/** W-2937: an old "Possible duplicate payment" message never records, or overwrites, a second time. */
const mockPost = jest.fn();
const mockPatch = jest.fn();
const mockGet = jest.fn();
const mockResolve = jest.fn();
// W-1504 R16: the staff-only History panel reads its own endpoint; this spec counts the page's other calls.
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
    get: (...a: unknown[]) => mockGet(...a),
    // the by-key resolve is its own mock so the payment POSTs keep their call indices
    post: (url: string, ...a: unknown[]) =>
      url.includes("/payments/by-key/") ? mockResolve(url, ...a) : mockPost(url, ...a),
    patch: (...a: unknown[]) => mockPatch(...a),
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
    useRecordInvoicePayment: actual.useRecordInvoicePayment, // REAL: the key header + settle
    useUploadPaymentImage: actual.useUploadPaymentImage, // REAL: the proof photo upload
    useUpdateInvoicePayment: actual.useUpdateInvoicePayment,
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: "SENT",
        total: "100.00",
        paidAmount: "0.00",
        balanceDue: "100.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [
          {
            id: "pay-1",
            method: "CHECK",
            amount: "10.00",
            status: "PAID",
            reference: "1042",
            paidAt: "2026-10-01T00:00:00.000Z",
            createdAt: "2026-10-01T00:00:00.000Z",
          },
        ],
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

const dupError = () =>
  Object.assign(new Error("x"), {
    response: {
      status: 409,
      data: {
        code: "DUPLICATE_PAYMENT_REF",
        existingPayment: { id: "p0", paidAt: "2026-10-01T12:00:00.000Z", amount: 40 },
      },
    },
  });
const messageButtons = () =>
  screen.queryAllByRole("button", { name: "Record anyway", hidden: true });
const reference = () => screen.getByPlaceholderText("ACH ID, transaction ID…");
const record = () =>
  fireEvent.click(document.querySelector('button[form="invoice-payment-form"]')!);
const settle = () => new Promise((r) => setTimeout(r, 200));
const pressAll = async () => {
  messageButtons().forEach((b) => fireEvent.click(b));
  await settle();
};
const cancel = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
};

async function refuse(mock: jest.Mock, press: () => void) {
  const sent = mock.mock.calls.length;
  mock.mockRejectedValueOnce(dupError());
  press();
  await waitFor(() => expect(mock).toHaveBeenCalledTimes(sent + 1));
  await waitFor(() => expect(messageButtons().length).toBeGreaterThan(0));
}

async function refusedRecord() {
  fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
  await screen.findByRole("dialog");
  fireEvent.change(screen.getAllByPlaceholderText("0.00")[0]!, { target: { value: "40" } });
  fireEvent.change(reference(), { target: { value: "R-1" } });
  await refuse(mockPost, record);
}

async function refusedEdit() {
  fireEvent.click(screen.getByTitle("Edit payment"));
  await refuse(mockPatch, () =>
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" })),
  );
}

describe("invoices/[id]: the old duplicate message (W-2937)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPost.mockReset();
    mockPatch.mockReset();
    clearPaymentKeyRegistry();
    seedSession("OPERATOR");
    mockGet.mockResolvedValue({ data: {} });
    renderWithProviders(<InvoiceDetailPage />);
  });
  afterEach(() => seedSession(null));

  it("Record payment: Cancel, refused again, press every button left: one payment", async () => {
    await refusedRecord();
    await cancel();
    await refusedRecord();
    mockPost.mockResolvedValue({ data: { id: "inv-1" } });
    await pressAll();
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(mockPost.mock.calls[2]![1]).toEqual({
      ...mockPost.mock.calls[1]![1],
      recordAnyway: true,
    });
  });

  it("Record payment: a new reference saved, the old message records nothing", async () => {
    await refusedRecord();
    mockPost.mockResolvedValue({ data: { id: "inv-1" } });
    fireEvent.change(reference(), { target: { value: "R-2" } });
    record();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await pressAll();
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it("Edit payment: a newer save is not undone by the old message", async () => {
    await refusedEdit();
    mockPatch.mockResolvedValue({ data: { id: "inv-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await pressAll();
    expect(mockPatch).toHaveBeenCalledTimes(2);
  });

  it("Edit payment: Cancel, refused again, press every button left: one edit", async () => {
    await refusedEdit();
    await cancel();
    await refusedEdit();
    mockPatch.mockResolvedValue({ data: { id: "inv-1" } });
    await pressAll();
    expect(mockPatch).toHaveBeenCalledTimes(3);
  });

  it.each(["Record payment", "Edit payment"])(
    "%s: after Cancel the message's button still sends once",
    async (which) => {
      const mock = which === "Record payment" ? mockPost : mockPatch;
      await (which === "Record payment" ? refusedRecord() : refusedEdit());
      await cancel();
      mock.mockResolvedValue({ data: { id: "inv-1" } });
      const old = messageButtons()[0]!;
      fireEvent.click(old);
      fireEvent.click(old);
      await settle();
      expect(mock).toHaveBeenCalledTimes(2);
    },
  );
});
