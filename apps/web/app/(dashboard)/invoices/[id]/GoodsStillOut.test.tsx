import * as React from "react";
import type { GoodsStillOut } from "@routeflow/types";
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
const sign = (over: Partial<GoodsStillOut> = {}, mayPutBack = true, readOnly = false) => {
  const goods = {
    orderId: "o1",
    orderNumber: "ORD-00001",
    driver: false,
    added: [],
    lines: [line("Widget", 10)],
    ...over,
  };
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
    expect(screen.getByText(`These goods are still out of stock: ${text}`)).toBeInTheDocument();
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
    fireEvent.click(button());
    await screen.findByText("Goods are back in stock");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("W-4 a sale that changed says so and reads the invoice again", async () => {
    post.mockRejectedValue(refusal(409, "INVOICE_VOID_SALE_NOT_A_SALE"));
    const reads = sign();
    fireEvent.click(button());
    expect(
      await screen.findByText("This sale changed, so nothing was added to stock. Check it again."),
    ).toBeInTheDocument();
    expect(reads).toHaveBeenCalledWith({ queryKey: ["invoices", "inv-1"] });
  });

  it.each([
    ["no answer", new Error("Network Error")],
    ["a server error", refusal(502)],
  ])("W-4 %s: press again, with the same key", async (_name, err) => {
    post.mockRejectedValueOnce(err).mockResolvedValueOnce({ data: {} });
    sign();
    fireEvent.click(button());
    expect(
      await screen.findByText(
        "We don't know yet whether the goods went back. Press again: they go back only once.",
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(button()).toBeEnabled());
    fireEvent.click(button());
    await screen.findByText("Goods are back in stock");
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("W-5 a driver's delivery: no button, what to do instead", () => {
    sign({ driver: true });
    noButton();
    expect(
      screen.getByText(
        "A driver recorded this delivery, so the goods can't be put back here. Bill order ORD-00001 again instead of entering a new invoice. A new invoice takes the goods out twice.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Put them back/)).toBeNull();
  });

  it("W-6 a driver's delivery with a count and without the right: only the driver's words", () => {
    sign({ driver: true, added: [{ name: "Acme Widget", pieces: 10 }] }, false);
    expect(screen.getByRole("status").textContent).toBe(
      "These goods are still out of stock: 10 Acme Widget." +
        "A driver recorded this delivery, so the goods can't be put back here. Bill order ORD-00001 again instead of entering a new invoice. A new invoice takes the goods out twice." +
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
    expect(screen.getByText(/still out of stock/)).toBeInTheDocument();
    expect(
      screen.getByText("Someone who can void invoices can put them back."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Put them back if/)).toBeNull();
  });

  it.each([
    [[{ name: "Acme Widget", pieces: 10 }], "10 pieces of Acme Widget"],
    [
      [
        { name: "Acme Widget", pieces: 1 },
        { name: "Acme Gadget", pieces: 5 },
      ],
      "1 piece of Acme Widget and 5 pieces of Acme Gadget",
    ],
  ])("W-8 a count added stock before the void: check first (%#)", (added, text) => {
    sign({ added });
    const lines = [...screen.getByRole("status").querySelectorAll("p")].map((p) => p.textContent);
    expect(lines.slice(0, 4)).toEqual([
      "Check before you put these goods back: 10 Acme Widget.",
      `A count or correction added ${text} after these goods went out. If that was these goods, leave them out.`,
      "Put them back if they came back, or if you enter this sale again on a new invoice.",
      "Leave them out if the customer keeps them for free, if they are already counted in, or if you bill order ORD-00001 again.",
    ]);
    expect(screen.queryByText(/still out of stock/)).toBeNull();
    expect(button()).toBeEnabled();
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
