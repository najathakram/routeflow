import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";
import { RETURN_SAVE_BLOCKED } from "../_components/use-order-inline-return-save";

// #2406 — order-edit host: the edit-mode Returns section folds an inline return into the SAME
// PATCH /orders/:id/items write. Modeled on page.selling-restricted.test.tsx's transport-level
// mocking (apiClient.get/patch/post), so the real hooks (useOrder, useUpdateOrderItems,
// useHasAddon, useReturns…) all run for real against a mocked HTTP boundary.
const toast = jest.fn();
const get = jest.fn();
const patch = jest.fn();
const post = jest.fn();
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
    post: (...a: unknown[]) => post(...a),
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

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("OPERATOR"); // B1134: the action bar is staff-only
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    if (url === "/tenants/me/addons")
      return Promise.resolve({ data: { addons: ["orders_inline_returns"] } });
    if (url === "/returns")
      return Promise.resolve({
        data: { data: [], meta: { total: 0, page: 1, limit: 50, totalPages: 0 } },
      });
    if (url === "/credit-notes")
      return Promise.resolve({
        data: { data: [], meta: { total: 0, page: 1, limit: 100, totalPages: 0 } },
      });
    // Everything else this page happens to fetch on mount (customer prices, margin config,
    // tracked categories…) is array-shaped or absent — never paginated.
    return Promise.resolve({ data: [] });
  });
  patch.mockResolvedValue({ data: { ...order, lineItems: order.lineItems } });
  post.mockResolvedValue({ data: QUOTE_REPLY }); // the quote the section asks for by itself
});

async function enterEditModeAndOpenReturns({ draft = false, reason = true } = {}) {
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  // A DRAFT auto-enters edit mode (page.tsx draftAutoEntered) — there is no Edit Items click.
  if (!draft) fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  fireEvent.click(await screen.findByRole("button", { name: /^returns$/i }));
  // The line hydrates from the order's own line items (entryOrderId = order.id) — "Widget"
  // also appears in the page's own editable Line Items list above, so wait for TWO matches
  // rather than a single (ambiguous) one.
  await waitFor(() => expect(screen.getAllByText("Widget").length).toBeGreaterThanOrEqual(2));
  fireEvent.change(screen.getByLabelText(/^pieces$/i), { target: { value: "3" } });
  if (reason) {
    fireEvent.change(screen.getByLabelText(/reason for all items/i), {
      target: { value: "DAMAGED" },
    });
  }
}

const QUOTE_REPLY = {
  chunks: [],
  subtotal: 0,
  taxAmount: 0,
  categoryTax: 0,
  total: 0,
  productBreakdown: {},
};

// R-1: no "Get quote" — the section asks by itself 350 ms after the last change to the lines. Waits for that ask, then for
// its answer to be on screen (the summary stops being busy), so the draft is quoted when the test saves.
async function waitForCurrentQuote() {
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith("/returns/inline/quote", expect.anything()),
  );
  await waitFor(() =>
    expect(screen.getByTestId("return-summary")).toHaveAttribute("aria-busy", "false"),
  );
}

describe("order detail edit mode — Returns section (#2406)", () => {
  it("addon off ⇒ no Returns section in edit mode", async () => {
    get.mockImplementation((url: string) => {
      if (url === "/orders/o1") return Promise.resolve({ data: order });
      if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
      if (url === "/returns")
        return Promise.resolve({
          data: { data: [], meta: { total: 0, page: 1, limit: 50, totalPages: 0 } },
        });
      if (url === "/credit-notes")
        return Promise.resolve({
          data: { data: [], meta: { total: 0, page: 1, limit: 100, totalPages: 0 } },
        });
      return Promise.resolve({ data: [] });
    });
    render(
      <Providers>
        <OrderDetailPage />
      </Providers>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
    await screen.findByRole("button", { name: /^save changes$/i });
    expect(screen.queryByRole("button", { name: /^returns$/i })).not.toBeInTheDocument();
  });

  it("a quoted return is saved via PATCH .../items as inlineReturn, without customerId/orderId", async () => {
    await enterEditModeAndOpenReturns();

    await waitForCurrentQuote();

    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    const [, body] = patch.mock.calls[0];
    expect(body.inlineReturn).toBeDefined();
    expect(body.inlineReturn.items).toEqual([{ productId: "p1", qty: 1, boxes: 0, pieces: 3 }]);
    expect(body.inlineReturn.reason).toBe("DAMAGED");
    expect(body.inlineReturn).not.toHaveProperty("customerId");
    expect(body.inlineReturn).not.toHaveProperty("orderId");
  });

  it("a quote still being worked out blocks the save: toast, nothing sent", async () => {
    post.mockImplementation(() => new Promise(() => {})); // the quote never answers
    await enterEditModeAndOpenReturns();
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/returns/inline/quote", expect.anything()),
    );

    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: RETURN_SAVE_BLOCKED["needs-quote"] }),
    );
    expect(patch).not.toHaveBeenCalled();
  });

  it("lines changed after the quote block the save until the new quote answers, then carry the new quantity", async () => {
    await enterEditModeAndOpenReturns();
    await waitForCurrentQuote();

    fireEvent.change(screen.getByLabelText(/^pieces$/i), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: RETURN_SAVE_BLOCKED["needs-quote"] }),
    );
    expect(patch).not.toHaveBeenCalled();

    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    await waitForCurrentQuote();
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1].inlineReturn.items).toEqual([
      { productId: "p1", qty: 1, boxes: 0, pieces: 4 },
    ]);
  });

  it("a draft nobody chose a reason for is saved under EXCESS_ORDER", async () => {
    await enterEditModeAndOpenReturns({ reason: false });
    await waitForCurrentQuote();
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1].inlineReturn.reason).toBe("EXCESS_ORDER");
  });

  const typePrice = (value: string) => {
    const box = screen.getByLabelText("Price each, Widget");
    fireEvent.change(box, { target: { value } });
    fireEvent.blur(box);
  };
  const previews = () => patch.mock.calls.filter(([, body]) => body.previewReturn);
  const saves = () => patch.mock.calls.filter(([, body]) => !body.previewReturn);

  it("W-3747: with a price typed the credit is asked of the save itself, and that same body is saved", async () => {
    await enterEditModeAndOpenReturns();
    await waitForCurrentQuote();
    expect(patch).not.toHaveBeenCalled(); // no change pending: the plain quote
    patch.mockResolvedValue({ data: { ...QUOTE_REPLY, subtotal: 5.4, total: 5.4 } });

    typePrice("1.8");
    await waitFor(() => expect(previews()).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("return-summary")).toHaveTextContent("$5.40"));
    expect(post.mock.calls.filter(([url]) => url === "/returns/inline/quote")).toHaveLength(1);

    patch.mockResolvedValue({ data: order });
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    const { previewReturn, ackSentRevert, inlineReturn, ...asked } = previews()[0][1];
    const { inlineReturn: returned, ...saved } = saves()[0][1];
    expect([previewReturn, ackSentRevert]).toEqual([true, true]);
    expect(asked).toEqual(saved);
    expect(asked.items).toEqual([expect.objectContaining({ id: "li-1", unitPrice: 1.8 })]);
    expect(inlineReturn.items).toEqual(returned.items);
  });

  it("W-3803: a price the save did not take is said once it is saved, the return with it", async () => {
    await enterEditModeAndOpenReturns();
    await waitForCurrentQuote();
    patch.mockImplementation((_url: string, body: any) =>
      Promise.resolve({ data: body.previewReturn ? QUOTE_REPLY : order }),
    ); // saved, and the line keeps its 2.00
    typePrice("1.8");
    await waitFor(() => expect(previews()).toHaveLength(1));
    await waitForCurrentQuote();
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    const title = "Saved, but the price stays as it was for Widget.";
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title, variant: "warning" }));
  });

  it("W-3747: a save the server refuses says so in the section, and Save still goes to its own dialogs", async () => {
    await enterEditModeAndOpenReturns();
    await waitForCurrentQuote();
    patch.mockRejectedValue(
      Object.assign(new Error("Request failed"), {
        response: { status: 409, data: { message: "This change cuts an invoice" } },
      }),
    );
    typePrice("1.8");
    await screen.findByText("This change cuts an invoice");
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(saves()).toHaveLength(1));
  });

  const refuse = (data: object, status = 409) =>
    Promise.reject(Object.assign(new Error("Request failed"), { response: { status, data } }));
  const whyAgain = () => screen.queryByLabelText(/^why credit widget again/i);

  it("W-3747: price first, then a return the preview refuses: the reason box shows, stays while typing and is saved", async () => {
    patch.mockImplementation((_url: string, body: any) =>
      body.previewReturn
        ? refuse({ message: "Its invoice must be updated first" })
        : Promise.resolve({ data: order }),
    );
    render(
      <Providers>
        <OrderDetailPage />
      </Providers>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
    typePrice("1.8");
    fireEvent.click(await screen.findByRole("button", { name: /^returns$/i }));
    const pieces = await screen.findByLabelText(/^pieces$/i);
    expect(whyAgain()).toBeNull();
    fireEvent.change(pieces, { target: { value: "3" } });
    await screen.findByText("Its invoice must be updated first");
    const box = whyAgain()!;
    for (const value of ["s", "second batch", "", "second batch"]) {
      fireEvent.change(box, { target: { value } });
      expect(whyAgain()).toBe(box);
    }
    expect(previews()).toHaveLength(1); // the reason asks for no new credit
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0][1].inlineReturn.items[0].alreadyReturnedReason).toBe("second batch");
  });

  it("W-3747: a save that asks why the goods are credited again opens the box, and the next save carries the reason", async () => {
    await enterEditModeAndOpenReturns();
    await waitForCurrentQuote();
    expect(whyAgain()).toBeNull();
    const code = "INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED";
    patch.mockImplementationOnce(() =>
      refuse({ code, message: "Add a reason", productId: "p1" }, 400),
    );
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(whyAgain()).not.toBeNull());
    fireEvent.change(whyAgain()!, { target: { value: "s" } });
    fireEvent.change(whyAgain()!, { target: { value: "second batch" } });
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves()[1][1].inlineReturn.items[0].alreadyReturnedReason).toBe("second batch");
  });

  it("a refusal (4xx) keeps edit mode open and shows the message near the Returns section", async () => {
    await enterEditModeAndOpenReturns();
    await waitForCurrentQuote();

    patch.mockRejectedValueOnce(
      Object.assign(new Error("Request failed"), {
        response: { status: 409, data: { message: "returnKey already used" } },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));

    await screen.findByTestId("order-return-refusal");
    expect(screen.getByTestId("order-return-refusal")).toHaveTextContent("returnKey already used");
    // Edit mode is still open — the Save button (and the Returns section) are still on screen.
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeInTheDocument();
  });

  it("a DRAFT's Publish Order carries the return too (never silently dropped)", async () => {
    const draft = { ...order, status: "DRAFT" };
    const base = get.getMockImplementation()!;
    get.mockImplementation((url: string) =>
      url === "/orders/o1" ? Promise.resolve({ data: draft }) : base(url),
    );
    patch.mockResolvedValue({ data: draft });
    await enterEditModeAndOpenReturns({ draft: true });
    // SA-484i: a return rides the save only once quoted.
    await waitForCurrentQuote();

    fireEvent.click(await screen.findByRole("button", { name: /publish order/i }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/orders/o1/items", expect.anything()));
    const [, body] = patch.mock.calls.find(([url]) => url === "/orders/o1/items")!;
    expect(body.inlineReturn).toBeDefined();
    expect(body.inlineReturn.reason).toBe("DAMAGED");
    expect(body.inlineReturn).not.toHaveProperty("customerId");
    expect(body.inlineReturn).not.toHaveProperty("orderId");
  });
});
