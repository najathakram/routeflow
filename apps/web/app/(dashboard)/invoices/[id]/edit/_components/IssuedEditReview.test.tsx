import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { IssuedEditReview } from "./IssuedEditReview";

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
const show = (p: any) =>
  renderWithProviders(
    <IssuedEditReview preview={p} saving={false} onSave={jest.fn()} onBack={jest.fn()} />,
  );

describe("IssuedEditReview figures (IF-2.13)", () => {
  it("shows each label once and the Tax row only when the tax moves", () => {
    show(preview());
    const dl = screen.getByTestId("issued-edit-review").querySelector("dl")!.textContent!;
    expect(dl).toMatch(/Tax0\.00 → 10\.00/);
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

describe("IssuedEditReview optional reason (W-1721)", () => {
  const field = () => screen.getByLabelText(/Why are you changing this/i);
  const save = (p: any = preview()) => {
    const onSave = jest.fn();
    renderWithProviders(
      <IssuedEditReview preview={p} saving={false} onSave={onSave} onBack={jest.fn()} />,
    );
    return onSave;
  };
  it("saves with no reason when the field is left empty", async () => {
    const onSave = save();
    await userEvent.click(screen.getByRole("button", { name: /Save changes/ }));
    expect(onSave).toHaveBeenCalledWith(undefined);
  });
  it("hands the trimmed reason to onSave", async () => {
    const onSave = save();
    await userEvent.type(field(), "  price was wrong ");
    await userEvent.click(screen.getByRole("button", { name: /Save changes/ }));
    expect(onSave).toHaveBeenCalledWith("price was wrong");
  });
  it("is capped at 500 characters and never shown when the edit cannot save in place", () => {
    save();
    expect(field()).toHaveAttribute("maxLength", "500");
    renderWithProviders(
      <IssuedEditReview
        preview={preview({ route: "dated_note" })}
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
const saleShow = (p: any) => {
  const onSave = jest.fn();
  renderWithProviders(
    <IssuedEditReview preview={p} saving={false} onSave={onSave} onBack={jest.fn()} />,
  );
  return onSave;
};

describe("IssuedEditReview shipped-line question (IF-1S.4 PR 4b)", () => {
  it("asks 'What happened to them?' with Kept preselected and shows the server's before and after", () => {
    saleShow(salePreview());
    expect(screen.getByText("What happened to them?")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /kept/i })).toBeChecked();
    expect(screen.getByRole("radio", { name: /came back/i })).not.toBeChecked();
    expect(screen.getByTestId("shipped-cut-oi-1").textContent).toMatch(/Gum.*10.*8/);
  });
  it("does not ask when no shipped line is cut", () => {
    saleShow(salePreview({ shippedCuts: [], byAnswer: saleEdit().byAnswer }));
    expect(screen.queryByText("What happened to them?")).toBeNull();
  });
  it("posts the preselected KEPT answer for every cut line", async () => {
    const onSave = saleShow(salePreview());
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(onSave).toHaveBeenCalledWith(undefined, [{ orderItemId: "oi-1", answer: "KEPT" }]);
  });
  it("posts CAME_BACK when chosen, and the figures switch to that answer's own", async () => {
    const onSave = saleShow(salePreview());
    const user = userEvent.setup();
    expect(screen.getByText("100.00 → 80.00")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /came back/i }));
    expect(screen.getByText("100.00 → 70.00")).toBeInTheDocument();
    expect(screen.getByText("The pieces go back on the shelf.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(onSave).toHaveBeenCalledWith(undefined, [{ orderItemId: "oi-1", answer: "CAME_BACK" }]);
  });
  it("never says the stock stays with the order for a sale edit", () => {
    saleShow(
      salePreview(saleEdit(), {
        stockEffect: [
          {
            productId: "p",
            description: "Gum",
            qtyBefore: 10,
            qtyAfter: 8,
            change: -2,
            applied: false,
          },
        ],
      }),
    );
    expect(screen.queryByText(/Stock stays with the order/)).toBeNull();
    expect(screen.getByText(/Stock doesn't change/i)).toBeInTheDocument();
  });
  it("an answer the save would refuse blocks Save for that answer only", async () => {
    saleShow(
      salePreview(
        saleEdit(
          {},
          {
            route: "through_order",
            wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY",
            totalAfter: null,
            balanceAfter: null,
          },
        ),
      ),
    );
    const user = userEvent.setup();
    expect(screen.getByRole("button", { name: /save changes/i })).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /came back/i }));
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
    expect(screen.getByText(/below what was already paid/i)).toBeInTheDocument();
  });
  it("a transient answer reads as try again, never as a refusal", async () => {
    saleShow(
      salePreview(saleEdit({}, { route: "through_order", retryable: true, totalAfter: null })),
    );
    await userEvent.setup().click(screen.getByRole("radio", { name: /came back/i }));
    expect(screen.getByText(/couldn't check this just now/i)).toBeInTheDocument();
    expect(screen.queryByText(/below what was already paid/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });
  it("the question and the reason ride together", async () => {
    const onSave = saleShow(salePreview());
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/why are you changing this/i), "short shipped");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(onSave).toHaveBeenCalledWith("short shipped", [{ orderItemId: "oi-1", answer: "KEPT" }]);
  });
  it("the Tax row follows the chosen answer's own taxDifference, not KEPT's", async () => {
    saleShow(
      salePreview(
        saleEdit(
          {
            route: "through_order",
            wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY",
            totalAfter: null,
            taxAfter: null,
            taxDifference: null,
          },
          { taxAfter: 5, taxDifference: 5 },
        ),
      ),
    );
    await userEvent.setup().click(screen.getByRole("radio", { name: /came back/i }));
    expect(screen.getByText("Tax")).toBeInTheDocument();
  });
  it("shows the delivered count on a cut line", () => {
    saleShow(salePreview());
    expect(screen.getByTestId("shipped-cut-oi-1").textContent).toMatch(/10 delivered/);
  });
  it("stock rows are signed: a negative row reads as out, all zero as no change", async () => {
    saleShow(
      salePreview(
        saleEdit(
          { stock: [{ productId: "p", pieces: -2 }] },
          { stock: [{ productId: "p", pieces: 0 }] },
        ),
      ),
    );
    expect(screen.getByText("Stock goes out.")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("radio", { name: /came back/i }));
    expect(screen.getByText("Stock doesn't change.")).toBeInTheDocument();
  });
  it("two cut lines each get the chosen answer", async () => {
    const se = saleEdit();
    se.shippedCuts.push({
      orderItemId: "oi-2",
      description: "Mints",
      delivered: 4,
      qtyBefore: 4,
      qtyAfter: 0,
    });
    const onSave = saleShow(salePreview(se));
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /came back/i }));
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(onSave).toHaveBeenCalledWith(undefined, [
      { orderItemId: "oi-1", answer: "CAME_BACK" },
      { orderItemId: "oi-2", answer: "CAME_BACK" },
    ]);
  });
  it("a transient KEPT answer blocks Save before any choice", () => {
    saleShow(salePreview(saleEdit({ route: "through_order", retryable: true, totalAfter: null })));
    expect(screen.getByText(/couldn't check this just now/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });
  it("a refusal on an in_place answer still blocks Save", () => {
    saleShow(salePreview(saleEdit({ wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY" })));
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });
});

describe("IssuedEditReview wouldRefuse (W-1757)", () => {
  it("a preview with wouldRefuse shows the sentence and no Save", () => {
    show(preview({ wouldRefuse: "ISSUE_DATE", refusal: { reason: "ISSUE_DATE" } }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The invoice date can't change on a sent invoice.",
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
        saving={false}
        consent={{ storedTotal: 99.99, newTotal: 130 }}
        onSave={jest.fn()}
        onBack={jest.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /save at 130\.00/i })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
