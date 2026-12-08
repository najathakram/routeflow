import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { IssuedEditReview } from "./IssuedEditReview";

/**
 * W-1722 PR B: "Make a credit memo for the difference". The screen computes no money: the amount is the server's `excess`.
 * Only the api client and the form's read hooks are mocked; the real create hook and the real memo form run.
 */
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    post: (...a: unknown[]) => mockPost(...a),
    get: jest.fn().mockResolvedValue({ data: {} }),
  },
}));
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush, replace: jest.fn() }) }));
jest.mock("@/lib/api/credit-memos", () => ({
  useCreditMemoQuote: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateCreditMemo: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inline-returns", () => ({
  useInlineReturnQuote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNote: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({ useOrder: () => ({ data: undefined }) }));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [] } }),
  useCustomer: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/invoices", () => ({
  invalidateInvoiceMoney: jest.fn(),
  useInvoices: () => ({ data: { data: [] } }),
  useInvoiceSettings: () => ({ data: { creditAutoApplyOnSend: false } }),
  useInvoice: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/products", () => ({ useProducts: () => ({ data: { data: [] } }) }));
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useHasAddon: () => false,
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));

const REDUCTIONS = [
  {
    sourceLineId: "l1",
    productId: "p1",
    description: "Acme widget",
    qty: 24,
    boxes: 2,
    pieces: 0,
    unitsPerBox: 12,
  },
  {
    sourceLineId: "l2",
    productId: "p2",
    description: "Acme bolt",
    qty: 3,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
  },
];
const preview = (extra: Record<string, unknown> = {}) =>
  ({
    route: "credit_note",
    orderId: null,
    periodKey: null,
    stockOwner: "none",
    statusBefore: "PAID",
    statusAfter: "PAID",
    totalBefore: 100,
    totalAfter: 80,
    paid: 100,
    balanceAfter: null,
    excess: 12.345,
    reductionLines: REDUCTIONS,
    resyncs: { commission: false, ledger: false },
    stockEffect: [],
    ...extra,
  }) as any;
const MEMO = {
  customer: { id: "cust-1", businessName: "Acme" },
  invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: null, status: "PAID" },
};
const show = (p: any, creditMemo: any = MEMO) =>
  renderWithProviders(
    <IssuedEditReview
      preview={p}
      saving={false}
      onSave={jest.fn()}
      onBack={jest.fn()}
      creditMemo={creditMemo ?? undefined}
    />,
  );
const BUTTON = /make a credit memo for the difference/i;

beforeEach(() => {
  jest.clearAllMocks();
  mockPost.mockResolvedValue({
    data: { id: "cn-1", creditNoteNumber: "CN-1", customerId: "cust-1", invoiceId: "inv-1" },
  });
});

async function openAndGive(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: BUTTON }));
  await user.click(screen.getByRole("button", { name: "Continue" }));
  await user.click(screen.getByRole("button", { name: "Give credit" }));
}

describe("W-1722 PR B: the credit memo button", () => {
  it("shows the button on a credit_note preview and opens the amount form on the server's excess", async () => {
    show(preview());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: BUTTON }));
    expect((screen.getByPlaceholderText("0.00") as HTMLInputElement).value).toBe("12.345");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Give credit" }));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][0]).toBe("/credit-notes");
    expect(mockPost.mock.calls[0][1].amount).toBe(12.345); // === preview.excess, unrounded by the screen
    expect(mockPost.mock.calls[0][1].invoiceId).toBe("inv-1");
  });

  it("a retry after a refusal sends the SAME Idempotency-Key as the first confirm", async () => {
    mockPost.mockRejectedValueOnce(new Error("network"));
    show(preview());
    const user = userEvent.setup();
    await openAndGive(user);
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Give credit" }));
    expect(mockPost).toHaveBeenCalledTimes(2);
    const k1 = mockPost.mock.calls[0][2]?.headers?.["Idempotency-Key"];
    const k2 = mockPost.mock.calls[1][2]?.headers?.["Idempotency-Key"];
    expect(typeof k1).toBe("string");
    expect(k1.length).toBeGreaterThan(8);
    expect(k2).toBe(k1);
  });

  it("the memo text names each reduction line: boxed in boxes, a no-pack line in pieces", async () => {
    show(preview());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: BUTTON }));
    const why = (screen.getByPlaceholderText("Reason for credit…") as HTMLTextAreaElement).value;
    expect(why).toMatch(/Acme widget/);
    expect(why).toMatch(/2 boxes/);
    expect(why).toMatch(/Acme bolt: 3 pieces/);
    expect(why).not.toMatch(/3 boxes/);
  });

  it("on success the router goes to the invoice page", async () => {
    show(preview());
    const user = userEvent.setup();
    await openAndGive(user);
    await user.click(await screen.findByRole("button", { name: "Done" }));
    expect(mockPush).toHaveBeenCalledWith("/invoices/inv-1");
  });

  it("an in_place preview shows no button", () => {
    show(preview({ route: "in_place", excess: 0 }));
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });

  it("no button without the invoice binding the page passes", () => {
    show(preview(), null);
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });
});
