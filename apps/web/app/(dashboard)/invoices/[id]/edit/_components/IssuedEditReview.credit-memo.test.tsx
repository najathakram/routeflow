import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { INVOICE_LOCKED_BY_CREDIT } from "@/lib/invoice-edit-refusal-copy";
import { IssuedEditReview } from "./IssuedEditReview";

/**
 * W-1722 PR B: "Make a credit memo for the difference". The screen computes no money: the amount is the server's `excess`.
 * Only the api client and the form's read hooks are mocked; the real create hook and the real memo form run.
 */
const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    post: (...a: unknown[]) => mockPost(...a),
    get: (...a: unknown[]) => mockGet(...a),
  },
}));
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush, replace: jest.fn() }) }));
jest.mock("@/lib/api/credit-memos", () => ({
  ...jest.requireActual("@/lib/api/credit-memos"),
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
    creditedBefore: 0,
    reductionLines: REDUCTIONS,
    resyncs: { commission: false, ledger: false },
    stockEffect: [],
    ...extra,
  }) as any;
const MEMO = {
  customer: { id: "cust-1", businessName: "Acme" },
  invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: null, status: "PAID" },
  invoiceUpdatedAt: "2026-12-01T10:00:00.000Z",
};
const show = (p: any, creditMemo: any = MEMO) =>
  renderWithProviders(
    <IssuedEditReview
      body={{ id: "inv-1", items: [] }}
      preview={p}
      saving={false}
      onSave={jest.fn()}
      onBack={jest.fn()}
      creditMemo={creditMemo ?? undefined}
    />,
  );
// Each toast is one li in the viewport (the radix title is announced twice, so text queries over-count).
const toastTitles = () =>
  Array.from(document.querySelectorAll("li[data-state]"))
    .map((li) => li.textContent ?? "")
    .filter((t) => /^Credit memo CN-[0-9]+ created/.test(t));
const memoLine = () =>
  screen.queryAllByText("Credit memo CN-1 created").find((e) => e.tagName === "P");
const BUTTON = /make a credit memo for the difference/i;

beforeEach(() => {
  jest.clearAllMocks();
  mockGet.mockResolvedValue({ data: {} });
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
    expect(why).toMatch(/Acme widget 2 boxes/);
    expect(why).toMatch(/Acme bolt 3 pcs/);
    expect(why).not.toMatch(/3 boxes/);
  });

  // W-1722 landing: the lock is the server's answer after the create (the invoice read), never inferred from the memo.
  const LOCKED = { data: { editAction: null, editBlocked: { reason: "CREDIT" } } };
  const EDITABLE = { data: { editAction: "EDIT", editBlocked: null } };

  it("landing: the server says the invoice is now locked for credit: one toast with the whole-lock sentence, then the invoice", async () => {
    mockGet.mockResolvedValue(LOCKED);
    show(preview());
    const user = userEvent.setup();
    await openAndGive(user);
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/invoices/inv-1"));
    expect(mockGet.mock.calls[0][0]).toBe("/invoices/inv-1");
    await waitFor(() => expect(toastTitles()).toHaveLength(1));
    expect(screen.getByText(INVOICE_LOCKED_BY_CREDIT)).toBeTruthy();
  });

  it("landing: a second click on Give credit while the invoice re-read is out shows no second toast", async () => {
    let release!: (v: unknown) => void;
    mockGet.mockReturnValue(new Promise((r) => (release = r)));
    show(preview());
    const user = userEvent.setup();
    await openAndGive(user);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    const give = screen.getByRole("button", { name: "Give credit" });
    expect((give as HTMLButtonElement).disabled).toBe(true);
    await user.click(give);
    release(LOCKED);
    await waitFor(() => expect(toastTitles()).toHaveLength(1));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it("landing: a memo on this invoice that cites lines leaves it editable: plain toast, no lock sentence, no push, Done closes", async () => {
    mockGet.mockResolvedValue(EDITABLE);
    show(preview());
    const user = userEvent.setup();
    await openAndGive(user);
    await waitFor(() => expect(toastTitles()).toHaveLength(1));
    expect(screen.queryByText(INVOICE_LOCKED_BY_CREDIT)).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("landing: a memo saved for another invoice or none stays on the edit page: plain toast, Done closes", async () => {
    mockPost.mockResolvedValue({
      data: { id: "cn-2", creditNoteNumber: "CN-2", customerId: "cust-1", invoiceId: null },
    });
    mockGet.mockResolvedValue(EDITABLE); // the server's answer for THIS invoice: not locked
    show(preview());
    const user = userEvent.setup();
    await openAndGive(user);
    await waitFor(() => expect(toastTitles()).toHaveLength(1));
    expect(screen.queryByText(INVOICE_LOCKED_BY_CREDIT)).toBeNull();
    const done = screen.queryByRole("button", { name: "Done" });
    if (done) await user.click(done);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockPush).not.toHaveBeenCalled();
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

describe("W-1722 fix round: one memo per review, capped, version-checked", () => {
  const typeAmount = async (user: ReturnType<typeof userEvent.setup>, v: string) => {
    const f = screen.getByPlaceholderText("0.00");
    await user.clear(f);
    await user.type(f, v);
  };

  it("after a memo is made, closing the form leaves a plain line and no button, so no second memo can be given", async () => {
    show(preview());
    const user = userEvent.setup();
    await openAndGive(user);
    await screen.findByRole("button", { name: "Done" });
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(memoLine()).toBeTruthy();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it("a failed try that is closed and reopened keeps ONE key for this difference", async () => {
    mockPost.mockRejectedValueOnce(new Error("network"));
    show(preview());
    const user = userEvent.setup();
    await openAndGive(user);
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Close" }));
    await openAndGive(user);
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      mockPost.mock.calls[0][2].headers["Idempotency-Key"],
    );
  });

  it("an amount above the server's excess is refused on screen and nothing is posted; the excess itself goes through", async () => {
    show(preview({ excess: 20 }));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: BUTTON }));
    await typeAmount(user, "50");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByText(/most you can credit/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Give credit" })).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
    await typeAmount(user, "20");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.queryByText(/most you can credit/i)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Give credit" }));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].amount).toBe(20);
  });

  it("the create carries the invoice version the review was opened on", async () => {
    show(preview());
    await openAndGive(userEvent.setup());
    expect(mockPost.mock.calls[0][1].expectedInvoiceUpdatedAt).toBe("2026-12-01T10:00:00.000Z");
  });

  it("a stale-version reply shows a plain line, makes no memo and no done screen", async () => {
    mockPost.mockRejectedValueOnce({ response: { status: 409, data: { code: "INVOICE_STALE" } } });
    show(preview());
    const user = userEvent.setup();
    await openAndGive(user);
    expect(await screen.findByText(/changed after you opened/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(screen.queryByText(/created/i)).toBeNull();
    expect(screen.queryByText("Credit memo CN-1 created")).toBeNull();
  });
});

describe("W-1884: the screen cap and the server bound travel together", () => {
  const typeAmount = async (user: ReturnType<typeof userEvent.setup>, v: string) => {
    const f = screen.getByPlaceholderText("0.00");
    await user.clear(f);
    await user.type(f, v);
  };

  it("the create carries excessOverTotal = the total the review showed, beside the capped amount", async () => {
    show(preview({ excess: 20, totalAfter: 80 }));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: BUTTON }));
    await typeAmount(user, "50");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByText(/most you can credit/i)).toBeTruthy(); // the cap is on screen
    await typeAmount(user, "20");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Give credit" }));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].amount).toBe(20);
    expect(mockPost.mock.calls[0][1].excessOverTotal).toBe(80);
  });

  it("moving 'For invoice' off this invoice lifts the cap AND the bound together: nothing capped without the field", async () => {
    show(preview({ excess: 20, totalAfter: 80 }));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: BUTTON }));
    await user.selectOptions(screen.getByLabelText("For invoice"), "");
    await typeAmount(user, "50");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.queryByText(/most you can credit/i)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Give credit" }));
    expect(mockPost.mock.calls[0][1].amount).toBe(50);
    expect(mockPost.mock.calls[0][1].invoiceId).toBeUndefined();
    expect(mockPost.mock.calls[0][1].excessOverTotal).toBeUndefined();
  });

  it("the server's 400 excessBound reads 'Already credited, X left' in the form", async () => {
    mockPost.mockRejectedValueOnce({
      response: {
        status: 400,
        data: { code: "CREDIT_NOTE_OVER_HEADROOM", excessBound: true, remaining: 5 },
      },
    });
    show(preview({ excess: 20 }));
    const user = userEvent.setup();
    await openAndGive(user);
    expect(await screen.findByText("Already credited, $5.00 left")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  });

  it("room 0 with an earlier memo: one sentence names the earlier credit and there is no button", () => {
    show(preview({ excess: 0, creditedBefore: 30 }));
    expect(
      screen.getByText(
        "Earlier credit memos from this invoice: $30.00. Nothing more can be credited here.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/credited for the difference/i)).toBeNull();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });

  it("room 0 and nothing credited before says no earlier-credit sentence", () => {
    show(preview({ excess: 0, creditedBefore: 0 }));
    expect(screen.queryByText(/earlier credit memos/i)).toBeNull();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });

  it("paid that includes applied credit or an advance: one sentence says take it back off the invoice", () => {
    show(preview({ excess: 0 }), { ...MEMO, nonCashPaid: 40 });
    expect(
      screen.getByText(
        "$40.00 of what was paid is credit or an advance applied to this invoice. Take that back off the invoice instead of making a memo for it.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });

  it("all cash paid says nothing about applied credit", () => {
    show(preview(), { ...MEMO, nonCashPaid: 0 });
    expect(screen.queryByText(/applied to this invoice/i)).toBeNull();
    expect(screen.getByRole("button", { name: BUTTON })).toBeTruthy();
  });

  it("the money sentence with an earlier memo names it, and its figures sum to the server's excess", () => {
    // paid 100, new total 70, earlier memo 20: the server's excess is 100 - 20 - 70 = 10
    show(preview({ paid: 100, totalAfter: 70, creditedBefore: 20, excess: 10 }));
    const line = screen.getByTestId("credit-memo-sums").textContent!;
    expect(line).toBe(
      "Paid $100.00. New total $70.00. Earlier credit memos $20.00. You can credit up to $10.00.",
    );
    const [paid, total, earlier, excess] = [...line.matchAll(/\$([\d.]+)/g)].map((m) =>
      Number(m[1]),
    );
    expect(Math.round((paid - earlier - total) * 100)).toBe(Math.round(excess * 100));
    expect(line).not.toMatch(/less than that/);
  });

  it("with applied credit or an advance too, the sentence names it so the figures still sum", () => {
    // paid 100 (cash 60 + applied 15), total 70, earlier memo 5: excess = 60 - 5 - 70 would be <0, so use total 40: 60 - 5 - 40 = 15
    show(preview({ paid: 100, totalAfter: 40, creditedBefore: 5, excess: 15 }), {
      ...MEMO,
      nonCashPaid: 40,
    });
    expect(screen.getByTestId("credit-memo-sums").textContent).toBe(
      "Paid $100.00. New total $40.00. Applied credit or advance $40.00. Earlier credit memos $5.00. You can credit up to $15.00.",
    );
  });

  it("with no earlier memo and all cash, the short form stays and still sums", () => {
    show(preview({ paid: 100, totalAfter: 80, creditedBefore: 0, excess: 20 }));
    expect(screen.getByTestId("credit-memo-sums").textContent).toBe(
      "Paid $100.00. The new total $80.00 is $20.00 less than that. Add a credit memo for the difference instead.",
    );
  });

  it("the non-cash sentence shows only at room 0, never beside the button", () => {
    show(preview({ excess: 20, creditedBefore: 0 }), { ...MEMO, nonCashPaid: 40 });
    expect(screen.queryByText(/Take that back off the invoice/i)).toBeNull();
    expect(screen.getByRole("button", { name: BUTTON })).toBeTruthy();
  });

  it("room 0 with an earlier memo AND applied credit: exactly one of the two sentences, the earlier memo", () => {
    show(preview({ excess: 0, creditedBefore: 30 }), { ...MEMO, nonCashPaid: 40 });
    expect(screen.getByText(/Earlier credit memos from this invoice: \$30\.00/)).toBeTruthy();
    expect(screen.queryByText(/Take that back off the invoice/i)).toBeNull();
  });

  it("room 0 shows no 'less than that' sentence", () => {
    show(preview({ excess: 0, creditedBefore: 30 }));
    expect(screen.queryByTestId("credit-memo-sums")).toBeNull();
    expect(screen.queryByText(/less than that/i)).toBeNull();
  });
});

describe("W-1884 r2: a refusal re-runs the preview, so the screen cap is the server's figure again", () => {
  function Rerun({ rerun }: { rerun: () => void }) {
    const [p, setP] = React.useState(preview({ excess: 20, creditedBefore: 0 }));
    return (
      <IssuedEditReview
        body={{ id: "inv-1", items: [] }}
        preview={p}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        creditMemo={MEMO}
        onRerunPreview={() => {
          rerun();
          setP(preview({ excess: 5, creditedBefore: 15, paid: 100, totalAfter: 80 }));
        }}
      />
    );
  }

  it("after 'Already credited, $5.00 left' the preview is re-run and an amount over 5 is stopped on screen", async () => {
    mockPost.mockRejectedValueOnce({
      response: {
        status: 400,
        data: { code: "CREDIT_NOTE_OVER_HEADROOM", excessBound: true, remaining: 5 },
      },
    });
    const rerun = jest.fn();
    renderWithProviders(<Rerun rerun={rerun} />);
    const user = userEvent.setup();
    await openAndGive(user);
    expect(await screen.findByText("Already credited, $5.00 left")).toBeTruthy();
    expect(rerun).toHaveBeenCalledTimes(1);
    const f = screen.getByPlaceholderText("0.00");
    await user.clear(f);
    await user.type(f, "15");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByText("The most you can credit here is $5.00.")).toBeTruthy();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it("a refusal that is not the excess bound does not re-run the preview", async () => {
    mockPost.mockRejectedValueOnce({ response: { status: 409, data: { code: "INVOICE_STALE" } } });
    const rerun = jest.fn();
    renderWithProviders(<Rerun rerun={rerun} />);
    await openAndGive(userEvent.setup());
    await screen.findByText(/changed after you opened/i);
    expect(rerun).not.toHaveBeenCalled();
  });
});

describe("W-1722 fix round 2: the prompt survives Back and Review", () => {
  /** The page's own holder, so the review can unmount (Back) and mount again (Review) without losing the memo state. */
  function Page({ p }: { p: any }) {
    const hold = React.useRef({});
    const [on, setOn] = React.useState(true);
    return on ? (
      <IssuedEditReview
        body={{ id: "inv-1", items: [] }}
        preview={p}
        saving={false}
        onSave={jest.fn()}
        onBack={() => setOn(false)}
        creditMemo={{ ...MEMO, hold: hold.current }}
      />
    ) : (
      <button onClick={() => setOn(true)}>Review</button>
    );
  }

  it("create, close, Back, Review: the button is gone and the line says the memo is made", async () => {
    renderWithProviders(<Page p={preview()} />);
    const user = userEvent.setup();
    await openAndGive(user);
    await screen.findByRole("button", { name: "Done" });
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: /back to editing/i }));
    await user.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
    expect(memoLine()).toBeTruthy();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it("a failed try, Back, Review: the retry reuses the same key", async () => {
    mockPost.mockRejectedValueOnce(new Error("network"));
    renderWithProviders(<Page p={preview()} />);
    const user = userEvent.setup();
    await openAndGive(user);
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: /back to editing/i }));
    await user.click(screen.getByRole("button", { name: "Review" }));
    await openAndGive(user);
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      mockPost.mock.calls[0][2].headers["Idempotency-Key"],
    );
  });
});
