import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { NSF_FEE_DESCRIPTION_PREFIX, NSF_FEE_SYSTEM_KIND } from "@routeflow/pricing";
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
  payments: [{ id: "p1", amount: 100, method: "CASH", status: "PAID" }],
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
    show({ ...paid, paidAmount: 0, payments: [] });
    expect(
      screen.getByText("Any stock taken for goods that never went out is put back."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/becomes customer credit/)).toBeNull();
  });

  it("shows the server's sentence when an unpaid sale's plain Void sale is refused", async () => {
    post.mockRejectedValueOnce(refusal(409, { code: TAKE_BACK, message: REFUSALS[0] }));
    show({ ...paid, paidAmount: 0, payments: [] });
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
    get
      .mockResolvedValueOnce({ data: { ...paid, paidAmount: 0, payments: [] } })
      .mockResolvedValue({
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

describe("VoidSaleDialog: one round from the two reads (W-2588)", () => {
  const unpaid = { ...paid, paidAmount: 0, payments: [] as object[] };
  const row = (method: string, status: string) => ({ id: method, amount: 100, method, status });
  const CREDIT_BACK = "Credit used on this sale goes back to the customer.";
  const FEE = "This also cancels the returned-check fee.";

  it("sends the take-back for a check that has not cleared, without promising credit", async () => {
    post.mockResolvedValueOnce({ data: {} });
    show({ ...unpaid, payments: [row("CHECK", "PENDING")] });
    expect(screen.queryByText(/becomes customer credit/)).toBeNull();
    fireEvent.click(voidBtn());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ takeBack: true, expectedUpdatedAt: T1 });
  });

  it("sends no take-back for void, credit memo and advance rows", async () => {
    post.mockResolvedValueOnce({ data: {} });
    show({
      ...unpaid,
      payments: [row("CASH", "VOID"), row("CREDIT_NOTE", "PAID"), row("ADVANCE", "PAID")],
    });
    fireEvent.click(voidBtn());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toEqual({ reason: "Back" });
  });

  const memoRow = (id: string) => ({ ...row("CREDIT_NOTE", "PAID"), id, creditNote: { id } });
  it.each([[{ creditApplied: 20, payments: [memoRow("cn-other")] }], [{ advanceApplied: 20 }]])(
    "says credit used goes back: %o",
    async (used) => {
      get.mockResolvedValue({ data: { data: [] } });
      show({ ...unpaid, ...used });
      expect(await screen.findByText(CREDIT_BACK)).toBeInTheDocument();
    },
  );

  it("says nothing about used credit when none was used", () => {
    show({ ...unpaid, creditApplied: 0, advanceApplied: 0 });
    expect(screen.queryByText(CREDIT_BACK)).toBeNull();
  });

  it.each([
    ["no take-back was sent", unpaid, "This sale changed. Check it, then press Void sale again."],
    ["the take-back was sent", paid, FALLBACK],
  ])("words an uncoded 400 when %s", async (_n, sale, words) => {
    post.mockRejectedValueOnce(refusal(400, {}));
    show(sale);
    fireEvent.click(voidBtn());
    expect(await screen.findByRole("alert")).toHaveTextContent(words);
  });

  it.each([
    [{ systemKind: NSF_FEE_SYSTEM_KIND, description: "Fee" }],
    [{ systemKind: null, description: `${NSF_FEE_DESCRIPTION_PREFIX} #12` }],
  ])("says the returned-check fee is cancelled too: %o", (fee) => {
    show({ ...unpaid, items: [...paid.items, { id: "l3", ...fee }] });
    expect(screen.getByText(FEE)).toBeInTheDocument();
  });

  it("says nothing about a fee when there is none", () => {
    show(unpaid);
    expect(screen.queryByText(FEE)).toBeNull();
  });

  it("moves focus to the delivered lines and announces them", async () => {
    post.mockRejectedValueOnce(ANSWER_MISSING);
    show();
    fireEvent.click(voidBtn());
    const group = await screen.findByRole("group", {
      name: "Some of this sale was already delivered",
    });
    expect(group).toHaveFocus();
    expect(screen.getByText(/already delivered\. Choose what happens/)).toHaveAttribute(
      "aria-live",
      "polite",
    );
  });

  it("words the helper with the choice's own words", async () => {
    post.mockRejectedValueOnce(ANSWER_MISSING);
    show();
    fireEvent.click(voidBtn());
    expect(
      await screen.findByText(/choose Kept by the customer or Back on the shelf\./),
    ).toBeInTheDocument();
    expect(screen.queryByText(/it came back/)).toBeNull();
  });

  it("drops the asked lines and answers after an uncoded 400", async () => {
    post
      .mockRejectedValueOnce(ANSWER_MISSING)
      .mockRejectedValueOnce(refusal(400, {}))
      .mockResolvedValueOnce({ data: {} });
    show();
    fireEvent.click(voidBtn());
    await screen.findByText("Apples 10kg");
    fireEvent.click(voidBtn());
    await screen.findByRole("alert");
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(voidBtn());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(post.mock.calls[2][1]).not.toHaveProperty("shippedLines");
  });

  it("refreshes the customer and credit memo reads after the save", async () => {
    const spy = jest.spyOn(QueryClient.prototype, "invalidateQueries");
    post.mockResolvedValueOnce({ data: {} });
    show();
    fireEvent.click(voidBtn());
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith({ queryKey: ["customers"] });
      expect(spy).toHaveBeenCalledWith({ queryKey: ["credit-notes"] });
    });
    spy.mockRestore();
  });
});

describe("VoidSaleDialog: round five wording (W-2588)", () => {
  const OWN = "Unused credit from this invoice's credit memo is cancelled with it.";
  const CREDIT_BACK = "Credit used on this sale goes back to the customer.";
  const BECOMES = "What the customer paid becomes customer credit.";
  const memos = (...list: object[]) =>
    get.mockResolvedValue({ data: { data: list, meta: { total: list.length } } });
  const applied = (id: string) => ({
    ...paid,
    paidAmount: 0,
    creditApplied: 20,
    payments: [{ id, amount: 20, method: "CREDIT_NOTE", status: "PAID", creditNote: { id } }],
  });

  it("says this invoice's own applied memo is cancelled, and promises nothing back", async () => {
    memos({ id: "cn-own", invoiceId: "inv-1", status: "APPLIED" });
    show(applied("cn-own"));
    expect(await screen.findByText(OWN)).toBeInTheDocument();
    expect(screen.queryByText(CREDIT_BACK)).toBeNull();
    expect(get).toHaveBeenCalledWith("/credit-notes", {
      params: { customerId: "c1", limit: 1000 },
    });
  });

  it("says it for an own memo nobody has used, and still promises other credit back", async () => {
    memos(
      { id: "cn-own", invoiceId: "inv-1", status: "ISSUED" },
      { id: "cn-other", invoiceId: "inv-9", status: "APPLIED" },
    );
    show(applied("cn-other"));
    expect(await screen.findByText(OWN)).toBeInTheDocument();
    expect(screen.getByText(CREDIT_BACK)).toBeInTheDocument();
  });

  // The words stay true when there is nothing unused left to cancel.
  it("says the same for an own memo fully used on another invoice", async () => {
    memos({ id: "cn-own", invoiceId: "inv-1", status: "APPLIED", amount: 20, amountUsed: 20 });
    show({ ...paid, payments: [] });
    expect(await screen.findByText(OWN)).toBeInTheDocument();
  });

  it("ignores a void memo of this invoice", async () => {
    memos({ id: "cn-own", invoiceId: "inv-1", status: "VOID" });
    show(applied("cn-other"));
    expect(await screen.findByText(CREDIT_BACK)).toBeInTheDocument();
    expect(screen.queryByText(OWN)).toBeNull();
  });

  const tender = (method: string, extra: object = {}) => ({
    id: "p1",
    amount: 100,
    method,
    status: "PAID",
    ...extra,
  });
  it.each([
    ["a till sale", { order: { counterSale: true }, payments: [tender("CREDIT_CARD")] }],
    [
      "a pickup hand-over",
      { order: { fulfillPath: "PICKUP" }, payments: [tender("CASH", { paymentGroupId: "g1" })] },
    ],
    ["cash on a run", { routed: true, payments: [tender("CASH")] }],
    ["a check on a run", { routed: true, payments: [tender("CHECK")] }],
  ])("promises no credit for %s", (_n, sale) => {
    show({ ...paid, ...sale });
    expect(screen.queryByText(BECOMES)).toBeNull();
  });

  it.each([
    ["a card payment on a run order", { routed: true, payments: [tender("CREDIT_CARD")] }],
    [
      "a deposited till check",
      { order: { counterSale: true }, payments: [tender("CHECK", { checkStatus: "DEPOSITED" })] },
    ],
  ])("still promises it for %s", (_n, sale) => {
    show({ ...paid, ...sale });
    expect(screen.getByText(BECOMES)).toBeInTheDocument();
  });
});
