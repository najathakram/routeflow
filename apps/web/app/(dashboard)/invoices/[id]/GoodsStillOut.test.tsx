import * as React from "react";
import type { GoodsStillOut } from "@routeflow/types";
import { buttonVariants } from "@routeflow/ui/web";
import {
  createTestQueryClient,
  fireEvent,
  renderWithProviders,
  screen,
  waitFor,
} from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { GoodsStillOutSign } from "./GoodsStillOut";
import { VoidConfirmModal } from "./_components/VoidReasonModals";

/** W-3319: the sign on a voided delivered sale's page, over POST /invoices/:id/void-sale. */
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
const post = apiClient.post as jest.Mock;
beforeEach(() => post.mockReset());

const line = (name: string, qty: number, over = {}): GoodsStillOut["lines"][number] => ({
  orderItemId: `oi-${name}`,
  name: `Acme ${name}`,
  qty,
  unitLabel: null,
  boxes: null,
  pieces: null,
  ...over,
});
const JUICE = line("Juice", 24, { unitLabel: "Case", boxes: 2, pieces: 0 });
const stockOf = (from: number) => ({ name: "Acme Widget", from, to: from + 10 });
const goodsOf = (over: Partial<GoodsStillOut> = {}): GoodsStillOut => ({
  orderId: "o1",
  orderNumber: "ORD-00001",
  driver: false,
  added: [],
  stock: [stockOf(90)],
  lines: [line("Widget", 10)],
  ...over,
});
const secondary = buttonVariants({ variant: "secondary" }).split(" ");
const sign = (over: Partial<GoodsStillOut> = {}, mayPutBack = true, readOnly = false) => {
  const goods = goodsOf(over);
  const queryClient = createTestQueryClient();
  const reads = jest.spyOn(queryClient, "invalidateQueries");
  renderWithProviders(
    <ReadOnlyGateProvider view={readOnly ? ({ status: "READ_ONLY" } as never) : null}>
      <GoodsStillOutSign invoiceId="inv-1" goods={goods} mayPutBack={mayPutBack} />
    </ReadOnlyGateProvider>,
    { queryClient },
  );
  return reads;
};
const button = () => screen.getByRole("button", { name: "Put goods back in stock" });
const confirm = () => screen.getByRole("button", { name: "Put goods back" });
/** Opens the question and answers it. */
const press = () => {
  fireEvent.click(button());
  fireEvent.click(confirm());
};
const noButton = () =>
  expect(screen.queryByRole("button", { name: "Put goods back in stock" })).toBeNull();
const keyOf = (call: number) => post.mock.calls[call][2].headers["Idempotency-Key"];
const refusal = (status: number, code?: string) =>
  Object.assign(new Error("refused"), { response: { status, data: { code } } });

describe("GoodsStillOutSign", () => {
  it.each([
    [[line("Widget", 10)], "10 Acme Widget."],
    [
      [line("Widget", 10), line("Gadget", 5), JUICE],
      "10 Acme Widget, 5 Acme Gadget and 2 Cases Acme Juice.",
    ],
    [
      [
        line("Widget", 10),
        line("Gadget", 5),
        JUICE,
        ...["A", "B", "C", "D"].map((n) => line(n, 1)),
      ],
      "10 Acme Widget, 5 Acme Gadget, 2 Cases Acme Juice and 4 more.",
    ],
    [[line("Kept", 0), line("Widget", 8)], "8 Acme Widget."],
  ])("W-1 names the goods (%#)", (lines, text) => {
    sign({ lines });
    expect(
      screen.getByText(`Voiding this invoice didn't put these goods back in stock: ${text}`),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Put them back if they came back, or if you enter this sale again on a new invoice.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Leave them out if the customer keeps them for free, if they are already counted in, or if you bill order ORD-00001 again.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open order ORD-00001" })).toHaveAttribute(
      "href",
      "/orders/o1",
    );
  });

  it("W-2 a press answers CAME_BACK for every line, a kept one too, and says how to undo it", async () => {
    post.mockResolvedValue({ data: { id: "inv-1" } });
    sign({ lines: [line("Widget", 10), line("Kept", 0)] });
    fireEvent.click(button());
    const question = screen.getByRole("dialog", { name: "Put these goods back in stock?" });
    expect(question).toHaveTextContent(
      "This also cancels order ORD-00001. To undo both, reopen the order.",
    );
    expect(question).toHaveTextContent("Acme Widget: stock goes from 90 to 100.");
    expect(question).not.toHaveTextContent("by hand");
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(confirm());
    expect(await screen.findByText("Goods are back in stock")).toBeInTheDocument();
    expect(
      screen.getByText("Order ORD-00001 is cancelled. To undo this, reopen the order."),
    ).toBeInTheDocument();
    expect(post.mock.calls[0].slice(0, 2)).toEqual([
      "/invoices/inv-1/void-sale",
      {
        reason: "Goods put back in stock after the invoice was voided",
        shippedLines: [
          { orderItemId: "oi-Widget", answer: "CAME_BACK" },
          { orderItemId: "oi-Kept", answer: "CAME_BACK" },
        ],
      },
    ]);
    expect(button()).toBeDisabled(); // until the page has read the invoice again
  });

  it("W-3 a double click sends once", async () => {
    post.mockResolvedValue({ data: {} });
    sign();
    fireEvent.click(button());
    const yes = confirm();
    fireEvent.click(yes);
    fireEvent.click(yes);
    await screen.findByText("Goods are back in stock");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("W-4 a sale that changed says so and reads the invoice again", async () => {
    post.mockRejectedValue(refusal(409, "INVOICE_VOID_SALE_NOT_A_SALE"));
    const reads = sign();
    press();
    reads.mockClear(); // the question's own read
    expect(
      await screen.findByText("This sale changed, so your press did nothing. Check it again."),
    ).toBeInTheDocument();
    expect(reads).toHaveBeenCalledWith({ queryKey: ["invoices", "inv-1"] });
  });

  it.each([
    ["no answer", new Error("Network Error")],
    ["a server error", refusal(502)],
  ])("W-4 %s: press again, with the same key", async (_name, err) => {
    post.mockRejectedValueOnce(err).mockResolvedValueOnce({ data: {} });
    sign();
    press();
    expect(
      await screen.findByText(
        "We don't know yet whether the goods went back. Press again: they go back only once.",
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(button()).toBeEnabled());
    press();
    await screen.findByText("Goods are back in stock");
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("W-5 a driver's delivery: no button, what to do instead", () => {
    sign({ driver: true });
    noButton();
    expect(
      screen.getByText(
        "A driver recorded this delivery, so the goods can't be put back here. To bill them again, open the order and use Split into invoice. A new invoice takes the goods out twice.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Put them back/)).toBeNull();
  });

  it("W-6 a driver's delivery with a count and without the right: only the driver's words", () => {
    sign({ driver: true, added: [{ name: "Acme Widget", pieces: 10 }] }, false);
    expect(screen.getByRole("status").textContent).toBe(
      "Voiding this invoice didn't put these goods back in stock: 10 Acme Widget." +
        "A driver recorded this delivery, so the goods can't be put back here. To bill them again, open the order and use Split into invoice. A new invoice takes the goods out twice." +
        "Open order ORD-00001",
    );
  });

  it("W-6 read-only: the button is off, with the reason", () => {
    sign({}, true, true);
    expect(button()).toBeDisabled();
    expect(screen.getByTestId("read-only-line")).toBeInTheDocument();
  });

  it("W-6 without the right: the sign, who can put them back, and no button", () => {
    sign({}, false);
    noButton();
    expect(screen.getByText(/didn't put these goods back in stock/)).toBeInTheDocument();
    expect(
      screen.getByText("Someone who can void invoices can put them back."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Put them back if/)).toBeNull();
  });

  it.each([
    [[{ name: "Acme Widget", pieces: 10 }], "10 Acme Widget"],
    [
      [
        { name: "Acme Widget", pieces: 1 },
        { name: "Acme Gadget", pieces: 5 },
      ],
      "1 Acme Widget and 5 Acme Gadget",
    ],
  ])("W-8 stock added by hand: said on the page and in the question (%#)", (added, text) => {
    const said = `Since this sale, someone added ${text} to stock by hand. If those are the same goods, don't put them back again.`;
    sign({ added, stock: [{ name: "Acme Widget", from: 100, to: 110 }] });
    const lines = [...screen.getByRole("status").querySelectorAll("p")].map((p) => p.textContent);
    expect(lines.slice(0, 4)).toEqual([
      "Voiding this invoice didn't put these goods back in stock: 10 Acme Widget.",
      said,
      "Put them back if they came back, or if you enter this sale again on a new invoice.",
      "Leave them out if the customer keeps them for free, if they are already counted in, or if you bill order ORD-00001 again.",
    ]);
    expect(button()).toHaveClass(...secondary);
    fireEvent.click(button());
    const question = screen.getByRole("dialog");
    expect(question).toHaveTextContent("Acme Widget: stock goes from 100 to 110.");
    expect(question).toHaveTextContent(said);
  });

  it("W-8 nothing added by hand: the button is the filled one", () => {
    sign();
    expect(button()).not.toHaveClass(...secondary);
  });

  it("W-9 Not now: nothing sent, the sign stays", async () => {
    sign();
    fireEvent.click(button());
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(post).not.toHaveBeenCalled();
    expect(button()).toBeEnabled();
  });

  it("W-10 the question reads the invoice again and shows the new figures while open", () => {
    const queryClient = createTestQueryClient();
    const reads = jest.spyOn(queryClient, "invalidateQueries");
    const at = (from: number) => (
      <GoodsStillOutSign invoiceId="inv-1" goods={goodsOf({ stock: [stockOf(from)] })} mayPutBack />
    );
    const { rerender } = renderWithProviders(at(90), { queryClient });
    fireEvent.click(button());
    expect(reads).toHaveBeenCalledWith({ queryKey: ["invoices", "inv-1"] });
    expect(screen.getByRole("dialog")).toHaveTextContent("stock goes from 90 to 100.");
    rerender(at(100));
    expect(screen.getByRole("dialog")).toHaveTextContent("stock goes from 100 to 110.");
  });
});

describe("W-7 the void box", () => {
  const SENTENCE = /Voiding the invoice doesn't put the goods back in stock\./;
  it.each([
    ["a delivered order", { order: { status: "DELIVERED" } }, true],
    ["an undelivered order", { order: { status: "CONFIRMED" } }, false],
    ["no order", {}, false],
    [
      "a void that cancels the sale",
      { voidCancelsSale: true, order: { status: "DELIVERED" } },
      false,
    ],
  ])("%s", (_name, sale, shown) => {
    renderWithProviders(
      <VoidConfirmModal
        isOpen
        onClose={jest.fn()}
        onConfirm={jest.fn()}
        invoiceNumber="INV-1"
        isPending={false}
        sale={sale}
      />,
    );
    expect(screen.queryAllByText(SENTENCE)).toHaveLength(shown ? 1 : 0);
  });
});
