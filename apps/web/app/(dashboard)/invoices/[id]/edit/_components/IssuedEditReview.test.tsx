import * as React from "react";
import userEvent from "@testing-library/user-event";
import { QueryClient, onlineManager } from "@tanstack/react-query";
import { EXCESS_HOLD_VALUES, INVOICE_EDIT_BLOCK_REASONS } from "@routeflow/types";
import { act, renderWithProviders, screen, within } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { CODE_REFUSALS } from "@/lib/invoice-edit-refusal-copy";
import { IssuedEditReview } from "./IssuedEditReview";
import { lineChangesOf, lineWords } from "./line-changes";

const preview = (extra: Record<string, unknown> = {}) =>
  ({
    route: "in_place",
    orderId: null,
    periodKey: null,
    stockOwner: "none",
    statusBefore: "PAID",
    statusAfter: "PARTIAL",
    totalBefore: 100,
    totalAfter: 130,
    subtotalAfter: 120,
    taxBefore: 0,
    taxAfter: 10,
    taxDifference: 10,
    paid: 100,
    balanceAfter: 30,
    excess: 0,
    resyncs: { commission: false, ledger: false },
    stockEffect: [],
    ...extra,
  }) as any;
const BODY = { id: "inv-1", items: [] };
const show = (p: any) =>
  renderWithProviders(
    <IssuedEditReview
      preview={p}
      body={BODY}
      saving={false}
      onSave={jest.fn()}
      onBack={jest.fn()}
    />,
  );

describe("IssuedEditReview figures (IF-2.13)", () => {
  it("shows each label once and the Tax row only when the tax moves", () => {
    show(preview());
    const dl = screen.getByTestId("issued-edit-review").querySelector("dl")!.textContent!;
    expect(dl).toMatch(/Tax\$0\.00 → \$10\.00/);
    expect(dl).not.toMatch(/Paid\s*Paid|New balance\s*New balance/);
  });
  it("no Tax row when taxDifference is 0", () => {
    show(preview({ taxAfter: 0, taxDifference: 0 }));
    expect(screen.queryByText("Tax")).toBeNull();
  });
  it("the stock line branches on stockOwner", () => {
    const eff = [
      {
        productId: "p",
        description: "Gum",
        qtyBefore: 10,
        qtyAfter: 8,
        change: -2,
        applied: false,
      },
    ];
    const { unmount } = show(preview({ stockOwner: "order", stockEffect: eff }));
    expect(screen.getByText(/Stock stays with the order/)).toBeInTheDocument();
    unmount();
    show(preview({ stockOwner: "none", stockEffect: eff }));
    expect(screen.getByText(/doesn't track stock/)).toBeInTheDocument();
  });
});

describe("IssuedEditReview paid cut (W-2600)", () => {
  it("says what becomes customer credit, only when the server says so", () => {
    const { unmount } = show(preview({ creditCreated: 30 }));
    expect(screen.getByTestId("paid-cut-credit")).toHaveTextContent(
      "$30.00 becomes customer credit.",
    );
    unmount();
    show(preview());
    expect(screen.queryByTestId("paid-cut-credit")).toBeNull();
  });

  it("W-3415 says what of the applied credit goes back, beside what is new", () => {
    const { unmount } = show(preview({ creditReturned: 50, creditCreated: 30 }));
    expect(screen.getByTestId("credit-returned")).toHaveTextContent(
      "$50.00 of applied credit goes back to the customer",
    );
    expect(screen.getByTestId("paid-cut-credit")).toBeInTheDocument();
    unmount();
    show(preview());
    expect(screen.queryByTestId("credit-returned")).toBeNull();
  });

  it.each([
    [50, "$50.00 goes on a new invoice. The customer owes $50.00 on it."],
    [0, "$50.00 goes on a new invoice."],
  ])("W-3415 names the second invoice and what is owed on it (%d.00)", (owed, words) => {
    const { unmount } = show(
      preview({
        ...{ totalBefore: 200, totalAfter: 120, paid: 200, balanceAfter: 0, statusAfter: "PAID" },
        ...{ taxAfter: 0, taxDifference: 0, creditCreated: 80 },
        goodsInvoice: { total: 50, owed },
      }),
    );
    expect(screen.getByTestId("goods-invoice").textContent).toBe(words);
    const dl = screen.getByTestId("issued-edit-review").querySelector("dl")!.textContent;
    expect(dl).toBe("Total$200.00 → $120.00Paid$200.00New balance$0.00StatusPaid");
    unmount();
    show(preview({ wouldRefuse: "PAID", goodsInvoice: { total: 50, owed } }));
    expect(screen.queryByTestId("goods-invoice")).toBeNull();
  });

  it("an edit that makes no second invoice names none", () => {
    show(preview());
    expect(screen.queryByText(/new invoice/)).toBeNull();
  });
});

describe("IssuedEditReview optional reason (W-1721)", () => {
  const field = () => screen.getByLabelText(/Why are you changing this/i);
  const save = (p: any = preview()) => {
    const onSave = jest.fn();
    renderWithProviders(
      <IssuedEditReview
        preview={p}
        body={BODY}
        saving={false}
        onSave={onSave}
        onBack={jest.fn()}
      />,
    );
    return onSave;
  };
  it("saves with no reason when the field is left empty", async () => {
    const onSave = save();
    await userEvent.click(screen.getByRole("button", { name: /Save changes/ }));
    expect(onSave).toHaveBeenCalledWith({});
  });
  it("hands the trimmed reason to onSave", async () => {
    const onSave = save();
    await userEvent.type(field(), "  price was wrong ");
    await userEvent.click(screen.getByRole("button", { name: /Save changes/ }));
    expect(onSave).toHaveBeenCalledWith({ revisionReason: "price was wrong" });
  });
  it("is capped at 500 characters and never shown when the edit cannot save in place", () => {
    save();
    expect(field()).toHaveAttribute("maxLength", "500");
    renderWithProviders(
      <IssuedEditReview
        preview={preview({ route: "dated_note" })}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
      />,
    );
    expect(screen.getAllByLabelText(/Why are you changing this/i)).toHaveLength(1);
  });
});

/** IF-1S.4 PR 4b: an invoice-led sale edit that cuts a shipped line asks what happened to the pieces. */
const answerOf = (extra: Record<string, unknown> = {}) => ({
  route: "in_place",
  wouldRefuse: null,
  retryable: false,
  statusAfter: "SENT",
  totalAfter: 80,
  subtotalAfter: 80,
  taxAfter: 0,
  taxDifference: 0,
  balanceAfter: 80,
  stock: [],
  ...extra,
});
const saleEdit = (kept: Record<string, unknown> = {}, back: Record<string, unknown> = {}) => ({
  shippedCuts: [
    { orderItemId: "oi-1", description: "Gum", delivered: 10, qtyBefore: 10, qtyAfter: 8 },
  ],
  byAnswer: {
    KEPT: answerOf(kept),
    CAME_BACK: answerOf({
      totalAfter: 70,
      balanceAfter: 70,
      stock: [{ productId: "p", pieces: 2 }],
      ...back,
    }),
  },
});
const salePreview = (se = saleEdit(), extra: Record<string, unknown> = {}) =>
  preview({
    route: "in_place",
    stockOwner: "order",
    orderId: "o1",
    taxAfter: 0,
    taxDifference: 0,
    saleEdit: se,
    ...extra,
  });
const MEMO = {
  customer: { id: "c1", businessName: "acme" },
  invoice: { id: "inv-1", invoiceNumber: "INV-1", orderId: "o1", status: "PAID" },
};
const saleShow = (p: any) => {
  const onSave = jest.fn();
  renderWithProviders(
    <IssuedEditReview preview={p} body={BODY} saving={false} onSave={onSave} onBack={jest.fn()} />,
  );
  return onSave;
};

/** W-2582: one question per cut line, "Back on the shelf" preset; a mixed set is asked again. */
const radio = (line: number, name: RegExp) =>
  within(screen.getAllByTestId("shipped-answer")[line]).getByRole("radio", { name });
const BACK = /^Back on the shelf/;
const NOT_BACK = /^Not back on the shelf/;
const saveButton = () => screen.getByRole("button", { name: /save changes/i });
const twoCuts = () => {
  const se = saleEdit();
  se.shippedCuts.push({
    orderItemId: "oi-2",
    description: "Mints",
    delivered: 4,
    qtyBefore: 4,
    qtyAfter: 3,
  });
  return se;
};
/** The server's answer to a second check: both entries hold the one result. */
const checked = (extra: Record<string, unknown> = {}) => {
  const one = answerOf({ totalAfter: 75, balanceAfter: 75, ...extra });
  return { data: salePreview({ shippedCuts: [], byAnswer: { KEPT: one, CAME_BACK: one } }) };
};
let post: jest.SpyInstance;
beforeEach(() => {
  // the credit memo form's quote answers here too, and its table reads `chunks`
  const answer = { data: { ...checked().data, chunks: [] } };
  post = jest.spyOn(apiClient, "post").mockResolvedValue(answer);
});
afterEach(() => {
  post.mockRestore();
  onlineManager.setOnline(true);
});

describe("IssuedEditReview shelf question (W-2582)", () => {
  it("preset: Back on the shelf is chosen, first, counted, and sent", async () => {
    const onSave = saleShow(salePreview());
    const radios = screen.getAllByRole("radio");
    expect(radios[0]).toBe(radio(0, BACK));
    expect(radios[0]).toBeChecked();
    expect(screen.getByRole("group", { name: "Gum" })).toBeInTheDocument();
    expect(screen.getByText("2 pieces go back on the shelf")).toBeInTheDocument();
    expect(screen.getByText("$100.00 → $70.00")).toBeInTheDocument();
    await userEvent.setup().click(saveButton());
    expect(onSave).toHaveBeenCalledWith({
      shippedLines: [{ orderItemId: "oi-1", answer: "CAME_BACK" }],
    });
    expect(post).not.toHaveBeenCalled();
  });
  it("counts only what was still billed when pieces were kept earlier, and says 1 piece", () => {
    const se = saleEdit();
    Object.assign(se.shippedCuts[0], { delivered: 10, qtyBefore: 8, qtyAfter: 7 });
    saleShow(salePreview(se));
    expect(screen.getByText("1 piece goes back on the shelf")).toBeInTheDocument();
  });
  it("W-3773: does not ask when no piece would go back, and still sends the answer", async () => {
    const se = saleEdit({}, { stock: [] });
    Object.assign(se.shippedCuts[0], { delivered: 4, qtyBefore: 5, qtyAfter: 4 });
    const onSave = saleShow(salePreview(se));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText("Stock doesn't change.")).toBeInTheDocument();
    await userEvent.setup().click(saveButton());
    expect(onSave).toHaveBeenCalledWith({
      shippedLines: [{ orderItemId: "oi-1", answer: "CAME_BACK" }],
    });
  });
  it("does not ask when no shipped line is cut", () => {
    saleShow(salePreview({ shippedCuts: [], byAnswer: saleEdit().byAnswer }));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(saveButton()).toBeEnabled();
  });
  it("two lines with different answers send both, with the second check's figures", async () => {
    const onSave = saleShow(salePreview(twoCuts()));
    const user = userEvent.setup();
    await user.click(radio(1, NOT_BACK));
    expect(await screen.findByText("$100.00 → $75.00")).toBeInTheDocument();
    const lines = [
      { orderItemId: "oi-1", answer: "CAME_BACK" },
      { orderItemId: "oi-2", answer: "KEPT" },
    ];
    expect(post).toHaveBeenCalledWith("/invoices/inv-1/edit-preview", {
      items: [],
      shippedLines: lines,
    });
    await user.click(saveButton());
    expect(onSave).toHaveBeenCalledWith({ shippedLines: lines });
  });
  it("Save is off and no old total shows while checking; the typing stays", async () => {
    post.mockReturnValue(new Promise(() => {}));
    saleShow(salePreview(twoCuts()));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/why are you changing this/i), "short");
    await user.click(radio(0, NOT_BACK));
    expect(screen.getByText(/checking what changes/i)).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(screen.queryByText(/100\.00 →/)).toBeNull();
    expect(screen.getByLabelText(/why are you changing this/i)).toHaveValue("short");
  });
  it("the same answer on every line is already priced: no new check", async () => {
    saleShow(salePreview());
    const user = userEvent.setup();
    await user.click(radio(0, NOT_BACK));
    expect(screen.getByText("$100.00 → $80.00")).toBeInTheDocument();
    await user.click(radio(0, BACK));
    expect(screen.getByText("$100.00 → $70.00")).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });
  it("offline says so, with Try again and Save off", async () => {
    onlineManager.setOnline(false);
    saleShow(salePreview(twoCuts()));
    await userEvent.setup().click(radio(0, NOT_BACK));
    expect(screen.getByRole("alert")).toHaveTextContent("We couldn't check this just now.");
    expect(saveButton()).toBeDisabled();
  });
  it("the answers are locked while saving", () => {
    renderWithProviders(
      <IssuedEditReview
        preview={salePreview()}
        body={BODY}
        saving
        onSave={jest.fn()}
        onBack={jest.fn()}
      />,
    );
    for (const r of screen.getAllByRole("radio")) expect(r).toBeDisabled();
  });
  it("a month filed since the check stays filed: no Save", () => {
    saleShow(salePreview(saleEdit(), { route: "dated_note", periodKey: "2026-03" }));
    expect(screen.getByRole("alert")).toHaveTextContent("March 2026 is a filed tax month");
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });
  it("a refusal on an answer that would save in place blocks Save", () => {
    saleShow(salePreview(saleEdit({}, { wouldRefuse: "INSUFFICIENT_STOCK" })));
    expect(screen.getByRole("alert")).toHaveTextContent("enough stock");
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });
  it.each([
    ["Stock goes out: 1 piece.", [{ productId: "p", pieces: -1 }], []],
    ["Stock doesn't change.", [], []],
    ["The pieces go back on the shelf.", [{ productId: "p", pieces: 2 }], []],
  ])("with no cut line the stock sentence is: %s", (words, stock) => {
    saleShow(salePreview({ shippedCuts: [], byAnswer: saleEdit({}, { stock }).byAnswer }));
    expect(screen.getByText(words)).toBeInTheDocument();
  });
  it("with lines on screen only stock going out is added, never 'go back on the shelf'", () => {
    const first = saleShow(salePreview(twoCuts()));
    expect(screen.queryByText("The pieces go back on the shelf.")).toBeNull();
    expect(screen.queryByText("Stock doesn't change.")).toBeNull();
    expect(first).not.toHaveBeenCalled();
  });
  it("with lines on screen, stock going out is still said", () => {
    saleShow(salePreview(saleEdit({}, { stock: [{ productId: "q", pieces: -1 }] })));
    expect(screen.getByText("Stock goes out: 1 piece.")).toBeInTheDocument();
  });
  it("an old reply doesn't win", async () => {
    let release: (v: unknown) => void = () => {};
    post.mockReturnValueOnce(new Promise((r) => (release = r)));
    post.mockResolvedValueOnce(checked({ totalAfter: 61 }));
    saleShow(salePreview(twoCuts()));
    const user = userEvent.setup();
    await user.click(radio(0, NOT_BACK));
    await user.click(radio(0, BACK));
    await user.click(radio(1, NOT_BACK));
    expect(await screen.findByText("$100.00 → $61.00")).toBeInTheDocument();
    release(checked({ totalAfter: 99 }));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText("$100.00 → $61.00")).toBeInTheDocument();
  });
  it("a failed check says so, keeps the answer, and Try again asks again", async () => {
    post.mockRejectedValueOnce(new Error("offline"));
    saleShow(salePreview(twoCuts()));
    const user = userEvent.setup();
    await user.click(radio(0, NOT_BACK));
    await user.click(await screen.findByRole("button", { name: /try again/i }));
    expect(await screen.findByText("$100.00 → $75.00")).toBeInTheDocument();
    expect(radio(0, NOT_BACK)).toBeChecked();
    expect(post).toHaveBeenCalledTimes(2);
  });
  it("a refusal from the second check reads as its own sentence, not as try again", async () => {
    post.mockRejectedValueOnce({
      response: { status: 409, data: { code: "INVOICE_EDIT_REFUSED", reason: "NOT_ADMIN" } },
    });
    saleShow(salePreview(twoCuts()));
    await userEvent.setup().click(radio(0, NOT_BACK));
    // W-3624: an admin can give staff this access, so "only an admin can" was not true.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your account can't change a sent invoice. Ask an admin to change it, or to give you access.",
    );
    expect(screen.getByRole("link", { name: "Open the invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-1",
    );
    expect(screen.queryByRole("button", { name: /try again|save changes/i })).toBeNull();
  });
  it("a transient answer is asked again, never shown as a refusal", async () => {
    post.mockReturnValue(new Promise(() => {}));
    saleShow(salePreview(saleEdit({}, { retryable: true, totalAfter: null })));
    expect(screen.getByText(/checking what changes/i)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(saveButton()).toBeDisabled();
  });
  it("a transient answer with no cut is asked again without answers", async () => {
    saleShow(
      salePreview({
        shippedCuts: [],
        byAnswer: saleEdit({}, { retryable: true, totalAfter: null }).byAnswer,
      }),
    );
    expect(await screen.findByText("$100.00 → $75.00")).toBeInTheDocument();
    expect(post).toHaveBeenCalledWith("/invoices/inv-1/edit-preview", { items: [] });
  });
  it("answers are kept on a second review, also after the invoice moved", async () => {
    const queryClient = new QueryClient();
    const view = (expectedUpdatedAt = "t1") =>
      renderWithProviders(
        <IssuedEditReview
          preview={salePreview()}
          body={{ ...BODY, expectedUpdatedAt }}
          saving={false}
          onSave={jest.fn()}
          onBack={jest.fn()}
        />,
        { queryClient },
      );
    const first = view();
    await userEvent.setup().click(radio(0, NOT_BACK));
    first.unmount();
    const again = view();
    expect(radio(0, NOT_BACK)).toBeChecked();
    again.unmount();
    view("t2");
    expect(radio(0, NOT_BACK)).toBeChecked();
  });
  it("W-2583: a kept line holds its answer and only a newly asked line gets the default", async () => {
    const queryClient = new QueryClient();
    const view = (se: ReturnType<typeof saleEdit>) =>
      renderWithProviders(
        <IssuedEditReview
          preview={salePreview(se)}
          body={BODY}
          saving={false}
          onSave={jest.fn()}
          onBack={jest.fn()}
        />,
        { queryClient },
      );
    post.mockReturnValue(new Promise(() => {}));
    const first = view(saleEdit());
    await userEvent.setup().click(radio(0, NOT_BACK));
    first.unmount();
    view(twoCuts());
    expect(radio(0, NOT_BACK)).toBeChecked();
    expect(radio(1, BACK)).toBeChecked();
  });
  it("never says the invoice changes through its order", () => {
    saleShow(salePreview(saleEdit({}, { route: "through_order", retryable: false })));
    expect(screen.queryByText(/through its order/)).toBeNull();
  });
  it("the Tax row is the chosen answer's own", () => {
    saleShow(salePreview(saleEdit({}, { taxAfter: 5, taxDifference: 5 })));
    expect(screen.getByText("Tax")).toBeInTheDocument();
  });
});

describe("IssuedEditReview credit and holds (W-2582)", () => {
  const credit = (moved: Record<string, number> = { creditCreated: 20 }) =>
    renderWithProviders(
      <IssuedEditReview
        preview={salePreview(saleEdit({}, moved))}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        creditMemo={MEMO}
      />,
    );
  it("credit: 20.00 becomes credit for the customer, with where to find it and no link", () => {
    credit();
    const box = screen.getByTestId("credit-created");
    expect(box).toHaveTextContent("20.00 becomes credit for acme");
    expect(box).toHaveTextContent(
      "After you save, find it on acme's Billing tab to hand it back or use it.",
    );
    expect(within(box).queryByRole("link")).toBeNull();
    expect(screen.queryByTestId("credit-returned")).toBeNull();
  });
  it.each([
    ["beside new credit", { creditReturned: 40, creditCreated: 20 }],
    ["alone", { creditReturned: 40 }],
  ])("W-2591: applied credit that goes back is said, %s", (_name, moved) => {
    credit(moved);
    expect(screen.getByTestId("credit-returned")).toHaveTextContent(
      "40.00 of applied credit goes back to acme",
    );
    expect(screen.queryAllByTestId("credit-created")).toHaveLength(
      "creditCreated" in moved ? 1 : 0,
    );
  });

  const hold = (extra: Record<string, unknown>, memo: any = MEMO) =>
    renderWithProviders(
      <IssuedEditReview
        preview={salePreview(saleEdit({}, { route: "through_order", totalAfter: null, ...extra }))}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        creditMemo={memo}
      />,
    );
  const EVERY: Array<[string, Record<string, unknown>]> = [
    ...EXCESS_HOLD_VALUES.map(
      (h) => [h, { wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY", heldBy: h }] as [string, any],
    ),
    ...INVOICE_EDIT_BLOCK_REASONS.map(
      (r) => [r, { wouldRefuse: "INVOICE_EDIT_REFUSED", reason: r }] as [string, any],
    ),
    ...[
      ...Object.keys(CODE_REFUSALS),
      "CREDIT_LIMIT_EXCEEDED",
      "CREDIT_LIMIT_REFUSED",
      "ORDER_EDIT_EMPTIES_INVOICE",
    ].map((c) => [c, { wouldRefuse: c }] as [string, any]),
    ["a code nobody wrote words for", { wouldRefuse: "SOMETHING_NEW" }],
  ];
  it.each(EVERY)("every hold has a sentence and a button: %s", (_name, extra) => {
    hold(extra);
    const alert = screen.getByRole("alert");
    expect(alert.querySelector("p")!.textContent!.length).toBeGreaterThan(20);
    expect(alert).not.toHaveTextContent(/This change can't be saved\.|credit note/i);
    // its own door, else the review's "Back to editing" (then the primary way on)
    const own =
      within(alert).queryAllByRole("button").length + within(alert).queryAllByRole("link").length;
    if (own === 0) expect(screen.getByRole("button", { name: "Back to editing" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });
  const held = (heldBy: string) => ({ wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY", heldBy });
  const WALK_IN =
    "On the invoice, open View receipt and void the payment. Record what you kept, then make this change. If that day's till is closed, the payment can't be voided.";
  const sentence = () => screen.getByRole("alert").querySelector("p")!.textContent;
  it.each([
    [
      "PAYMENT_ON_RUN_OR_TILL",
      `This money is on a till or a driver's run, so it can't become credit here. Give a credit memo instead.`,
    ],
    ["WALK_IN", WALK_IN],
    ["CREDIT_ON_ORDER", "This sale already has credit on it."],
  ])("%s says its own words", (heldBy, words) => {
    hold(held(heldBy));
    expect(sentence()).toBe(words);
  });
  const WALKER = { ...MEMO, customer: { ...MEMO.customer, isWalkIn: true } };
  const UP = "so it can go up, not down.";
  it.each([
    [
      "LINE_ALREADY_DELIVERED",
      "These goods were already delivered, so this line can't be changed here.",
    ],
    ["ORDER_DELIVERY_QUANTITIES_MISSING", "This line has no delivered quantity on record."],
    ["ORDER_EDIT_BELOW_CREDIT", `A credit memo or return already covers this line, ${UP}`],
  ])("a walk-in keeps %s's own reason, with no memo offered", (wouldRefuse, words) => {
    hold({ wouldRefuse }, WALKER);
    expect(sentence()).toBe(words);
    expect(screen.queryByRole("button", { name: /credit memo/i })).toBeNull();
    expect(screen.getByRole("link", { name: "Open the invoice" })).toBeInTheDocument();
  });
  it.each([
    ["a paid invoice", { wouldRefuse: "INVOICE_EDIT_REFUSED", reason: "PAID" }],
    ["money the credit can't take", held("PAYMENT_ON_RUN_OR_TILL")],
    ["a last line taken off a paid sale", { wouldRefuse: "ORDER_EDIT_EMPTIES_INVOICE" }],
  ])("a walk-in voids the payment first for %s", (_name, extra) => {
    hold(extra, WALKER);
    expect(sentence()).toBe(WALK_IN);
  });
  const lowered = (extra: Record<string, unknown> = {}) => ({
    wouldRefuse: "ORDER_EDIT_BELOW_CREDIT",
    by: "lowered",
    productName: "Gum",
    ...extra,
  });
  it("a lowered line with a credit memo names it and offers another memo", () => {
    hold(lowered({ creditNoteId: "cn1" }));
    expect(sentence()).toBe(
      "Gum already has a credit memo, so it can go up, not down. To take more back, give another credit memo.",
    );
    expect(screen.getByRole("button", { name: "Give credit memo" })).toBeInTheDocument();
  });
  const EITHER = `A credit memo or return already covers this line, ${UP} To take more back, give a credit memo.`;
  it.each([
    [
      20,
      "Earlier credit memos from this invoice: $20.00. If that was for this change, you're done.",
      "Back to the invoice",
    ],
    [0, EITHER, "Open the invoice"],
  ])(
    "a lowered line with no memo line and %d credited before claims no memo on it",
    (creditedBefore, words, link) => {
      renderWithProviders(
        <IssuedEditReview
          preview={salePreview(
            saleEdit(
              {},
              { route: "through_order", totalAfter: null, ...lowered({ creditNoteId: null }) },
            ),
            { creditedBefore },
          )}
          body={BODY}
          saving={false}
          onSave={jest.fn()}
          onBack={jest.fn()}
          creditMemo={MEMO}
        />,
      );
      expect(sentence()).toBe(words);
      expect(screen.getByRole("link", { name: link })).toBeInTheDocument();
    },
  );
  it.each([
    { wouldRefuse: "ORDER_EDIT_BELOW_CREDIT" },
    { wouldRefuse: "INVOICE_EDIT_REFUSED", reason: "CREDIT" },
  ])("a credited line with no details still names a next step: %o", (extra) => {
    hold(extra);
    expect(sentence()).toMatch(/can go up, not down\. To take more back, /);
  });
  it("staff never read the buyer's credit-limit words", () => {
    hold({ wouldRefuse: "CREDIT_LIMIT_REFUSED" });
    expect(sentence()).toMatch(/credit limit/);
    expect(sentence()).not.toMatch(/account manager/);
  });
  it("after a memo, Back then Review names it and offers only another one, on the server's figure", () => {
    renderWithProviders(
      <IssuedEditReview
        preview={salePreview(
          saleEdit({}, { route: "through_order", totalAfter: null, ...held("CREDIT_ON_ORDER") }),
          { creditedBefore: 40 },
        )}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        creditMemo={MEMO}
      />,
    );
    expect(sentence()).toBe(
      "Earlier credit memos from this invoice: $40.00. If that was for this change, you're done.",
    );
    expect(screen.getByRole("link", { name: "Back to the invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-1",
    );
    expect(screen.getByRole("button", { name: "Give another credit memo" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Give credit memo" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open the invoice" })).toBeNull();
  });
  it("closing the credit memo form asks the server again, after either kind of memo", async () => {
    const rerun = jest.fn();
    renderWithProviders(
      <IssuedEditReview
        preview={salePreview(
          saleEdit({}, { route: "through_order", ...held("PAYMENT_ON_RUN_OR_TILL") }),
        )}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        creditMemo={MEMO}
        onRerunPreview={rerun}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Give credit memo" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    expect(rerun).toHaveBeenCalled();
  });
  it("after the form closes there is no memo button until the server answers; a failed check says so", async () => {
    const settle: Array<{ ok: () => void; no: () => void }> = [];
    const rerun = jest.fn(
      () =>
        new Promise<void>((ok, no) =>
          settle.push({ ok: () => ok(), no: () => no(new Error("x")) }),
        ),
    );
    renderWithProviders(
      <IssuedEditReview
        preview={salePreview(
          saleEdit({}, { route: "through_order", ...held("PAYMENT_ON_RUN_OR_TILL") }),
        )}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        creditMemo={MEMO}
        onRerunPreview={rerun}
      />,
    );
    const back = () => screen.getByRole("button", { name: "Back to editing" });
    const primary = back().className;
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Give credit memo" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    const noMemo = () => {
      expect(screen.queryByRole("button", { name: /give .*credit memo/i })).toBeNull();
      expect(screen.getByRole("link", { name: "Back to the invoice" })).toBeInTheDocument();
      expect(back().className).not.toBe(primary);
    };
    noMemo();
    await act(async () => settle[0].no());
    expect(screen.getByText("We couldn't check this just now.")).toBeInTheDocument();
    noMemo();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await act(async () => settle[1].ok());
    expect(screen.queryByText("We couldn't check this just now.")).toBeNull();
    expect(screen.getByRole("button", { name: "Give credit memo" })).toBeInTheDocument();
  });
  it("W-2583: after the form closes the status line says it is checking, and holds focus", async () => {
    renderWithProviders(
      <IssuedEditReview
        preview={salePreview(
          saleEdit({}, { route: "through_order", ...held("PAYMENT_ON_RUN_OR_TILL") }),
        )}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        creditMemo={MEMO}
        onRerunPreview={() => new Promise<void>(() => undefined)}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Give credit memo" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Checking what changes…");
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    expect(status).toHaveFocus();
  });
  it("W-2583: an earlier memo still says why this change is refused", () => {
    renderWithProviders(
      <IssuedEditReview
        preview={salePreview(
          saleEdit(
            {},
            { route: "through_order", totalAfter: null, ...held("PAYMENT_ON_RUN_OR_TILL") },
          ),
          { creditedBefore: 40 },
        )}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        creditMemo={MEMO}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Earlier credit memos from this invoice");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This money is on a till or a driver's run",
    );
  });
  it("the last line of a paid sale offers the credit memo", async () => {
    hold({ wouldRefuse: "ORDER_EDIT_EMPTIES_INVOICE" });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This is the invoice's last line. Give a credit memo instead.",
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Give credit memo" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });
});

describe("IssuedEditReview without an order behind the invoice (W-2582)", () => {
  it("asks nothing about the shelf and links to Inventory", () => {
    show(preview({ stockOwner: "none", stockEffect: [{ productId: "p", change: -2 }] }));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByRole("link", { name: "Adjust stock in Inventory" })).toHaveAttribute(
      "href",
      "/inventory",
    );
  });
  it("switch off: an order-led invoice reads as today", () => {
    show(preview({ route: "through_order", stockOwner: "order", orderId: "o1" }));
    expect(screen.getByText("This invoice changes through its order.")).toBeInTheDocument();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("IssuedEditReview wouldRefuse (W-1757)", () => {
  it("a preview with wouldRefuse shows the sentence and no Save", () => {
    show(preview({ wouldRefuse: "ISSUE_DATE", refusal: { reason: "ISSUE_DATE" } }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The invoice date can't change on an issued invoice.",
    );
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
    expect(screen.getByRole("button", { name: /back to editing/i })).toBeInTheDocument();
  });

  it("a credit-limit wouldRefuse shows the limit and exposure from the body", () => {
    show(
      preview({
        wouldRefuse: "CREDIT_LIMIT_EXCEEDED",
        refusal: { reason: "CREDIT_LIMIT_EXCEEDED", limit: 110, exposure: 130 },
      }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent("$130.00");
    expect(screen.getByRole("alert")).toHaveTextContent("$110.00");
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });

  it("a consent answer keeps Save on (guard)", () => {
    renderWithProviders(
      <IssuedEditReview
        preview={preview({ wouldRefuse: null, refusal: null })}
        body={BODY}
        saving={false}
        consent={{ storedTotal: 99.99, newTotal: 130 }}
        onSave={jest.fn()}
        onBack={jest.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /save at \$130\.00/i })).toBeInTheDocument();
    // W-2602: the only thing read out is why the total needs a yes; no refusal.
    expect(screen.getByRole("alert")).toHaveTextContent("set by hand");
  });
});

describe("W-2602 the review's words", () => {
  const one = (extra: Record<string, unknown> = {}) => ({
    route: "in_place",
    wouldRefuse: null,
    retryable: false,
    statusAfter: "SENT",
    totalAfter: 66.5,
    subtotalAfter: 66.5,
    taxAfter: 0,
    taxDifference: 0,
    balanceAfter: 66.5,
    stock: [{ productId: "p-box", pieces: -15 }],
    ...extra,
  });
  const cut = {
    orderItemId: "oi-1",
    description: "Cola",
    delivered: 27,
    qtyBefore: 27,
    qtyAfter: 12,
  };
  const sale = (kept = {}, came = kept, cuts = [cut]) =>
    preview({
      totalBefore: 50,
      totalAfter: 66.5,
      paid: 0,
      creditedBefore: 0,
      wouldRefuse: null,
      saleEdit: { shippedCuts: cuts, byAnswer: { KEPT: one(kept), CAME_BACK: one(came) } },
    });
  const sold = [{ orderItemId: "oi-1", productId: "p-box", unitsPerBox: 12, boxes: 2 }];
  const open = (p: any, props: Record<string, unknown> = {}) =>
    renderWithProviders(
      <IssuedEditReview
        preview={p}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        soldAs={sold}
        {...props}
      />,
    );

  it("says money with its sign, boxes as sold, and how much stock goes out", () => {
    open(sale());
    const text = screen.getByTestId("issued-edit-review").textContent!;
    expect(text).toContain("$50.00 → $66.50");
    expect(text).toContain("2 boxes + 3 pcs delivered, on the invoice 2 boxes + 3 pcs → 1 box");
    expect(screen.getByText("Stock goes out: 1 box + 3 pcs.")).toBeInTheDocument();
    expect(screen.getByText("1 box + 3 pcs go back on the shelf")).toBeInTheDocument();
  });

  it("reads out why a total set by hand stops the save", () => {
    open(sale(), {
      consent: { storedTotal: 45, newTotal: 66.5, storedTax: 4, newTax: 6 },
    });
    expect(screen.getByRole("alert")).toHaveTextContent("This invoice's total was set by hand");
  });

  it("hands the stock rows it saved on to the page", async () => {
    const onStock = jest.fn();
    open(sale({}, {}, []), { onStock });
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    expect(onStock).toHaveBeenCalledWith([{ productId: "p-box", pieces: -15 }]);
  });

  it("asks no shelf question while neither answer can be saved", () => {
    const no = { route: "through_order", totalAfter: null, wouldRefuse: "INSUFFICIENT_STOCK" };
    open(sale(no));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("enough stock");
  });

  it("calls money that is all credit 'Credit used'", () => {
    open(preview({ paid: 5, balanceAfter: 25 }), {
      creditMemo: {
        customer: { id: "c1", businessName: "Acme" },
        invoice: { id: "inv-1", invoiceNumber: "INV-x", orderId: null, status: "PARTIAL" },
        nonCashPaid: 5,
      },
    });
    const dl = screen.getByTestId("issued-edit-review").querySelector("dl")!.textContent!;
    expect(dl).toContain("Credit used$5.00");
    expect(dl).not.toMatch(/Paid/);
  });
});

describe("IssuedEditReview changed lines (W-2705)", () => {
  const line = (id: string, description: string, extra: Record<string, unknown> = {}) =>
    lineWords({ id, description, qty: 10, unitPrice: 10, ...extra }, 100);
  const before = [line("a", "Gum"), line("b", "Mints"), line("c", "Same")];
  const after = [line("a", "Gum mint"), line("c", "Same"), { ...line("e", "Cola"), id: undefined }];
  const open = (route: string) =>
    renderWithProviders(
      <IssuedEditReview
        preview={preview({ route })}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        lineChanges={lineChangesOf(before, after)}
      />,
    );
  it("names a rename, added and removed lines, and no unchanged one", () => {
    open("in_place");
    const list = screen.getByRole("list", { name: "Lines that change" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((r) => r.textContent),
    ).toEqual([
      "Gum → Gum mintQty 10 · Price $10.00 · Amount $100.00",
      "Cola (added)Qty 10 · Price $10.00 · Amount $100.00",
      "Mints (removed)Qty 10 · Price $10.00 · Amount $100.00",
    ]);
  });
  it("reads no stray space as a rename, and no missing amount as a number", () => {
    const stored = [lineWords({ id: "a", description: "Gum", qty: 1, unitPrice: 10 }, undefined)];
    const spaced = [lineWords({ id: "a", description: "Gum ", qty: 1, unitPrice: 10 }, 10)];
    expect(lineChangesOf(stored, spaced)).toEqual([]);
    expect(lineChangesOf(stored, [])[0].detail).toBe("Qty 1 · Price $10.00 · Amount -");
  });
  it("gives a swapped line's two rows their own keys", () => {
    const error = jest.spyOn(console, "error");
    const swapped = [{ ...line("a", "Cola"), id: undefined }];
    renderWithProviders(
      <IssuedEditReview
        preview={preview({ route: "in_place" })}
        body={BODY}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
        lineChanges={lineChangesOf([line("a", "Gum")], swapped)}
      />,
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(error.mock.calls.flat().join(" ")).not.toMatch(/same key/);
    error.mockRestore();
  });
  it("lists nothing for a row removed and added back as it was, only for the same product", () => {
    const row = (id: string | undefined, productId: string) => ({
      ...lineWords({ key: "k", productId, description: "Gum", qty: 1, unitPrice: 24 }, 24),
      id,
    });
    expect(lineChangesOf([row("a", "p1")], [row(undefined, "p1")])).toEqual([]);
    expect(lineChangesOf([row("a", "p1")], [row(undefined, "p2")])).toHaveLength(2);
  });
  it("lists none where the edit can't be saved", () => {
    open("credit_note");
    expect(screen.queryByRole("list", { name: "Lines that change" })).toBeNull();
  });
});

describe("IssuedEditReview a line the save leaves (W-2956)", () => {
  const notice = "“Gum” stayed on the invoice: a credit memo or return already covers it.";
  it("shows the server's sentence for the picked answer only", async () => {
    saleShow(salePreview(saleEdit({ notice })));
    expect(screen.queryByText(notice)).toBeNull();
    await userEvent.click(radio(0, NOT_BACK));
    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();
  });
});

describe("W-3353: the review asks credit, or fix the payment", () => {
  const correctPayment = { invoiceId: "inv-1", paymentId: "pay-1", from: 100, to: 80 };
  const both = { credit: 20, correctPayment };
  const creditOnly = { credit: 20, whyNot: "This check is at the bank, so its amount stays." };
  const CREDIT = { answer: "CREDIT", credit: 20 };
  const PAYMENT = { answer: "PAYMENT", paymentId: "pay-1", from: 100, to: 80 };
  const one = { totalAfter: 80, balanceAfter: 0, creditCreated: 20, choices: both };
  const noCut = (answer: Record<string, unknown> = one) => ({
    shippedCuts: [],
    byAnswer: { KEPT: answerOf(answer), CAME_BACK: answerOf(answer) },
  });
  const orderless = (choices: object = both) =>
    preview({ totalAfter: 80, balanceAfter: 0, creditCreated: 20, choices });

  const onSave = jest.fn();
  const review = (p: any, more: Partial<React.ComponentProps<typeof IssuedEditReview>> = {}) => (
    <IssuedEditReview
      preview={p}
      body={BODY}
      saving={false}
      onSave={onSave}
      onBack={jest.fn()}
      creditMemo={MEMO as any}
      {...more}
    />
  );
  const group = () => screen.getByRole("radiogroup");
  const radios = () =>
    within(group())
      .getAllByRole("radio")
      .map((r) => [r.closest("label")!.textContent, (r as HTMLInputElement).checked]);
  const choose = (name: RegExp) =>
    userEvent.setup().click(within(group()).getByRole("radio", { name }));
  const save = () => userEvent.setup().click(saveButton());
  beforeEach(() => onSave.mockReset());

  it.each<[string, () => any]>([
    ["a sale", () => salePreview(noCut())],
    ["an invoice with no order", () => orderless()],
  ])("%s: both choices, credit already chosen, in place of the credit line", async (_n, p) => {
    renderWithProviders(review(p()));
    expect(group()).toHaveAccessibleName("The customer paid $100.00. The new total is $80.00.");
    expect(group()).toHaveFocus();
    expect(radios()).toEqual([
      [expect.stringMatching(/^Leave \$20\.00 as credit/), true],
      ["The payment was typed wrong. Change it to $80.00", false],
    ]);
    expect(screen.queryByTestId("credit-created")).toBeNull();
    expect(screen.queryByTestId("paid-cut-credit")).toBeNull();
    expect(screen.queryByText(/becomes (customer )?credit/)).toBeNull();
    await save();
    expect(onSave.mock.calls[0]).toStrictEqual([{ paidCut: CREDIT }]);
  });

  it("the payment chosen: the save carries the payment and both figures", async () => {
    renderWithProviders(review(orderless()));
    await choose(/typed wrong/);
    await userEvent.setup().type(screen.getByLabelText(/Why are you changing/), "typo");
    await save();
    expect(onSave.mock.calls[0]).toStrictEqual([{ revisionReason: "typo", paidCut: PAYMENT }]);
  });

  it("with a shelf question the lines' answers and the choice go together", async () => {
    renderWithProviders(review(salePreview(saleEdit(one, one))));
    await save();
    expect(onSave.mock.calls[0]).toStrictEqual([
      { shippedLines: [{ orderItemId: "oi-1", answer: "CAME_BACK" }], paidCut: CREDIT },
    ]);
  });

  it("only credit possible: the server's reason, and no second choice", () => {
    renderWithProviders(review(orderless(creditOnly)));
    expect(radios()).toEqual([[expect.stringMatching(/as credit/), true]]);
    expect(group()).toHaveAccessibleDescription(creditOnly.whyNot);
  });

  it.each<[string, () => any, object]>([
    [
      "a sale that keeps credit with nothing to choose",
      () => salePreview(noCut({ ...one, choices: undefined })),
      {},
    ],
    ["an invoice with no order, nothing to choose", () => preview({ creditCreated: 20 }), {}],
    [
      "a shelf question, nothing to choose",
      () => salePreview(),
      { shippedLines: [{ orderItemId: "oi-1", answer: "CAME_BACK" }] },
    ],
  ])("%s: no question, and the save sends no choice", async (_n, p, args) => {
    renderWithProviders(review(p()));
    expect(screen.queryByRole("radiogroup", { name: /customer paid/ })).toBeNull();
    await save();
    expect(onSave.mock.calls[0]).toStrictEqual([args]);
  });

  it("a save the server would refuse asks nothing", () => {
    renderWithProviders(review(preview({ choices: both, wouldRefuse: "PAID" })));
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  const asked = (paid: number, from = paid) => ({
    paid,
    total: 80,
    choices: { credit: paid - 80, correctPayment: { ...correctPayment, from } },
  });

  it("applied credit that goes back is said once, before and after a refusal", () => {
    const p = { ...orderless(), creditReturned: 50 };
    const { rerender } = renderWithProviders(review(p));
    const said = () => screen.getAllByText(/of applied credit goes back/).map((e) => e.textContent);
    expect(said()).toEqual([expect.stringMatching(/^\$50\.00 of/)]);
    const again = asked(90);
    rerender(review(p, { asked: { ...again, choices: { ...again.choices, creditReturned: 40 } } }));
    expect(said()).toEqual([expect.stringMatching(/^\$40\.00 of/)]);
  });

  it("refused with new figures: asks again with them, nothing chosen, focus on the question", async () => {
    const p = orderless();
    const { rerender } = renderWithProviders(review(p));
    await choose(/typed wrong/);
    saveButton().focus();
    rerender(review(p, { asked: asked(90) }));
    expect(group()).toHaveAccessibleName("The customer paid $90.00. The new total is $80.00.");
    expect(group()).toHaveFocus();
    expect(radios().map(([, on]) => on)).toEqual([false, false]);
    expect(saveButton()).toBeDisabled();
    expect(screen.getByTestId("issued-edit-review").querySelector("dl")!.textContent).toMatch(
      /Paid\$90\.00/,
    );
    await choose(/typed wrong/);
    await save();
    expect(onSave.mock.calls[0]).toStrictEqual([{ paidCut: { ...PAYMENT, from: 90 } }]);
    rerender(review(p, { asked: asked(95) }));
    expect(radios().map(([, on]) => on)).toEqual([false, false]);
    expect(saveButton()).toBeDisabled();
  });

  // each answer of the server is a new object with the same figures, as on the wire
  const again = () => JSON.parse(JSON.stringify(one));
  const picked = () => radios().map(([, on]) => on);
  it("one cut line: the payment stays chosen when the shelf answer changes", async () => {
    renderWithProviders(review(salePreview(saleEdit(again(), again()))));
    await choose(/typed wrong/);
    await userEvent.click(radio(0, NOT_BACK));
    expect(picked()).toEqual([false, true]);
    await save();
    const shippedLines = [{ orderItemId: "oi-1", answer: "KEPT" }];
    expect(onSave.mock.calls[0]).toStrictEqual([{ shippedLines, paidCut: PAYMENT }]);
  });

  it("two cut lines, different shelf answers: the payment stays chosen after the second check", async () => {
    post.mockResolvedValue(checked(again()));
    const two = { ...twoCuts(), byAnswer: saleEdit(again(), again()).byAnswer };
    renderWithProviders(review(salePreview(two)));
    await choose(/typed wrong/);
    await userEvent.click(radio(1, NOT_BACK));
    await screen.findByRole("radiogroup", { name: /customer paid/ });
    expect(picked()).toEqual([false, true]);
    await save();
    expect(onSave.mock.calls[0][0].paidCut).toStrictEqual(PAYMENT);
  });

  it("a shelf answer that changes the figures: nothing stays chosen, never credit by itself", async () => {
    const less = { ...one, totalAfter: 70, choices: { ...both, credit: 30 } };
    renderWithProviders(review(salePreview(saleEdit(less, one))));
    await choose(/typed wrong/);
    await userEvent.click(radio(0, NOT_BACK));
    expect(picked()).toEqual([false, false]);
    expect(saveButton()).toBeDisabled();
  });

  it("credit from another invoice of the order too: the whole amount is named", () => {
    const { unmount } = renderWithProviders(
      review(salePreview(noCut({ ...one, choices: undefined, creditInAll: 30 }))),
    );
    expect(screen.getByTestId("credit-created")).toHaveTextContent("$30.00 becomes credit for");
    unmount();
    const other = { totalAfter: 120, creditInAll: 10 };
    renderWithProviders(review(salePreview(noCut(other))));
    expect(screen.getByTestId("credit-created")).toHaveTextContent("$10.00 becomes credit for");
  });
});
