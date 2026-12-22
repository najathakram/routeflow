import * as React from "react";
import * as fs from "fs";
import * as path from "path";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useInvoice } from "@/lib/api/invoices";
import { VoidSaleDialog } from "./VoidSaleDialog";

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
const CAME_BACK_ALREADY =
  "2 of Apples 10kg already came back on a return, so it cannot come back to the shelf again. Mark that line Kept, then void the sale.";
const STALE =
  "This invoice was changed by someone else since you opened it. Reload to see the latest, then re-apply your changes.";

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
  it("says what becomes of the money before the button, from the invoice's paid figure", () => {
    show();
    expect(screen.getByText("$100.00 becomes credit for acme.")).toBeInTheDocument();
  });

  it("has no money line for an unpaid sale or a walk-in", () => {
    show({ ...paid, customer: { businessName: "Walk-in", isWalkIn: true } });
    expect(screen.queryByText(/becomes credit/)).toBeNull();
  });

  it("says what happens to goods that never went out", () => {
    show({ ...paid, paidAmount: 0 });
    expect(
      screen.getByText("Any stock taken for goods that never went out is put back."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/becomes credit/)).toBeNull();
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

  it("shows the server's sentence for a take-back refusal, and the fallback only without one", async () => {
    const code = "INVOICE_VOID_SALE_TAKE_BACK_REFUSED";
    post
      .mockRejectedValueOnce(refusal(409, { code, message: CAME_BACK_ALREADY }))
      .mockRejectedValueOnce(refusal(409, { code }));
    show();
    fireEvent.click(voidBtn());
    expect(await screen.findByRole("alert")).toHaveTextContent(CAME_BACK_ALREADY);
    await waitFor(() => expect(voidBtn()).toBeEnabled());
    fireEvent.click(voidBtn());
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "This paid sale can't be taken back as credit in one step. Open its payments to see why.",
      ),
    );
  });

  it("on a stale 409 shows the server's sentence, reloads the invoice and sends the new token", async () => {
    get
      .mockResolvedValueOnce({ data: paid })
      .mockResolvedValue({ data: { ...paid, updatedAt: T2, paidAmount: 150 } });
    post
      .mockRejectedValueOnce(ANSWER_MISSING)
      .mockRejectedValueOnce(refusal(409, { code: "INVOICE_STALE", message: STALE }))
      .mockResolvedValueOnce({ data: {} });
    function Page() {
      const { data } = useInvoice("inv-1");
      return data ? (
        <VoidSaleDialog open invoice={data} onClose={jest.fn()} onVoided={jest.fn()} />
      ) : null;
    }
    renderWithProviders(<Page />);
    await screen.findByText("$100.00 becomes credit for acme.");
    typeReason();
    fireEvent.click(voidBtn());
    await screen.findByText("Apples 10kg");
    fireEvent.click(voidBtn());
    expect(await screen.findByRole("alert")).toHaveTextContent(STALE);
    await screen.findByText("$150.00 becomes credit for acme.");
    expect(screen.queryByText("Apples 10kg")).toBeNull(); // asked again against the reloaded sale
    fireEvent.click(voidBtn());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(post.mock.calls[2][1]).toEqual({
      reason: "Back",
      takeBack: true,
      expectedUpdatedAt: T2,
    });
  });

  it("reloads after the payments refusal (a payment landed on a sale shown as unpaid)", async () => {
    get.mockResolvedValueOnce({ data: { ...paid, paidAmount: 0 } }).mockResolvedValue({
      data: paid,
    });
    post.mockRejectedValueOnce(refusal(400, {}));
    function Page() {
      const { data } = useInvoice("inv-1");
      return data ? (
        <VoidSaleDialog open invoice={data} onClose={jest.fn()} onVoided={jest.fn()} />
      ) : null;
    }
    renderWithProviders(<Page />);
    await screen.findByText("Why are you voiding this sale?");
    typeReason();
    fireEvent.click(voidBtn());
    await screen.findByText("$100.00 becomes credit for acme.");
  });

  it("the sentences it shows are still the server's own, word for word", () => {
    const api = (f: string) =>
      fs.readFileSync(path.join(__dirname, "../../../../../api/src/invoices", f), "utf8");
    const take = api("correction/take-back-payments.ts");
    for (const s of [
      "A credit memo on this sale was already used, so its money cannot also come back as credit. Open the credit memo to undo its use first.",
      "already came back on a return, so it cannot come back to the shelf again. Mark that line Kept, then void the sale.",
      "Walk-in customers cannot hold credit. Record a refund instead.",
      "This sale was paid in cash or by check on a delivery run or at the till. Record a return instead.",
      "A payment on this sale has not cleared. Mark it cleared, then void the sale.",
    ])
      expect(take).toContain(s);
    expect(api("invoice-current.ts")).toContain(STALE);
  });
});
