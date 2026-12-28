import * as React from "react";
import { onlineManager } from "@tanstack/react-query";
import type { GoodsStillOut } from "@routeflow/types";
import { buttonVariants } from "@routeflow/ui/web";
import {
  createTestQueryClient,
  fireEvent,
  renderWithProviders,
  screen,
  waitFor,
} from "@/test-utils/render";
import { queryClientWithGlobalErrorToast } from "@/test-utils/global-error-toast";
import { apiClient } from "@/lib/api-client";
import { useInvoice } from "@/lib/api/invoices";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { GoodsStillOutSign } from "./GoodsStillOut";
import { VoidConfirmModal } from "./_components/VoidReasonModals";

/** W-3319: the sign on a voided delivered sale's page, over POST /invoices/:id/void-sale. */
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
const post = apiClient.post as jest.Mock;
const get = apiClient.get as jest.Mock;
beforeEach(() => {
  post.mockReset();
  get.mockReset();
});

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
  seen: 0,
  lines: [line("Widget", 10)],
  ...over,
});
const secondary = buttonVariants({ variant: "secondary" }).split(" ");
const sign = (over: Partial<GoodsStillOut> = {}, mayPutBack = true, readOnly = false) => {
  const goods = goodsOf(over);
  get.mockResolvedValue({ data: { goodsStillOut: goods } });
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
/** Opens the question; `press` answers it too. */
const open = async () => {
  fireEvent.click(button());
  return screen.findByRole("dialog", { name: "Put these goods back in stock?" });
};
const press = async () => {
  await open();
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
    const question = await open();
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
        seen: 0,
      },
    ]);
    expect(button()).toBeDisabled(); // until the page has read the invoice again
  });

  it("W-3 a double click sends once", async () => {
    post.mockResolvedValue({ data: {} });
    sign();
    await open();
    const yes = confirm();
    fireEvent.click(yes);
    fireEvent.click(yes);
    await screen.findByText("Goods are back in stock");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("W-4 a sale that changed says so and reads the invoice again", async () => {
    post.mockRejectedValue(refusal(409, "INVOICE_VOID_SALE_NOT_A_SALE"));
    const reads = sign();
    await press();
    expect(
      await screen.findByText(
        "The sale or its stock changed, so your press did nothing. Check it again.",
      ),
    ).toBeInTheDocument();
    expect(reads).toHaveBeenCalledWith({ queryKey: ["invoices", "inv-1"] });
  });

  it.each([
    ["no answer", new Error("Network Error")],
    ["a server error", refusal(502)],
  ])("W-4 %s: press again, with the same key", async (_name, err) => {
    post.mockRejectedValueOnce(err).mockResolvedValueOnce({ data: {} });
    sign();
    await press();
    expect(
      await screen.findByText(
        "We don't know yet whether the goods went back. Press again: they go back only once.",
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(button()).toBeEnabled());
    await press();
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
  ])("W-8 stock added by hand: said on the page and in the question (%#)", async (added, text) => {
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
    const question = await open();
    expect(question).toHaveTextContent("Acme Widget: stock goes from 100 to 110.");
    expect(question).toHaveTextContent(said);
  });

  it("W-8 the question says it above the figures, and the figures stand by name", async () => {
    sign({
      added: [{ name: "Acme Widget", pieces: 10 }],
      stock: ["Widget", "Apple", "Juice"].map((n) => ({ name: `Acme ${n}`, from: 100, to: 110 })),
    });
    const lines = [...(await open()).querySelectorAll("p")].map((p) => p.textContent ?? "");
    expect(lines.filter((t) => /by hand|stock goes/.test(t))).toEqual([
      "Since this sale, someone added 10 Acme Widget to stock by hand. If those are the same goods, don't put them back again.",
      "Acme Apple: stock goes from 100 to 110.",
      "Acme Juice: stock goes from 100 to 110.",
      "Acme Widget: stock goes from 100 to 110.",
    ]);
  });

  it("W-15 goods that came in on paper: named in the question only, the warning above the figures", async () => {
    sign({
      stock: [
        { ...stockOf(100), cameIn: 10 },
        { name: "Acme Gadget", from: 95, to: 100 },
      ],
    });
    expect(screen.getByRole("status")).not.toHaveTextContent("came in");
    expect(button()).not.toHaveClass(...secondary);
    const lines = [...(await open()).querySelectorAll("p")].map((p) => p.textContent);
    expect(lines.slice(-3)).toEqual([
      "Some of these goods came in since this sale on a supplier bill, purchase order or return. If those are the same goods, don't put them back again.",
      "Acme Gadget: stock goes from 95 to 100.",
      "Acme Widget: stock goes from 100 to 110. Since this sale, 10 came in on a supplier bill, purchase order or return.",
    ]);
  });

  it("W-8 nothing added by hand: the button is the filled one", () => {
    sign();
    expect(button()).not.toHaveClass(...secondary);
  });

  it("W-9 Not now: nothing sent, the sign stays", async () => {
    sign();
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(post).not.toHaveBeenCalled();
    expect(button()).toBeEnabled();
  });
});

/** The sign over the page's own read of the invoice; like the page, a failed page read hides it. */
const Page = () => {
  const { data, isError } = useInvoice("inv-1");
  if (isError) return <p>Invoice not found.</p>;
  return data?.goodsStillOut ? (
    <GoodsStillOutSign invoiceId="inv-1" goods={data.goodsStillOut} mayPutBack />
  ) : null;
};
describe("the question opens on a fresh read", () => {
  const answer = (from: number, seen = 0) => ({
    data: { goodsStillOut: goodsOf({ stock: [stockOf(from)], seen }) },
  });
  const appWide = jest.fn(); // the toast of the app's own error handler
  beforeEach(() => appWide.mockReset());
  afterEach(() => onlineManager.setOnline(true));
  /** The page's own toasts on screen. */
  const said = () => [...document.querySelectorAll("ol > li")];
  /** Over the app's own error handler. The page read 90; the next read waits for its answer. */
  const page = async () => {
    get.mockResolvedValueOnce(answer(90));
    renderWithProviders(<Page />, { queryClient: queryClientWithGlobalErrorToast(appWide) });
    await screen.findByRole("button", { name: "Put goods back in stock" });
    let settle!: { arrive: (v: unknown) => void; fail: (e: Error) => void };
    get.mockReturnValueOnce(
      new Promise((arrive, fail) => {
        settle = { arrive, fail };
      }),
    );
    return settle;
  };

  it("W-10 a slow read: busy and closed, then open on the new figure only", async () => {
    const read = await page();
    const seen: string[] = []; // every text the question ever showed
    const watch = new MutationObserver(() => {
      const text = screen.queryByRole("dialog")?.textContent;
      if (text) seen.push(text);
    });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    fireEvent.click(button());
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(button()).toBeDisabled();
    expect(screen.queryByRole("dialog")).toBeNull();
    read.arrive(answer(100));
    expect(await screen.findByRole("dialog")).toHaveTextContent("stock goes from 100 to 110.");
    watch.disconnect();
    expect(seen.join()).not.toContain("from 90 to 100");
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ["a failed read", true],
    ["offline", false],
  ])(
    "W-11 %s: closed, said once, the sign stays, and the next press works",
    async (_name, online) => {
      const read = await page();
      onlineManager.setOnline(online);
      fireEvent.click(button());
      read.fail(new Error("Network Error"));
      expect(await screen.findByText("Couldn't read the stock. Try again.")).toBeInTheDocument();
      expect(said()).toHaveLength(1);
      expect(appWide).not.toHaveBeenCalled(); // one message
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() => expect(button()).toBeEnabled());
      get.mockResolvedValueOnce(answer(100));
      expect(await open()).toHaveTextContent("stock goes from 100 to 110.");
    },
  );

  it("W-12 goods that went back meanwhile: no question, said, and the sign goes", async () => {
    const read = await page();
    fireEvent.click(button());
    read.arrive({ data: { goodsStillOut: null } });
    expect(
      await screen.findByText(
        "These goods are already back, or the sale or its stock changed. This press moved nothing. Check the stock.",
      ),
    ).toBeInTheDocument();
    await waitFor(noButton);
    expect(said()).toHaveLength(1);
    expect(appWide).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("W-16 the press carries what its own question had seen, not the page's older read", async () => {
    post.mockResolvedValue({ data: {} });
    const read = await page();
    read.arrive(answer(100, 3));
    get.mockResolvedValue(answer(100, 3));
    await press();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ seen: 3 });
  });

  it("W-14 a READ_ONLY read the app already told: the sign says nothing more", async () => {
    const read = await page();
    fireEvent.click(button());
    read.fail(refusal(403, "READ_ONLY"));
    await waitFor(() => expect(button()).toBeEnabled());
    expect(appWide).toHaveBeenCalledTimes(1);
    expect(said()).toHaveLength(0);
  });

  it.each([
    ["a lost answer", new Error("Network Error"), /^We don't know yet whether the goods went back/],
    ["busy", refusal(503, "LOCK_UNAVAILABLE"), /^We don't know yet whether the goods went back/],
    [
      "a sale that changed",
      refusal(409),
      /^The sale or its stock changed, so your press did nothing/,
    ],
  ])("W-17 %s on the put back: one message", async (_name, err, text) => {
    const read = await page();
    read.arrive(answer(90));
    get.mockResolvedValue(answer(90)); // a 409 reads the page again
    post.mockRejectedValueOnce(err);
    await press();
    await waitFor(() => expect(said()).toHaveLength(1));
    expect(said()[0]).toHaveTextContent(text);
    expect(appWide).not.toHaveBeenCalled();
  });

  it("W-13 a double press reads once and opens it once", async () => {
    const read = await page();
    const twice = button();
    fireEvent.click(twice);
    fireEvent.click(twice);
    read.arrive(answer(100));
    await screen.findByRole("dialog");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(2); // the page's and the question's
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
