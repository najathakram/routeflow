import * as React from "react";
import { onlineManager } from "@tanstack/react-query";
import type { GoodsStillOut } from "@routeflow/types";
import {
  createTestQueryClient,
  fireEvent,
  renderWithProviders,
  screen,
  waitFor,
  within,
} from "@/test-utils/render";
import { queryClientWithGlobalErrorToast } from "@/test-utils/global-error-toast";
import { apiClient } from "@/lib/api-client";
import { useInvoice } from "@/lib/api/invoices";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { GoodsStillOutSign } from "./GoodsStillOut";
import { VoidConfirmModal } from "./_components/VoidReasonModals";

/** W-3319: the sign on a voided delivered sale's page, and the count it opens. */
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
const post = apiClient.post as jest.Mock;
const get = apiClient.get as jest.Mock;
beforeEach(() => {
  post.mockReset();
  get.mockReset();
  mockDenied = [];
});

type Row = GoodsStillOut["products"][number];
const row = (name: string, over: Partial<Row> = {}): Row => ({
  id: `p-${name}`,
  name: `Acme ${name}`,
  unit: "Piece",
  unitsPerBox: null,
  pieces: 10,
  held: 0,
  openCount: null,
  ...over,
});
const goodsOf = (over: Partial<GoodsStillOut> = {}): GoodsStillOut => ({
  orderId: "o1",
  orderNumber: "ORD-00001",
  reopened: false,
  products: [row("Widget")],
  ...over,
});
/** What a press reads: the invoice as it is now, and the product. */
const answers = (now: GoodsStillOut | null) =>
  get.mockImplementation(async (url: string) => {
    if (url === "/invoices/inv-1") return { data: { id: "inv-1", goodsStillOut: now } };
    if (url.startsWith("/products/"))
      return {
        data: { id: url.slice(10), name: "Acme Widget", unit: "Piece", currentStock: "90" },
      };
    return { data: [] };
  });
/** The sign as the page shows it: over the invoice in the cache. */
function Page() {
  const goods = useInvoice("inv-1").data?.goodsStillOut;
  return goods ? <GoodsStillOutSign invoiceId="inv-1" goods={goods} /> : <p>no sign</p>;
}
const page = (shown: GoodsStillOut, now: GoodsStillOut | null = shown, readOnly = false) => {
  answers(now);
  const queryClient = createTestQueryClient();
  queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  queryClient.setQueryData(["invoices", "inv-1"], { id: "inv-1", goodsStillOut: shown });
  renderWithProviders(
    <ReadOnlyGateProvider view={readOnly ? ({ status: "READ_ONLY" } as never) : null}>
      <Page />
    </ReadOnlyGateProvider>,
    { queryClient },
  );
  return queryClient;
};
const countButton = () => screen.queryByRole("button", { name: "Count Acme Widget" });
const press = () => fireEvent.click(countButton()!);
const form = () => screen.findByRole("dialog", { name: /Acme Widget/ });
const refusal = (status: number, code?: string) =>
  Object.assign(new Error("refused"), { response: { status, data: { code } } });
const LEAVE_OUT = /Leave out goods for orders that haven't gone out/;

describe("GoodsStillOutSign", () => {
  it("names each product in pieces and boxes, and says what to do", () => {
    page(
      goodsOf({
        products: [row("Widget"), row("Juice", { unit: "Case", unitsPerBox: 12, pieces: 30 })],
      }),
    );
    const text = screen.getByRole("status").textContent;
    expect(text).toContain("Voiding this invoice didn't put these goods back in stock:");
    expect(text).toContain("Acme Widget: 10 Piece");
    expect(text).toContain("Acme Juice: 30 pcs (");
    expect(text).toContain(
      "If they are on the shelf, count them: enter what is there now. If the customer kept them, do nothing.",
    );
    expect(text).toContain(
      "If you bill order ORD-00001 again or record a return on it, don't count them too.",
    );
    expect(screen.getByRole("link", { name: "Open order ORD-00001" })).toHaveAttribute(
      "href",
      "/orders/o1",
    );
  });

  it("P-1 Count opens the count with its reason filled in; saving sends it and reads the invoice again", async () => {
    post.mockResolvedValue({ data: { stockAfter: 100 } });
    page(goodsOf());
    press();
    const dialog = within(await form());
    expect(dialog.getByRole("radio", { name: "Set count" })).toBeChecked();
    expect(dialog.getByLabelText(/reason/i)).toHaveValue("COUNT_CORRECTION");
    fireEvent.change(dialog.getByRole("textbox", { name: /Piece/ }), { target: { value: "100" } });
    expect(dialog.getByTestId("count-preview")).toHaveTextContent("(was 90)");
    answers(null);
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("no sign")).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0].slice(0, 2)).toEqual([
      "/inventory/products/p-Widget/count",
      expect.objectContaining({ mode: "SET", reason: "COUNT_CORRECTION" }),
    ]);
  });

  it.each([
    [20, "RouteFlow already took them off: 20 Pieces right now."],
    [0, "RouteFlow already took them off."],
  ])(
    "P-2 %i held, as read by the press: Set count says to leave them out, Adjust doesn't",
    async (held, text) => {
      page(
        goodsOf({ products: [row("Widget", { held: 7 })] }),
        goodsOf({ products: [row("Widget", { held })] }),
      );
      press();
      const dialog = within(await form());
      expect(dialog.getByText(LEAVE_OUT).textContent).toMatch(new RegExp(`${text}$`));
      fireEvent.click(dialog.getByRole("radio", { name: "Adjust" }));
      expect(dialog.queryByText(LEAVE_OUT)).toBeNull();
    },
  );

  it("P-3 the press finds the product in an open count: no form, a link to that count", async () => {
    page(goodsOf(), goodsOf({ products: [row("Widget", { openCount: "c-1" })] }));
    press();
    expect(
      await screen.findByRole("link", { name: "In an open count. Enter it there." }),
    ).toHaveAttribute("href", "/inventory/stock-counts/c-1");
    expect(countButton()).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("P-3b the press finds it counted by someone else: no form, and it says so", async () => {
    page(goodsOf(), null);
    press();
    expect(
      await screen.findByText("These goods were counted, or the sale changed. Check the stock."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("no sign")).toBeInTheDocument();
  });

  it.each([
    ["on the page", goodsOf({ reopened: true }), false],
    ["at the press", goodsOf(), true],
  ])(
    "P-4 the order is open again, %s: no Count, and the way out",
    async (_name, shown, pressed) => {
      page(shown, goodsOf({ reopened: true }));
      if (pressed) press();
      expect(
        await screen.findByText(
          "Order ORD-00001 is open again, so these goods stay off your stock until it goes out. If it won't go out, set it to Delivered, void the invoice that makes, then count the goods here.",
        ),
      ).toBeInTheDocument();
      expect(countButton()).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(/on the shelf/)).toBeNull();
    },
  );

  it("P-5 no right to count stock: the goods are named, no button or link to a count", () => {
    mockDenied = ["CATALOG"];
    page(goodsOf({ products: [row("Widget"), row("Juice", { openCount: "c-1" })] }));
    expect(screen.getByText("Someone who can count stock can do this.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link", { name: /open count/ })).toBeNull();
  });

  it("P-6 12 products: 12 rows, each with its own Count of at least 44 px", () => {
    page(goodsOf({ products: Array.from({ length: 12 }, (_, i) => row(`Item ${i}`)) }));
    expect(screen.getAllByRole("listitem")).toHaveLength(12);
    const buttons = screen.getAllByRole("button", { name: /^Count Acme Item/ });
    expect(buttons).toHaveLength(12);
    buttons.forEach((b) => expect(b).toHaveClass("min-h-11"));
  });

  it("read-only: Count is off, with the reason", () => {
    page(goodsOf(), goodsOf(), true);
    expect(countButton()).toBeDisabled();
    expect(screen.getByTestId("read-only-line")).toBeInTheDocument();
  });

  describe("the read of a press fails", () => {
    afterEach(() => onlineManager.setOnline(true));
    it.each([
      ["offline", false],
      ["with a 500", true],
    ])("%s: said once, no form, and Count works again", async (_name, online) => {
      const appWide = jest.fn(); // the toast of the app's own error handler
      onlineManager.setOnline(online);
      get.mockRejectedValue(refusal(500));
      renderWithProviders(<GoodsStillOutSign invoiceId="inv-1" goods={goodsOf()} />, {
        queryClient: queryClientWithGlobalErrorToast(appWide),
      });
      press();
      expect(await screen.findAllByText("Couldn't read the stock. Try again.")).toHaveLength(1);
      expect(appWide).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() => expect(countButton()).toBeEnabled());
    });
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
