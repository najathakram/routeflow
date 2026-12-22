import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useInvoice } from "@/lib/api/invoices";
import { VoidSaleDialog, useVoidSaleMenu } from "./VoidSaleDialog";

/** W-2588 (decision 2026-12-22, rule 7): "Void sale" takes back a whole paid sale in one step. */
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
const get = apiClient.get as jest.Mock;
const post = apiClient.post as jest.Mock;

const T1 = "2026-12-22T10:00:00.000Z";
const T2 = "2026-12-22T10:05:00.000Z";
const paid = {
  id: "inv-1",
  invoiceNumber: "INV-0014",
  updatedAt: T1,
  paidAmount: 100,
  customer: { id: "c1", businessName: "acme" },
  items: [
    { id: "l1", orderItemId: "oi-1", description: "Apples 10kg" },
    { id: "l2", orderItemId: "oi-2", description: "Pears 5kg" },
  ],
};
const refusal = (status: number, data: Record<string, unknown>) =>
  Object.assign(new Error("refused"), { response: { status, data } });
const ANSWER_MISSING = refusal(409, {
  code: "INVOICE_VOID_SALE_ANSWER_MISSING",
  orderItemIds: ["oi-1", "oi-2"],
});
// The server's sentences are shown as sent, so these need not match the server's wording to prove it.
const REFUSALS = [
  "This sale already has a credit memo for returned items. Cancel that credit memo first, then void the sale.",
  "2 of Apples 10kg already came back on a return. Cancel or undo that return first, then void the sale.",
  "Remove the credit from the invoice it was used on, then void the sale.",
];
const TAKE_BACK = "INVOICE_VOID_SALE_TAKE_BACK_REFUSED";
const FALLBACK =
  "This sale can't be voided in one step. Open its payments and credit memos to see why.";
const STALE =
  "This invoice was changed by someone else since you opened it. Reload to see the latest, then re-apply your changes.";

function Page() {
  const { data } = useInvoice("inv-1");
  return data ? (
    <VoidSaleDialog open invoice={data} onClose={jest.fn()} onVoided={jest.fn()} />
  ) : null;
}
const show = (invoice: object = paid) => {
  renderWithProviders(
    <VoidSaleDialog open invoice={invoice as any} onClose={jest.fn()} onVoided={jest.fn()} />,
  );
  typeReason();
};
const typeReason = () =>
  fireEvent.change(screen.getByLabelText(/why are you voiding/i), { target: { value: "Back" } });
const voidBtn = () => screen.getByRole("button", { name: /^void sale$/i });
const radio = (name: RegExp) => screen.getByRole("radio", { name });

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});

describe("VoidSaleDialog: taking back a paid sale (W-2588)", () => {
  it("says what becomes of the money before the button, computing no amount", () => {
    show();
    expect(screen.getByText("What the customer paid becomes customer credit.")).toBeInTheDocument();
    expect(screen.queryByText(/\$/)).toBeNull();
  });

  it("has no money line for an unpaid sale or a walk-in", () => {
    show({ ...paid, customer: { businessName: "Walk-in", isWalkIn: true } });
    expect(screen.queryByText(/becomes customer credit/)).toBeNull();
  });

  it("says what happens to goods that never went out", () => {
    show({ ...paid, paidAmount: 0 });
    expect(
      screen.getByText("Any stock taken for goods that never went out is put back."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/becomes customer credit/)).toBeNull();
  });

  it("shows the server's sentence when an unpaid sale's plain Void sale is refused", async () => {
    post.mockRejectedValueOnce(refusal(409, { code: TAKE_BACK, message: REFUSALS[0] }));
    show({ ...paid, paidAmount: 0 });
    fireEvent.click(voidBtn());
    expect(await screen.findByRole("alert")).toHaveTextContent(REFUSALS[0]);
    expect(post.mock.calls[0][1]).toEqual({ reason: "Back" });
  });

  it("presets Back on the shelf and sends takeBack, the page's token and one answer per line", async () => {
    post.mockRejectedValueOnce(ANSWER_MISSING).mockResolvedValueOnce({ data: {} });
    show();
    fireEvent.click(voidBtn());
    await screen.findByText("Apples 10kg");
    expect(radio(/Apples 10kg: Back on the shelf/)).toBeChecked();
    expect(radio(/Pears 5kg: Back on the shelf/)).toBeChecked();
    fireEvent.click(radio(/Pears 5kg: Kept/));
    fireEvent.click(voidBtn());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[0][1]).toEqual({
      reason: "Back",
      takeBack: true,
      expectedUpdatedAt: T1,
    });
    expect(post.mock.calls[1][1]).toEqual({
      reason: "Back",
      takeBack: true,
      expectedUpdatedAt: T1,
      shippedLines: [
        { orderItemId: "oi-1", answer: "CAME_BACK" },
        { orderItemId: "oi-2", answer: "KEPT" },
      ],
    });
  });

  it("keeps the answers through a refusal and shows each server sentence as sent", async () => {
    post.mockRejectedValueOnce(ANSWER_MISSING);
    for (const message of REFUSALS)
      post.mockRejectedValueOnce(refusal(409, { code: TAKE_BACK, message }));
    post.mockRejectedValueOnce(refusal(409, { code: TAKE_BACK }));
    show();
    fireEvent.click(voidBtn());
    await screen.findByText("Apples 10kg");
    fireEvent.click(radio(/Pears 5kg: Kept/));
    for (const message of [...REFUSALS, FALLBACK]) {
      await waitFor(() => expect(voidBtn()).toBeEnabled());
      fireEvent.click(voidBtn());
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(message));
      expect(radio(/Apples 10kg: Back on the shelf/)).toBeChecked();
      expect(radio(/Pears 5kg: Kept/)).toBeChecked();
    }
  });

  it("on a stale 409 shows the server's sentence, reloads, keeps the answers and sends the new token", async () => {
    get.mockResolvedValueOnce({ data: paid }).mockResolvedValue({
      data: { ...paid, updatedAt: T2, invoiceNumber: "INV-0014-R" },
    });
    post
      .mockRejectedValueOnce(ANSWER_MISSING)
      .mockRejectedValueOnce(refusal(409, { code: "INVOICE_STALE", message: STALE }))
      .mockResolvedValueOnce({ data: {} });
    renderWithProviders(<Page />);
    await screen.findByText("Why are you voiding this sale?");
    typeReason();
    fireEvent.click(voidBtn());
    await screen.findByText("Apples 10kg");
    fireEvent.click(radio(/Pears 5kg: Kept/));
    fireEvent.click(voidBtn());
    expect(await screen.findByRole("alert")).toHaveTextContent(STALE);
    await screen.findByRole("dialog", { name: "Void sale INV-0014-R" });
    expect(radio(/Pears 5kg: Kept/)).toBeChecked();
    fireEvent.click(voidBtn());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(post.mock.calls[2][1]).toEqual({
      ...post.mock.calls[1][1],
      expectedUpdatedAt: T2,
    });
  });

  it("shows the credit made from the server's answer after the save", async () => {
    post.mockResolvedValueOnce({ data: { takeBackCredit: 73.5 } });
    function Menu() {
      const { items, dialog } = useVoidSaleMenu({ ...paid, voidSaleOffered: true } as any);
      return (
        <>
          <button onClick={items[0]?.onClick}>open</button>
          {dialog}
        </>
      );
    }
    renderWithProviders(<Menu />);
    fireEvent.click(screen.getByRole("button", { name: "open" }));
    typeReason();
    fireEvent.click(voidBtn());
    expect(await screen.findByText(/\$73\.50 is now customer credit/)).toBeInTheDocument();
  });

  it("when the server says it is not a sale's invoice, says reload and never names plain Void", async () => {
    post.mockRejectedValueOnce(
      refusal(409, {
        code: "INVOICE_VOID_SALE_NOT_A_SALE",
        message: "This invoice is not a sale's invoice. Use Void invoice.",
      }),
    );
    show();
    fireEvent.click(voidBtn());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Void sale isn't available for this invoice right now. Reload the page and try again.",
    );
    expect(screen.queryByText(/void invoice/i)).toBeNull();
  });

  it("reloads after the payments refusal (a payment landed on a sale shown as unpaid)", async () => {
    get.mockResolvedValueOnce({ data: { ...paid, paidAmount: 0 } }).mockResolvedValue({
      data: paid,
    });
    post.mockRejectedValueOnce(refusal(400, {}));
    renderWithProviders(<Page />);
    await screen.findByText("Why are you voiding this sale?");
    typeReason();
    fireEvent.click(voidBtn());
    await screen.findByText("What the customer paid becomes customer credit.");
  });
});
