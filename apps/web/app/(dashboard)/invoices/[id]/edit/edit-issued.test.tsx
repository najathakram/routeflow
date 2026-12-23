import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { INVOICE_LOCKED_BY_CREDIT } from "@/lib/invoice-edit-refusal-copy";
import EditInvoicePage from "./page";

/** IF-2.13: the editor opens an issued invoice, shows the server's "What changes" before any write, and saves from it. */
let mockInvoice: Record<string, unknown>;
const updateMutate = jest.fn();
let mockSaveFailed = false;
const previewMutate = jest.fn();
const toast = jest.fn();
const push = jest.fn();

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
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({
    mutate: updateMutate,
    mutateAsync: jest.fn(),
    isPending: false,
    isError: mockSaveFailed,
  }),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({ mutate: previewMutate, isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const invoice = (extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-x",
  customerId: "c1",
  status: "PAID",
  issueDate: "2026-09-20T00:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  issuedEditOn: true,
  editAction: "EDIT",
  items: [{ id: "li-1", description: "Gum", qty: 10, unitPrice: 10, taxRate: 0, discount: 0 }],
  ...extra,
});
const preview = (extra: Record<string, unknown> = {}) => ({
  route: "in_place",
  orderId: null,
  periodKey: null,
  stockOwner: "none",
  statusBefore: "PAID",
  statusAfter: "PARTIAL",
  totalBefore: 100,
  totalAfter: 130,
  subtotalAfter: 130,
  taxBefore: 0,
  taxAfter: 0,
  taxDifference: 0,
  paid: 100,
  balanceAfter: 30,
  excess: 0,
  resyncs: { commission: false, ledger: false },
  stockEffect: [],
  ...extra,
});
const review = async (p: Record<string, unknown> = preview()) => {
  previewMutate.mockImplementation((_dto, o) => o.onSuccess(p));
  renderWithProviders(<EditInvoicePage />);
  await userEvent.setup().click(screen.getByRole("button", { name: /review changes/i }));
};

describe("IF-2.13 editing an issued invoice", () => {
  beforeEach(() => {
    [updateMutate, previewMutate, toast, push].forEach((m) => m.mockReset());
    mockInvoice = invoice();
    mockSaveFailed = false;
  });

  it("the editor opens a PAID invoice when issuedEditOn and EDIT", () => {
    renderWithProviders(<EditInvoicePage />);
    expect(screen.queryByText("Only draft invoices can be edited.")).toBeNull();
    expect(screen.getByRole("button", { name: /review changes/i })).toBeInTheDocument();
  });

  const line = (id: string, description: string, extra: Record<string, unknown> = {}) => ({
    id,
    description,
    qty: 10,
    unitPrice: 10,
    subtotal: 100,
    taxRate: 0,
    discount: 0,
    ...extra,
  });
  /** Boxes 0, pieces 6, qty 6 at 24.00 per box, no pack size stored: the form reads 144.00, the line stores 12.00. */
  const lockedLine = line("li-9", "Cola", {
    qty: 6,
    boxes: 0,
    pieces: 6,
    unitPrice: 24,
    subtotal: 12,
  });
  const edit = async (items: unknown[], change: () => Promise<void>, extra = {}) => {
    mockInvoice = invoice({ items, ...extra });
    previewMutate.mockImplementation((_dto, o) => o.onSuccess(preview()));
    renderWithProviders(<EditInvoicePage />);
    await change();
    // a sent sale (with an order) names the button "Save changes"
    const open = screen.getByRole("button", { name: /review changes|save changes/i });
    await userEvent.setup().click(open);
    expect(screen.getByTestId("issued-edit-review")).toBeInTheDocument();
  };
  const retype = async (field: HTMLElement, value: string) => {
    const user = userEvent.setup();
    await user.clear(field);
    await user.type(field, value);
  };
  const rows = () =>
    within(screen.getByRole("list", { name: "Lines that change" }))
      .getAllByRole("listitem")
      .map((r) => r.textContent);

  it("W-2705: an invoice with no order names the changed line, old and new", async () => {
    await edit([line("li-1", "Gum")], () => retype(screen.getByLabelText("Unit price"), "8"));
    expect(rows()).toEqual(["GumQty 10 · Price $10.00 → $8.00 · Amount $100.00 → $80.00"]);
  });

  it("W-2705: a boxed line reads boxes and pieces at the box price", async () => {
    const boxed = line("li-1", "Gum", {
      qty: 24,
      boxes: 2,
      pieces: 0,
      unitsPerBox: 12,
      unitPrice: 120,
      subtotal: 240,
    });
    await edit([boxed], () => retype(screen.getByLabelText("Pieces"), "6"));
    expect(rows()).toEqual([
      "GumQty 2 boxes → 2 boxes + 6 pcs · Price $120.00 per box · Amount $240.00 → $300.00",
    ]);
  });

  it("W-2705: entering a locked line's pack size alone is no change", async () => {
    // pasted, not typed: the field lifts a lone "1" to its minimum of 2 and closes
    await edit([lockedLine], async () => {
      const user = userEvent.setup();
      await user.click(screen.getByPlaceholderText("Pcs / box"));
      await user.paste("12");
    });
    expect(screen.getByTestId("issued-edit-review").textContent).not.toMatch(/144/);
    expect(screen.queryByRole("list", { name: "Lines that change" })).toBeNull();
  });

  it("W-2705: renaming a locked line keeps the stored amount", async () => {
    await edit([lockedLine], () => retype(screen.getByDisplayValue("Cola"), "Cola 12oz"));
    expect(rows()).toEqual(["Cola → Cola 12ozQty 6 pcs · Price $24.00 per box · Amount $12.00"]);
  });

  it("W-2705: a wrong pack size on a locked line changes nothing, so nothing is listed", async () => {
    await edit([lockedLine], async () => {
      const user = userEvent.setup();
      await user.click(screen.getByPlaceholderText("Pcs / box"));
      await user.paste("10");
    });
    expect(screen.getByTestId("issued-edit-review").textContent).not.toMatch(/14\.40/);
    expect(screen.queryByRole("list", { name: "Lines that change" })).toBeNull();
  });

  it("W-2705: an untouched locked line isn't listed beside a changed one", async () => {
    await edit([lockedLine, line("li-1", "Gum")], () =>
      retype(screen.getByLabelText("Unit price"), "8"),
    );
    expect(rows()).toEqual([expect.stringMatching(/^Gum/)]);
  });

  /** An older row whose boxes and pieces (2 + 0) disagree with its quantity of 30 at 12 a box. */
  const unevenLine = line("li-8", "Gum", {
    qty: 30,
    boxes: 2,
    pieces: 0,
    unitsPerBox: 12,
    unitPrice: 120,
    subtotal: 240,
  });
  const repriced =
    "Qty 2 boxes → 2 boxes + 6 pcs · Price $120.00 per box · Amount $240.00 → $300.00";

  it("W-2705: a row the save re-prices is listed at the new amount, untouched", async () => {
    await edit([unevenLine], async () => {});
    expect(rows()).toEqual([`Gum${repriced}`]);
  });

  it("W-2705: a row the save re-prices is listed at the new amount, renamed", async () => {
    await edit([unevenLine], () => retype(screen.getByDisplayValue("Gum"), "Gum mint"));
    expect(rows()).toEqual([`Gum → Gum mint${repriced}`]);
  });

  it("W-2705: a fee line stored with a tax rate, which the form opens at 0, is not listed", async () => {
    const fee = line("li-7", "Returned check fee", { systemKind: "NSF_FEE", taxRate: 5 });
    await edit([fee], async () => {});
    expect(screen.queryByRole("list", { name: "Lines that change" })).toBeNull();
  });

  /** A charge as stored: a typed name, no product, no boxes. */
  const charge = line("li-6", "Delivery", { qty: 1, productId: null, subtotal: 10 });

  it("W-2705: an added charge is listed as added, with its amount", async () => {
    await edit([line("li-1", "Gum")], async () => {
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Add line item" }));
      await user.type(screen.getAllByPlaceholderText("Description / product…").at(-1)!, "Delivery");
      await retype(screen.getAllByLabelText("Unit price").at(-1)!, "10");
    });
    expect(rows()).toEqual(["Delivery (added)Qty 1 · Price $10.00 · Amount $10.00"]);
  });

  it("W-2705: a changed charge shows its old and new amount", async () => {
    await edit([line("li-1", "Gum"), charge], () =>
      retype(screen.getAllByLabelText("Unit price")[1]!, "15"),
    );
    expect(rows()).toEqual(["DeliveryQty 1 · Price $10.00 → $15.00 · Amount $10.00 → $15.00"]);
  });

  it("W-2705: a removed charge is listed as removed", async () => {
    await edit([line("li-1", "Gum"), charge], () =>
      userEvent.setup().click(screen.getAllByRole("button", { name: "Remove line" })[1]!),
    );
    expect(rows()).toEqual(["Delivery (removed)Qty 1 · Price $10.00 · Amount $10.00"]);
  });

  it("W-2705: an untouched charge is not listed", async () => {
    await edit([line("li-1", "Gum"), charge], () =>
      retype(screen.getAllByLabelText("Unit price")[0]!, "8"),
    );
    expect(rows()).toEqual([expect.stringMatching(/^Gum/)]);
  });

  /** Opens the review of Gum's price 10 -> 8; `reread` then hands the page a newer stored invoice. */
  const reviewPrice = async () => {
    mockInvoice = invoice({ items: [line("li-1", "Gum")] });
    previewMutate.mockImplementation((_dto, o) => o.onSuccess(preview()));
    const view = renderWithProviders(<EditInvoicePage />);
    await retype(screen.getByLabelText("Unit price"), "8");
    await userEvent.setup().click(screen.getByRole("button", { name: /review changes/i }));
    return (items: unknown[]) => {
      mockInvoice = invoice({ items });
      view.rerender(<EditInvoicePage />);
    };
  };

  it("W-2705: the list stays as saved when the saved invoice is read", async () => {
    const reread = await reviewPrice();
    const shown = rows();
    await userEvent.setup().click(screen.getByRole("button", { name: "Save changes" }));
    reread([line("li-2", "Gum", { unitPrice: 8, subtotal: 80 })]);
    expect(rows()).toEqual(shown);
  });

  it("W-2705: after a refused save, a re-read moves the list's old figures again", async () => {
    updateMutate.mockImplementation((_dto, o) => {
      mockSaveFailed = true;
      o.onError({ response: { status: 500, data: {} } });
    });
    const reread = await reviewPrice();
    await userEvent.setup().click(screen.getByRole("button", { name: "Save changes" }));
    reread([line("li-1", "Gum", { unitPrice: 9, subtotal: 90 })]);
    expect(rows()).toEqual(["GumQty 10 · Price $9.00 → $8.00 · Amount $90.00 → $80.00"]);
  });

  it("W-2705: before Save, a re-read invoice moves the list's old figures", async () => {
    const reread = await reviewPrice();
    reread([line("li-1", "Gum", { unitPrice: 9, subtotal: 90 })]);
    expect(rows()).toEqual(["GumQty 10 · Price $9.00 → $8.00 · Amount $90.00 → $80.00"]);
  });

  it("W-2705: back, another edit and review again lists the new change", async () => {
    await reviewPrice();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Back to editing" }));
    await retype(screen.getByLabelText("Unit price"), "7");
    await user.click(screen.getByRole("button", { name: /review changes/i }));
    expect(rows()).toEqual(["GumQty 10 · Price $10.00 → $7.00 · Amount $100.00 → $70.00"]);
  });

  it("W-2705: an order's invoice lists nothing, even with a changed line", async () => {
    await edit([line("li-1", "Gum")], () => retype(screen.getByLabelText("Unit price"), "8"), {
      orderId: "o1",
    });
    expect(screen.queryByRole("list", { name: "Lines that change" })).toBeNull();
  });

  it("W-1722 landing: an invoice locked by credit says the credit reason, not 'Only draft invoices'", () => {
    mockInvoice = invoice({ editAction: null, editBlocked: { reason: "CREDIT" } });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText(INVOICE_LOCKED_BY_CREDIT)).toBeInTheDocument();
    expect(screen.queryByText("Only draft invoices can be edited.")).toBeNull();
    expect(screen.getByRole("link", { name: /back to invoice/i })).toBeInTheDocument();
  });

  it("a non-draft invoice with no server reason keeps the plain draft-only line", () => {
    mockInvoice = invoice({ editAction: null, editBlocked: null, issuedEditOn: false });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText("Only draft invoices can be edited.")).toBeInTheDocument();
  });

  it("Review changes shows the preview's figures before anything is written", async () => {
    await review();
    expect(screen.getByText("$100.00 → $130.00")).toBeInTheDocument();
    const figures = screen.getByTestId("issued-edit-review").querySelector("dl")!.textContent!;
    expect(figures).toMatch(/Paid\$100\.00/);
    expect(figures).toMatch(/New balance\$30\.00/);
    expect(figures).not.toMatch(/Paid\s*Paid|New balance\s*New balance/);
    expect(screen.getByText("Part paid")).toBeInTheDocument();
    expect(previewMutate.mock.calls[0][0]).toMatchObject({ id: "inv-1" });
    expect(updateMutate).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({
      expectedUpdatedAt: "2026-12-01T10:00:00.000Z",
    });
  });

  it("a typed reason rides in the save body; no reason leaves the key out (W-1721)", async () => {
    await review();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty("revisionReason");
    await user.click(screen.getByRole("button", { name: /back to editing/i }));
    await user.click(screen.getByRole("button", { name: /review changes/i }));
    await user.type(screen.getByLabelText(/why are you changing this/i), " price was wrong ");
    expect(screen.getByText("17/500")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[1][0]).toMatchObject({ revisionReason: "price was wrong" });
  });

  it("an invoice-led sale edit posts the answer for each cut shipped line (IF-1S.4 PR 4b)", async () => {
    const a = {
      route: "in_place",
      wouldRefuse: null,
      retryable: false,
      statusAfter: "SENT",
      totalAfter: 130,
      subtotalAfter: 130,
      taxAfter: 0,
      balanceAfter: 30,
      stock: [],
    };
    await review(
      preview({
        stockOwner: "order",
        orderId: "o1",
        saleEdit: {
          shippedCuts: [
            { orderItemId: "oi-1", description: "Gum", delivered: 10, qtyBefore: 10, qtyAfter: 8 },
          ],
          byAnswer: { KEPT: a, CAME_BACK: { ...a, stock: [{ productId: "p", pieces: 2 }] } },
        },
      }),
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /^back on the shelf/i }));
    await user.type(screen.getByLabelText(/why are you changing this/i), "returned");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[0][0]).toMatchObject({
      revisionReason: "returned",
      shippedLines: [{ orderItemId: "oi-1", answer: "CAME_BACK" }],
    });
  });

  it("no shipped cut: the save body has no shippedLines key", async () => {
    await review();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty("shippedLines");
  });

  it("the toast reads the save's status, not the preview's", async () => {
    updateMutate.mockImplementation((_d, o) => o.onSuccess({ status: "SENT" }));
    await review();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(toast.mock.calls[0][0].description).toMatch(/now sent/i);
    expect(toast.mock.calls[0][0].description).not.toMatch(/part paid/i);
  });

  it("W-2591: the toast says where the money went, and nothing more when none moved", async () => {
    const saved = (moved: Record<string, unknown>) => ({
      status: "PAID",
      invoicesRestated: [{ invoiceId: "inv-1", totalBefore: 100, totalAfter: 30, ...moved }],
    });
    updateMutate.mockImplementation((_d, o) => o.onSuccess(saved({ creditCreated: 70 })));
    await review();
    const save = screen.getByRole("button", { name: /save changes/i });
    await userEvent.setup().click(save);
    expect(toast.mock.calls[0][0].description).toBe("Saved. $70.00 is now customer credit.");
    updateMutate.mockImplementation((_d, o) => o.onSuccess(saved({})));
    await userEvent.setup().click(save);
    expect(toast.mock.calls[1][0].description).toBe("Saved.");
  });

  it("cut below what was paid: no save, back to editing", async () => {
    await review(preview({ route: "credit_note", totalAfter: 80, excess: 20 }));
    expect(
      screen.getByText(/Paid \$100\.00\. The new total \$80\.00 is \$20\.00 less than that/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: /back to editing/i }));
    expect(screen.getByRole("button", { name: /review changes/i })).toBeInTheDocument();
  });

  it("filed month", async () => {
    await review(preview({ route: "dated_note", periodKey: "2026-11" }));
    expect(screen.getByText(/November 2026 is a filed tax month/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });

  it("consent echoes the server's figures", async () => {
    updateMutate.mockImplementationOnce((_d, o) =>
      o.onError({
        response: {
          status: 409,
          data: {
            code: "INVOICE_EDIT_REFUSED",
            reason: "TOTAL_NOT_FROM_LINES",
            storedTotal: 99.99,
            newTotal: 100,
            storedTax: 0,
            newTax: 0,
          },
        },
      }),
    );
    await review();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await user.click(await screen.findByRole("button", { name: "Save at $100.00" }));
    expect(updateMutate.mock.calls[1][0].acceptLineTotal).toEqual({
      storedTotal: 99.99,
      newTotal: 100,
      storedTax: 0,
      newTax: 0,
    });
  });

  it("a save-time refusal uses fixed copy, keeps the review and keeps the input (W-1757)", async () => {
    updateMutate.mockImplementation((_d, o) =>
      o.onError({
        response: {
          status: 409,
          data: { code: "INVOICE_EDIT_REFUSED", reason: "CREDIT", message: "SENTINEL" },
        },
      }),
    );
    await review();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByRole("alert").textContent).toMatch(
      /covers part of this invoice, so it can go up, not down/i,
    );
    expect(JSON.stringify(toast.mock.calls)).not.toContain("SENTINEL");
    expect(document.body.textContent).not.toContain("SENTINEL");
    expect(toast).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: /back to editing/i }));
    expect(screen.getByRole("button", { name: /review changes/i })).toBeInTheDocument();
  });

  it("a save-time cut below paid shows the step's credit-note text from the body", async () => {
    updateMutate.mockImplementation((_d, o) =>
      o.onError({
        response: {
          status: 409,
          data: { code: "INVOICE_TOTAL_BELOW_PAID", paid: 100, newTotal: 80, excess: 20 },
        },
      }),
    );
    await review();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(
      screen.getByText(/Paid \$100\.00\. The new total \$80\.00 is \$20\.00 less than that/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });

  it("a save-time filed month shows the filed-month text", async () => {
    updateMutate.mockImplementation((_d, o) =>
      o.onError({
        response: { status: 409, data: { code: "FILED_PERIOD_LOCKED", periodKey: "2026-11" } },
      }),
    );
    await review();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByText(/November 2026 is a filed tax month/)).toBeInTheDocument();
  });

  it("consent shows the server's sentence with its cause", async () => {
    updateMutate.mockImplementationOnce((_d, o) =>
      o.onError({
        response: {
          status: 409,
          data: {
            code: "INVOICE_EDIT_REFUSED",
            reason: "TOTAL_NOT_FROM_LINES",
            cause: "OLDER_TAX",
            storedTotal: 99.99,
            newTotal: 100,
            storedTax: 0,
            newTax: 0,
          },
        },
      }),
    );
    await review();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(
      await screen.findByText(/total was set at an older tax rate: \$99\.99 now becomes \$100\.00/),
    ).toBeInTheDocument();
  });

  it("a stale save shows the stale notice on the review step itself", async () => {
    updateMutate.mockImplementation((_d, o) =>
      o.onError({ response: { status: 409, data: { code: "INVOICE_STALE" } } }),
    );
    await review();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    const notice = await screen.findByTestId("invoice-stale-notice");
    expect(notice).toHaveTextContent(/not saved/);
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });
});
