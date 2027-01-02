import * as React from "react";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * P-4: `409 ORDER_EDIT_WOULD_OVERPAY`. Saving an edit shows the page's own notice and NO global toast;
 * the same 409 arriving outside edit mode (no notice on screen) must still reach the user as the single
 * global toast. The real global MutationCache handler (app/providers.tsx) is in play.
 */
const toast = jest.fn();
const get = jest.fn();
const patch = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/orders/o1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

const order = {
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Retail" },
  status: "PENDING",
  fulfillPath: "ROUTE",
  urgent: false,
  subtotal: 20,
  tax: 0,
  total: 20,
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
      qty: 10,
      unitPrice: 2,
      status: "CONFIRMED",
    },
  ],
};
const overpay409 = {
  code: "ORDER_EDIT_WOULD_OVERPAY",
  message: "RAW SERVER TEXT",
  invoiceId: "inv-1",
  paid: 20,
  projectedTotal: 10,
  excess: 10,
};
const rejectOverpay = () =>
  patch.mockRejectedValueOnce(
    Object.assign(new Error("Request failed"), { response: { status: 409, data: overpay409 } }),
  );

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("OPERATOR");
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    if (url === "/tenants/me/addons")
      return Promise.resolve({ data: { addons: ["orders_inline_returns"] } });
    return Promise.resolve({ data: [] });
  });
});

const open = () =>
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );

describe("order detail — ORDER_EDIT_WOULD_OVERPAY", () => {
  it("on an edit save: the notice is shown and there is no global toast", async () => {
    rejectOverpay();
    open();
    fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
    await screen.findByRole("button", { name: /^save changes$/i });
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "5" } });
    fireEvent.click(await screen.findByRole("button", { name: /^save changes$/i }));
    const notice = await screen.findByTestId("order-overpay-notice");
    expect(notice).toHaveTextContent("$10.00");
    expect(notice).not.toHaveTextContent("RAW SERVER TEXT");
    expect(toast).not.toHaveBeenCalled();
  });

  it.each([
    ["the same edit", "5"],
    ["an edit changed since", "4"],
  ])(
    "W-3353: %s: the choice on screen goes along, and the server checks its figures",
    async (_n, qty) => {
      const correctPayment = { invoiceId: "inv-1", paymentId: "pay-1", from: 20, to: 10 };
      patch.mockRejectedValueOnce(
        Object.assign(new Error("Request failed"), {
          response: {
            status: 409,
            data: { ...overpay409, choices: { credit: 10, correctPayment } },
          },
        }),
      );
      patch.mockResolvedValue({ data: order });
      open();
      fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
      await screen.findByRole("button", { name: /^save changes$/i });
      fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "5" } });
      fireEvent.click(await screen.findByRole("button", { name: /^save changes$/i }));
      fireEvent.click(await screen.findByRole("radio", { name: /typed wrong/ }));
      fireEvent.change(screen.getByRole("spinbutton"), { target: { value: qty } });
      fireEvent.click(screen.getByRole("button", { name: "Save with this choice" }));
      await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
      const [first, second] = patch.mock.calls.map((c) => c[1]);
      expect(first).not.toHaveProperty("paidCut");
      const paidCut = { answer: "PAYMENT", paymentId: "pay-1", from: 20, to: 10 };
      expect(second).toStrictEqual(
        qty === "5" ? { ...first, paidCut } : { ...first, items: second.items, paidCut },
      );
    },
  );

  it("W-3353: a colleague saved the same change as credit: Reload closes the question", async () => {
    const correctPayment = { invoiceId: "inv-1", paymentId: "pay-1", from: 20, to: 10 };
    const refuse = (data: object) =>
      patch.mockRejectedValueOnce(
        Object.assign(new Error("Request failed"), { response: { status: 409, data } }),
      );
    refuse({ ...overpay409, choices: { credit: 10, correctPayment } });
    refuse({ code: "ORDER_REVISION_STALE" });
    patch.mockResolvedValue({ data: order });
    open();
    fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
    await screen.findByRole("button", { name: /^save changes$/i });
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "5" } });
    fireEvent.click(await screen.findByRole("button", { name: /^save changes$/i }));
    fireEvent.click(await screen.findByRole("radio", { name: /typed wrong/ }));
    const theirs = { ...order, revisionNumber: 2, lineItems: [{ ...order.lineItems[0], qty: 5 }] };
    get.mockImplementation((url: string) =>
      Promise.resolve({ data: url === "/orders/o1" ? theirs : [] }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save with this choice" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reload" }));
    await waitFor(() => expect(screen.queryByTestId("order-stale-notice")).toBeNull());
    expect(screen.queryByTestId("order-overpay-notice")).toBeNull();
    expect(toast).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(3));
    expect(patch.mock.calls[2][1]).not.toHaveProperty("paidCut"); // asked afresh, if the server needs it
  });

  it("W-3353: the page's own Save sends the choice on screen too", async () => {
    const correctPayment = { invoiceId: "inv-1", paymentId: "pay-1", from: 20, to: 10 };
    const data = { ...overpay409, choices: { credit: 10, correctPayment } };
    patch.mockRejectedValueOnce(
      Object.assign(new Error("Request failed"), { response: { status: 409, data } }),
    );
    patch.mockResolvedValue({ data: order });
    open();
    fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
    await screen.findByRole("button", { name: /^save changes$/i });
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "5" } });
    fireEvent.click(await screen.findByRole("button", { name: /^save changes$/i }));
    fireEvent.click(await screen.findByRole("radio", { name: /typed wrong/ }));
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1][1].paidCut).toMatchObject({ answer: "PAYMENT", from: 20, to: 10 });
  });

  it("outside edit mode: no notice, the single global toast fires with fixed copy", async () => {
    rejectOverpay();
    open();
    fireEvent.click(await screen.findByRole("button", { name: /confirm order/i }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0][0].title).toMatch(/overpaid/i);
    expect(JSON.stringify(toast.mock.calls[0][0])).not.toContain("RAW SERVER TEXT");
    expect(screen.queryByTestId("order-overpay-notice")).toBeNull();
  });
});

/** Every way the page saves an edit: the exact body sent and the words shown. Only a paid invoice under a lower price asks. */
describe("W-3353: each kind of edit on a paid, part paid and unpaid order", () => {
  const row = () => within(document.querySelector<HTMLElement>('[data-line-id="li-1"]')!);
  const type = (field: HTMLElement, value: string) => {
    fireEvent.change(field, { target: { value } });
    fireEvent.blur(field);
  };
  const priceBox = (name: RegExp) => row().getByLabelText(name, { selector: "input" });
  const EDITS: Record<string, { does: () => void; sends: object | null }> = {
    price: {
      does: () => type(priceBox(/price/i), "1.5"),
      sends: { qty: 10, unitPrice: 1.5, overrideReason: undefined },
    },
    quantity: {
      does: () => type(row().getByRole("spinbutton", { name: /^Qty/ }), "5"),
      sends: { qty: 5 },
    },
    note: {
      does: () => type(row().getByPlaceholderText(/Note for this line/), "back door"),
      sends: { notes: "back door" },
    },
    discount: {
      does: () => type(priceBox(/off \/ unit/), "0.5"),
      sends: { qty: 10, unitPrice: 1.5, overrideReason: undefined },
    },
    "no change": { does: () => {}, sends: null },
  };
  // the server's part: a lower price on the paid invoice is refused with the choices; a lower quantity it credits itself
  const asks = (state: string, kind: string) =>
    state === "paid" && (kind === "price" || kind === "discount");
  const credits = (state: string, kind: string) => state === "paid" && kind === "quantity";
  const correctPayment = { invoiceId: "inv-1", paymentId: "pay-1", from: 20, to: 15 };
  const refusal = { ...overpay409, projectedTotal: 15, excess: 5 };
  const restated = { invoiceId: "inv-1", invoiceNumber: "INV-x", creditCreated: 10 };

  const ROWS = ["paid", "part paid", "unpaid"].flatMap((state) =>
    Object.keys(EDITS).map((kind) => [state, kind] as const),
  );
  it.each(ROWS)("%s, %s", async (state, kind) => {
    const { does, sends } = EDITS[kind];
    if (asks(state, kind))
      patch.mockRejectedValueOnce(
        Object.assign(new Error("Request failed"), {
          response: {
            status: 409,
            data: { ...refusal, choices: { credit: 5, correctPayment } },
          },
        }),
      );
    patch.mockResolvedValue({
      data: credits(state, kind) ? { ...order, invoicesRestated: [restated] } : order,
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
    await screen.findByRole("button", { name: /^save changes$/i });
    does();
    fireEvent.click(await screen.findByRole("button", { name: /^save changes$/i }));
    await act(async () => {});
    const body = sends && {
      items: [{ id: "li-1", action: "UPDATE", ...sends }],
      replaceAll: false,
      expectedRevisionNumber: undefined, // the order carries no revision here
    };
    const sent = () => patch.mock.calls.map((c) => c[1]);
    if (!body) {
      expect([sent(), toast.mock.calls]).toStrictEqual([[], []]);
      return;
    }
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(sent()).toStrictEqual([body]);
    if (asks(state, kind)) {
      const notice = await screen.findByTestId("order-overpay-notice");
      expect(notice.textContent).toBe(
        "The customer paid $20.00. The new total is $15.00.Leave $5.00 as credit" +
          "The payment was typed wrong. Change it to $15.00Save with this choiceRecord a returnDismiss",
      );
      expect(within(notice).queryAllByRole("radio", { checked: true })).toEqual([]);
      fireEvent.click(within(notice).getByRole("radio", { name: /as credit/ }));
      fireEvent.click(screen.getByRole("button", { name: "Save with this choice" }));
      await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
      expect(sent()[1]).toStrictEqual({ ...body, paidCut: { answer: "CREDIT", credit: 5 } });
    } else {
      expect(screen.queryByTestId("order-overpay-notice")).toBeNull();
    }
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0][0]).toStrictEqual(
      credits(state, kind)
        ? {
            title: "Order updated",
            description: "$10.00 is now customer credit.",
            variant: "success",
          }
        : { title: "Order updated", variant: "success" },
    );
  });
});
