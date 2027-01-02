import * as React from "react";
import userEvent from "@testing-library/user-event";
import { cleanup, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { CreditBackButton } from "../_components/CreditBackButton";
import { readCreditBack } from "@/lib/credit-back";
import EditInvoicePage from "./page";

/**
 * W-2604: after saving a sent sale the toast offers "Undo" only when a normal save of the earlier content gives back the
 * exact figures and stock; pressing it sends that save once.
 */
let mockInvoice: Record<string, unknown>;
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const toast = jest.fn();
const push = jest.fn();
const post = jest.fn();
const patch = jest.fn();
const invalidate = jest.fn();
let mockMayRefund = false;
let mockAdvances: unknown[] = [];

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push, replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({
    data: mockInvoice,
    isLoading: false,
    isError: false,
    refetch: async () => ({ data: mockInvoice, isError: false }),
  }),
  useUpdateInvoice: () => ({ mutate: updateMutate, isPending: false }),
  useVoidSale: () => ({ mutateAsync: jest.fn(), isPending: false }),
  invalidateInvoiceMoney: (...args: unknown[]) => invalidate(...args),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({ mutate: previewMutate, isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
  useCustomerAdvancePayments: () => ({
    data: mockAdvances,
    isFetchedAfterMount: true,
    refetch: jest.fn(),
  }),
}));
jest.mock("@/lib/api/refunds", () => ({
  useMayRefundMoney: () => mockMayRefund,
  useRefundSheetState: () => [null, jest.fn(), jest.fn()],
}));
jest.mock("@/components/refunds/RefundCreditSheet", () => ({ RefundCreditSheet: () => null }));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(),
    post: (...args: unknown[]) => post(...args),
    patch: (...args: unknown[]) => patch(...args),
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const line = {
  id: "li-1",
  orderItemId: "oi-1",
  productId: "p-gum",
  description: "Gum",
  qty: 4,
  unitPrice: 10,
  taxRate: 0.1,
  discount: 0,
};
const mint = { ...line, id: "li-2", orderItemId: "oi-2", productId: "p-mint", description: "Mint" };
const invoice = (items: unknown[] = [line]) => ({
  id: "inv-1",
  invoiceNumber: "INV-x",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme" },
  orderId: "o1",
  order: { status: "DELIVERED" },
  status: "SENT",
  issueDate: "2026-09-20T00:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  issuedEditOn: true,
  editAction: "EDIT",
  items,
  payments: [],
});
const SAVED_AT = "2026-12-03T00:00:00.000Z";
const saved = (items: unknown[]) => ({ ...invoice(items), updatedAt: SAVED_AT });

const answer = (total: number, pieces: number, extra: object = {}) => ({
  route: "in_place",
  wouldRefuse: null,
  retryable: false,
  statusAfter: "SENT",
  totalAfter: total,
  balanceAfter: total,
  stock: [{ productId: "p-gum", pieces }],
  ...extra,
});
/** A preview from `before` dollars to `total`, moving `pieces` of gum. */
const preview = (
  before: number,
  total: number,
  pieces: number,
  cuts: unknown[] = [],
  extra: object = {},
) => ({
  route: "in_place",
  statusBefore: "SENT",
  statusAfter: "SENT",
  wouldRefuse: null,
  refusal: null,
  creditedBefore: 0,
  stockOwner: "order",
  stockEffect: [],
  resyncs: {},
  totalBefore: before,
  totalAfter: total,
  taxBefore: 4,
  taxAfter: 5,
  taxDifference: 1,
  paid: 0,
  balanceAfter: total,
  excess: 0,
  saleEdit: {
    shippedCuts: cuts,
    byAnswer: { KEPT: answer(total, pieces, extra), CAME_BACK: answer(total, pieces, extra) },
  },
});
const cut = (qtyBefore: number, qtyAfter: number) => ({
  orderItemId: "oi-1",
  description: "Gum",
  delivered: qtyBefore,
  qtyBefore,
  qtyAfter,
});

const checks = (p: unknown) => previewMutate.mockImplementation((_d, o) => o.onSuccess(p));
const saves = (reply: unknown) => updateMutate.mockImplementation((_d, o) => o.onSuccess(reply));
/** What the server answers the Undo's own check. */
const undoCheck = (p: unknown) => post.mockResolvedValue({ data: p });
const press = async (qty: string) => {
  const user = userEvent.setup();
  const [field] = screen.getAllByLabelText("Qty");
  await user.clear(field);
  await user.type(field, qty);
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  return user;
};
const lastToast = () => toast.mock.calls.at(-1)?.[0];
const saveToast = async () => {
  await waitFor(() => expect(toast).toHaveBeenCalled());
  return lastToast();
};
const undo = async () => {
  const t = await saveToast();
  expect(t.action?.label).toBe("Undo");
  t.action.onClick();
  return t;
};

beforeEach(() => {
  [updateMutate, previewMutate, toast, push, post, patch, invalidate].forEach((m) => m.mockReset());
  mockInvoice = invoice();
  mockMayRefund = false;
  mockAdvances = [];
  sessionStorage.clear();
  patch.mockResolvedValue({ data: {} });
});

describe("W-2604 Undo after saving a sent sale", () => {
  /** 4 to 6, saved; the undo's check gives back the figures and the stock. */
  const raise = (reply: unknown = saved([{ ...line, qty: 6 }])) => {
    checks(preview(44, 66, -2));
    saves(reply);
    undoCheck(preview(66, 44, 2, [cut(6, 4)]));
    renderWithProviders(<EditInvoicePage />);
    return press("6");
  };

  it("offers Undo on a plain raise; pressing it saves the old quantity against the saved invoice", async () => {
    await raise();
    const t = await undo();
    expect(t.description).toBe("Saved. 2 pieces left stock.");
    expect(t.duration).toBe(10_000);
    await waitFor(() =>
      expect(lastToast()).toMatchObject({ title: "Change undone.", variant: "success" }),
    );
    expect(patch).toHaveBeenCalledTimes(1);
    const [url, body] = patch.mock.calls[0];
    expect(url).toBe("/invoices/inv-1");
    expect(body).toMatchObject({
      expectedUpdatedAt: SAVED_AT,
      items: [{ id: "li-1", qty: 4, unitPrice: 10 }],
      shippedLines: [{ orderItemId: "oi-1", answer: "CAME_BACK" }],
    });
    expect(body).not.toHaveProperty("id");
    expect(post.mock.calls[0][1]).not.toHaveProperty("id");
    expect(body).not.toHaveProperty("revisionReason");
    expect(body).not.toHaveProperty("acceptLineTotal");
    // the check asked about the same body, without answers
    expect(post.mock.calls[0][0]).toBe("/invoices/inv-1/edit-preview");
    expect(post.mock.calls[0][1]).not.toHaveProperty("shippedLines");
    expect(invalidate).toHaveBeenCalledWith(expect.anything(), "inv-1");
  });

  it("W-3965: the same price typed again: Undo takes that back too, on that line alone", async () => {
    mockInvoice = invoice([line, mint]);
    checks(preview(88, 110, -2));
    saves(
      saved([
        { ...line, id: "li-9", qty: 6 },
        { ...mint, id: "li-8" },
      ]),
    );
    undoCheck(preview(110, 88, 2, [cut(6, 4)]));
    renderWithProviders(<EditInvoicePage />);
    const [price] = screen.getAllByLabelText(/price/i);
    fireEvent.change(price!, { target: { value: "11" } });
    fireEvent.change(price!, { target: { value: "10" } });
    await press("6");
    const marks = (body: any) => body.items.map((i: any) => i.priceTyped);
    await waitFor(() => expect(updateMutate).toHaveBeenCalled());
    expect(marks(updateMutate.mock.calls[0][0])).toEqual([true, undefined]);
    await undo();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1].items[0]).toMatchObject({ id: "li-9", qty: 4, unitPrice: 10 });
    expect(marks(patch.mock.calls[0][1])).toEqual([false, undefined]);
  });

  it("W-3164: 5.00 off the line: Undo sends the 0 it was", async () => {
    checks(preview(44, 38.5, 0, [], { stock: [] }));
    saves(saved([{ ...line, discount: 5, lineDiscount: 5 }]));
    undoCheck(preview(38.5, 44, 0, [], { stock: [] }));
    renderWithProviders(<EditInvoicePage />);
    fireEvent.change(screen.getByLabelText("Disc. $"), { target: { value: "5" } });
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    await undo();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(updateMutate.mock.calls[0][0].items[0].discount).toBe(5);
    expect(patch.mock.calls[0][1].items[0].discount).toBe(0);
  });

  const net15 = () => ({
    ...invoice(),
    issueDate: "2026-09-20T00:00:00.000Z",
    paymentTermsLabel: "Net 15",
    dueDate: "2026-10-05T00:00:00.000Z",
  });
  const moveDate = async () => {
    renderWithProviders(<EditInvoicePage />);
    fireEvent.change(screen.getByLabelText("Issue date"), { target: { value: "2026-09-10" } });
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
  };

  it("W-3148: Undo of a moved date sends the old date, due date and term", async () => {
    mockInvoice = net15();
    checks(preview(44, 44, 0, [], { stock: [] }));
    saves({
      ...mockInvoice,
      updatedAt: SAVED_AT,
      issueDate: "2026-09-10T00:00:00.000Z",
      dueDate: "2026-09-25T00:00:00.000Z",
    });
    undoCheck(preview(44, 44, 0, [], { stock: [] }));
    await moveDate();
    (await saveToast()).action.onClick();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1]).toMatchObject({
      issueDate: "2026-09-20",
      dueDate: "2026-10-05",
      paymentTermsLabel: "Net 15",
    });
  });

  it("W-3148: What changes shows the moved dates", async () => {
    mockInvoice = net15();
    const late = preview(44, 44, 0, [], { stock: [], statusAfter: "OVERDUE" });
    checks({ ...late, statusAfter: "OVERDUE" });
    await moveDate();
    expect(screen.getByText("Sep 20, 2026 → Sep 10, 2026")).toBeInTheDocument();
    expect(screen.getByText("Oct 5, 2026 → Sep 25, 2026")).toBeInTheDocument();
  });

  it("W-2739: the message carries the id the edit page closes it by", async () => {
    await raise();
    expect((await undo()).id).toBe("invoice-save-undo");
  });

  it("W-2739: an edit opened before the Undo is ready: the save is still told, without Undo", async () => {
    checks(preview(44, 66, -2));
    saves(saved([{ ...line, qty: 6 }]));
    let ready = (_: unknown) => {};
    post.mockReturnValue(new Promise((done) => (ready = done)));
    const first = renderWithProviders(<EditInvoicePage />);
    await press("6");
    first.unmount();
    renderWithProviders(<EditInvoicePage />);
    ready({ data: preview(66, 44, 2, [cut(6, 4)]) });
    const t = await saveToast();
    expect(t.title).toBe("Invoice updated. The order changed too.");
    expect(t.action).toBeUndefined();
  });

  it("presses once: a second click sends nothing", async () => {
    await raise();
    const t = await undo();
    t.action.onClick();
    await waitFor(() => expect(lastToast().title).toBe("Change undone."));
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("a quiet save with no answer: it can't tell, and there is no Undo", async () => {
    checks(preview(44, 66, -2));
    updateMutate.mockImplementation((_d, o) => o.onError(new Error("Network Error")));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(await screen.findByText(/couldn't tell if this was saved/i)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("goes to the invoice without waiting for the check", async () => {
    checks(preview(44, 66, -2));
    saves(saved([{ ...line, qty: 6 }]));
    post.mockReturnValue(new Promise(() => undefined));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(push).toHaveBeenCalledWith("/invoices/inv-1?saved=issued");
  });

  it("rows written again with new ids: the undo sends the new ids", async () => {
    await raise(saved([{ ...line, id: "li-9", qty: 6 }]));
    await undo();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1].items).toEqual([expect.objectContaining({ id: "li-9", qty: 4 })]);
  });

  it("a press refused as stale says so, once", async () => {
    patch.mockRejectedValue({ response: { status: 409, data: { code: "INVOICE_STALE" } } });
    await raise();
    await undo();
    await waitFor(() =>
      expect(lastToast()).toMatchObject({
        title: "Couldn't undo. Open the invoice to see it as it is now.",
        variant: "error",
        action: { label: "Open invoice" },
      }),
    );
    lastToast().action.onClick();
    expect(push).toHaveBeenLastCalledWith("/invoices/inv-1");
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("a press with no reply does not claim either way", async () => {
    patch.mockRejectedValue(new Error("Network Error"));
    await raise();
    await undo();
    await waitFor(() =>
      expect(lastToast().title).toBe("We couldn't tell if this was undone. Open the invoice."),
    );
  });

  const noUndo = async () => {
    const t = await saveToast();
    expect(t.title).toBe("Invoice updated. The order changed too.");
    expect(t.action).toBeUndefined();
    expect(patch).not.toHaveBeenCalled();
  };

  it.each([
    ["stock differs by one piece", preview(66, 44, 1)],
    ["the total would not come back", preview(66, 45, 2)],
    ["it would refuse", preview(66, 44, 2, [], { wouldRefuse: "ORDER_EDIT_BELOW_CREDIT" })],
    ["it would make credit", preview(66, 44, 2, [], { creditCreated: 5 })],
    ["it would use the customer's credit", preview(66, 44, 2, [], { creditUsed: 5 })],
    ["it would give applied credit back", preview(66, 44, 2, [], { creditReturned: 5 })],
    ["it would spend a credit memo", preview(66, 44, 2, [], { memoUsed: 5 })],
    ["it could not tell", preview(66, 44, 2, [], { retryable: true })],
    ["a payment landed", preview(66, 44, 2, [], { balanceAfter: 24 })],
    ["the status would differ", preview(66, 44, 2, [], { statusAfter: "OVERDUE" })],
    ["the switch is off", { ...preview(66, 44, 2), saleEdit: undefined }],
  ])("no Undo when %s", async (_why, p) => {
    checks(preview(44, 66, -2));
    saves(saved([{ ...line, qty: 6 }]));
    undoCheck(p);
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    await noUndo();
  });

  it("no Undo when the save moved the order back to Pending", async () => {
    checks(preview(44, 66, -2));
    saves({ ...saved([{ ...line, qty: 6 }]), order: { status: "PENDING" } });
    undoCheck(preview(66, 44, 2, [cut(6, 4)]));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    await noUndo();
    expect(post).not.toHaveBeenCalled();
  });

  it("no Undo when a colleague confirmed a Pending order and the save put it back", async () => {
    // The page was opened on Pending; the server, seeing Confirmed, saved and answered Pending again.
    const order = { status: "PENDING" };
    mockInvoice = { ...invoice(), order };
    checks(preview(44, 66, -2));
    saves({ ...saved([{ ...line, qty: 6 }]), order });
    undoCheck(preview(66, 44, 2, [cut(6, 4)]));
    renderWithProviders(<EditInvoicePage />);
    const user = await press("6");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await noUndo();
    expect(post).not.toHaveBeenCalled();
  });

  it("a part-paid sale that moves no credit can be undone: the check gives the old balance", async () => {
    checks({ ...preview(44, 66, -2, [], { balanceAfter: 46 }), paid: 20, balanceAfter: 46 });
    saves(saved([{ ...line, qty: 6 }]));
    undoCheck(preview(66, 44, 2, [cut(6, 4)], { balanceAfter: 24 }));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    await undo();
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  });

  /** The line as opened, and the row the server's save gave back with another price. */
  const repriced = async (
    opened: { unitPrice?: number; priceType?: string; overrideReason?: string },
    row: object,
  ) => {
    mockInvoice = invoice([{ ...line, ...opened }]);
    // 6 at the opened price, plus 10% tax: the footer's figure, so the save goes straight through
    const { unitPrice } = { ...line, ...opened };
    checks(preview(44, Math.round(unitPrice * 660) / 100, -2));
    saves(saved([{ ...line, qty: 6, ...row }]));
    undoCheck(preview(66, 44, 2, [cut(6, 4)]));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
  };
  const std = { priceType: "STANDARD" };
  const typed = { unitPrice: 9, priceType: "DISCOUNTED", originalPrice: 10 };

  it.each([
    ["the list price is no longer what it sold at", std, { ...typed, originalPrice: 12 }],
    ["a promo price", { unitPrice: 8, priceType: "PROMO" }, typed],
    [
      "a hand-set price with a reason",
      { unitPrice: 8, priceType: "DISCOUNTED", overrideReason: "loyal" },
      { ...typed, overrideReason: "damaged" },
    ],
    ["a special price", { priceType: "SPECIAL" }, { ...typed, originalPrice: 12 }],
    ["the new price carries a reason", std, { ...typed, overrideReason: "damaged" }],
    ["the line's price kind is unknown", {}, typed],
  ])("no Undo when the price moved and %s", async (_why, opened, row) => {
    await repriced(opened, row);
    await noUndo();
    expect(post).not.toHaveBeenCalled();
  });

  it("a plain typo at the standard price can be undone", async () => {
    await repriced(std, typed);
    await undo();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1].items[0]).toMatchObject({ qty: 4, unitPrice: 10 });
  });

  it("no Undo when the check fails", async () => {
    checks(preview(44, 66, -2));
    saves(saved([{ ...line, qty: 6 }]));
    post.mockRejectedValue(new Error("Network Error"));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    await noUndo();
  });

  it("no Undo when the save created credit, and nothing is asked", async () => {
    checks(preview(44, 66, -2, [], { creditCreated: 3 }));
    saves(saved([{ ...line, qty: 6 }]));
    renderWithProviders(<EditInvoicePage />);
    const user = await press("6");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await noUndo();
    expect(post).not.toHaveBeenCalled();
  });

  it.each(["creditUsed", "creditReturned", "memoUsed"])(
    "no Undo when the check says the save moves credit (%s), and nothing is asked",
    async (field) => {
      checks(preview(44, 66, -2, [], { [field]: 3 }));
      saves(saved([{ ...line, qty: 6 }]));
      undoCheck(preview(66, 44, 2, [cut(6, 4)]));
      renderWithProviders(<EditInvoicePage />);
      const user = await press("6");
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      await noUndo();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it("no Undo when the save's own answer says credit moved, though the check saw none", async () => {
    checks(preview(44, 66, -2));
    saves({
      ...saved([{ ...line, qty: 6 }]),
      invoicesRestated: [{ invoiceId: "inv-1", creditUsed: 5 }],
    });
    undoCheck(preview(66, 44, 2, [cut(6, 4)]));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    await noUndo();
    expect(post).not.toHaveBeenCalled();
  });

  it("W-3599: no Undo when the save says credit moved on the sale's other invoice, though the check saw none", async () => {
    checks(preview(44, 66, -2));
    saves({ ...saved([{ ...line, qty: 6 }]), creditMoved: true });
    undoCheck(preview(66, 44, 2, [cut(6, 4)]));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    await noUndo();
    expect(post).not.toHaveBeenCalled();
  });

  /** A save that turns $3 of the money paid on this invoice into credit. */
  const saveMakingCredit = async () => {
    checks(preview(44, 22, 2, [], { creditCreated: 3 }));
    saves({
      ...saved([{ ...line, qty: 2 }]),
      invoicesRestated: [{ invoiceId: "inv-1", creditCreated: 3 }],
    });
    const page = renderWithProviders(<EditInvoicePage />);
    const user = await press("2");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    return page;
  };

  it("with give credit back: that save offers no Undo, and its invoice page offers Give back", async () => {
    mockMayRefund = true;
    mockAdvances = [{ id: "adv-old", amount: 9, balance: 9, sourcePaymentId: "pay-1" }];
    const page = await saveMakingCredit();
    await noUndo();
    expect(post).not.toHaveBeenCalled();
    page.unmount();
    mockAdvances = [
      ...mockAdvances,
      { id: "adv-new", amount: 3, balance: 3, sourcePaymentId: "pay-1" },
    ];
    renderWithProviders(
      <CreditBackButton invoice={{ id: "inv-1", customerId: "c1", payments: [{ id: "pay-1" }] }} />,
    );
    expect(screen.getByRole("button", { name: "Give back $3.00" })).toBeInTheDocument();
  });

  it("with give credit back: an older Undo pressed after it carries the older stamp, and is refused", async () => {
    mockMayRefund = true;
    mockAdvances = [{ id: "adv-old", amount: 9, balance: 9, sourcePaymentId: "pay-1" }];
    await raise();
    const older = await saveToast();
    cleanup();
    toast.mockClear();
    await saveMakingCredit();
    patch.mockRejectedValue({ response: { status: 409, data: { code: "INVOICE_STALE" } } });
    older.action.onClick();
    await waitFor(() =>
      expect(lastToast().title).toBe("Couldn't undo. Open the invoice to see it as it is now."),
    );
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch.mock.calls[0][1].expectedUpdatedAt).toBe(SAVED_AT);
    expect(readCreditBack("inv-1")).toMatchObject({ amount: 3 }); // the refused Undo leaves it
  });

  it("an Undo save forgets an earlier give-back figure, as every save does", async () => {
    await raise();
    await saveToast();
    sessionStorage.setItem(
      "rf:credit-back:inv-1",
      JSON.stringify({ customerId: "c1", before: [], amount: 3 }),
    );
    lastToast().action.onClick();
    await waitFor(() => expect(readCreditBack("inv-1")).toBeNull());
  });

  it("a lost reply to Undo forgets the give-back figure too", async () => {
    await raise();
    const saved = await saveToast();
    sessionStorage.setItem(
      "rf:credit-back:inv-1",
      JSON.stringify({ customerId: "c1", before: [], amount: 3 }),
    );
    patch.mockRejectedValue(new Error("Network Error"));
    saved.action.onClick();
    await waitFor(() => expect(readCreditBack("inv-1")).toBeNull());
  });

  it("no Undo when a line was removed", async () => {
    mockInvoice = invoice([line, mint]);
    checks(preview(88, 44, 4));
    saves(saved([line]));
    undoCheck(preview(44, 88, -4));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getAllByRole("button", { name: "Remove line" })[1]);
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await noUndo();
    expect(post).not.toHaveBeenCalled();
  });

  /** 4 down to 2 on a delivered line: the review asks about the shelf. */
  const lower = async (shelf: RegExp) => {
    checks(preview(44, 22, 2, [cut(4, 2)]));
    saves(saved([{ ...line, qty: 2 }]));
    undoCheck(preview(22, 44, -2));
    renderWithProviders(<EditInvoicePage />);
    const user = await press("2");
    await user.click(screen.getByRole("radio", { name: shelf }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
  };

  it("a lower answered Back on the shelf can be undone", async () => {
    await lower(/^back on the shelf/i);
    await undo();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1].items[0]).toMatchObject({ qty: 4 });
  });

  it("no Undo after Not back on the shelf", async () => {
    await lower(/^not back on the shelf/i);
    await noUndo();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("W-2854: Undo after a reason-only save", () => {
  it("sends the old reason back", async () => {
    const old = { ...line, priceType: "MANUAL", overrideReason: "price match" };
    mockInvoice = invoice([old]);
    checks(preview(44, 44, 0));
    saves(saved([{ ...old, overrideReason: "dented cans" }]));
    undoCheck(preview(44, 44, 0));
    const user = userEvent.setup();
    renderWithProviders(<EditInvoicePage />);
    await user.click(screen.getByRole("button", { name: /^Reason: price match/ }));
    const box = screen.getByLabelText(/^Reason, optional/);
    await user.clear(box);
    await user.type(box, "dented cans");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await undo();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1].items[0]).toMatchObject({ overrideReason: "price match" });
  });
});
