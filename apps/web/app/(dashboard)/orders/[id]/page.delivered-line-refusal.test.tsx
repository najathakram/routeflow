import * as React from "react";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-1762: lowering a DELIVERED line is refused (409 LINE_ALREADY_DELIVERED). The refusal stays on the page next to the
 * lines with a "Reopen order" action (the existing reopen flow), never only a toast that disappears. One label for the
 * action: the reason prompt it opens says "Reopen order" too, not "Return to Confirmed".
 */
const get = jest.fn();
let addons: string[] = [];
let returns: unknown[] = [];
const patch = jest.fn();
const mockToast = jest.fn();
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
  useToast: () => ({ toast: mockToast }),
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
  status: "DELIVERED",
  fulfillPath: "ROUTE",
  editWindow: { editable: true },
  urgent: false,
  subtotal: 10,
  tax: 0,
  total: 10,
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
      qty: 5,
      deliveredQty: 5,
      unitPrice: 2,
      status: "DELIVERED",
      lockedReason: "REOPEN_FIRST",
    },
  ],
};

const refusal = (message = "Reopen the order to correct delivered items.") =>
  Object.assign(new Error("Request failed with status code 409"), {
    response: { status: 409, data: { code: "LINE_ALREADY_DELIVERED", message } },
  });

const lowerAndSave = async (
  reason?: string,
  role: Parameters<typeof seedSession>[0] = "OPERATOR",
) => {
  seedSession(role);
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1")
      return Promise.resolve({
        data: reason
          ? { ...order, lineItems: [{ ...order.lineItems[0], lockedReason: reason }] }
          : order,
      });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons } });
    if (url === "/returns") return Promise.resolve({ data: { data: returns } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  fireEvent.change(await screen.findByRole("spinbutton", { name: /qty/i }), {
    target: { value: "3" },
  });
  fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
};

beforeEach(() => {
  addons = [];
  returns = [];
  jest.clearAllMocks();
  seedSession("OPERATOR");
});
afterEach(() => seedSession(null));

describe("W-1762: a refused edit of a delivered line", () => {
  it("(a) stays on the page with a Reopen order action", async () => {
    patch.mockRejectedValueOnce(refusal());
    await lowerAndSave();
    const note = await screen.findByTestId("delivered-line-refusal");
    expect(note).toHaveTextContent(/Reopen the order to correct delivered items/);
    expect(note).toHaveTextContent(/Nothing was saved/i);
    expect(within(note).getByRole("button", { name: "Reopen order" })).toBeInTheDocument();
  });

  it("(b) Reopen order runs the existing reopen flow (reason, then PATCH status CONFIRMED)", async () => {
    patch
      .mockRejectedValueOnce(refusal())
      .mockResolvedValueOnce({ data: { ...order, status: "CONFIRMED" } });
    await lowerAndSave();
    const note = await screen.findByTestId("delivered-line-refusal");
    fireEvent.click(within(note).getByRole("button", { name: "Reopen order" }));
    fireEvent.change(await screen.findByPlaceholderText(/Customer called/), {
      target: { value: "office correction" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1][0]).toMatch(/\/orders\/o1\/status/);
    expect(patch.mock.calls[1][1]).toMatchObject({ status: "CONFIRMED" });
  });

  it("(c) the Reopen order prompt never says Return to Confirmed", async () => {
    patch.mockRejectedValueOnce(refusal());
    await lowerAndSave();
    fireEvent.click(
      within(await screen.findByTestId("delivered-line-refusal")).getByRole("button", {
        name: "Reopen order",
      }),
    );
    expect(await screen.findByRole("heading", { name: "Reopen order" })).toBeInTheDocument();
    expect(screen.queryByText(/Return to Confirmed/)).toBeNull();
  });

  it.each([
    ["ROLE", "Delivered. This line can't be changed or removed. Add a note if needed."],
    [
      "ROUTE",
      "A driver delivered this item, so this line can't be changed yet. For less, give a credit memo. For more, add a new order.",
    ],
  ])("%s refusal shows the server's reason and no Reopen order button", async (reason, message) => {
    patch.mockRejectedValueOnce(refusal("raw server text that must not show"));
    await lowerAndSave(reason);
    const note = await screen.findByTestId("delivered-line-refusal");
    expect(note).toHaveTextContent(message);
    expect(note).not.toHaveTextContent(/raw server text/);
    expect(within(note).queryByRole("button", { name: "Reopen order" })).toBeNull();
    expect(screen.queryByText(/To change it, reopen the order/)).toBeNull();
  });

  it.each([
    ["ROUTE", ["orders_inline_returns"], true],
    ["ROUTE", [], false],
    ["RETURN", ["orders_inline_returns"], false],
    ["REOPEN_FIRST", ["orders_inline_returns"], false],
  ])("W-3624: %s with add-ons %j: Record a return %s", async (reason, on, offered) => {
    addons = on as string[];
    patch.mockRejectedValueOnce(refusal());
    await lowerAndSave(reason as string);
    const note = await screen.findByTestId("delivered-line-refusal");
    const button = within(note).queryByRole("button", { name: "Record a return" });
    if (!offered) {
      expect(button).toBeNull();
      expect(note).not.toHaveTextContent(/record a return/i);
      return;
    }
    expect(note).toHaveTextContent(/If items came back, record a return\./);
    fireEvent.click(button!);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it.each(["ROUTE", "REOPEN_FIRST"])(
    "W-3624: %s is one message: the note, and no toast",
    async (reason) => {
      patch.mockRejectedValueOnce(refusal());
      await lowerAndSave(reason);
      expect(await screen.findByTestId("delivered-line-refusal")).toHaveTextContent(
        /Nothing was saved\..* Undelivered lines can still be edited\./, // what the toast said
      );
      expect(mockToast).not.toHaveBeenCalled();
    },
  );

  it("W-3624: an order with a return names it and links to the live one; no Reopen order, no extra request", async () => {
    const ret = { refundAmount: null, creditNoteId: null, items: [] };
    returns = [
      { ...ret, id: "r1", returnNumber: "RET-1", status: "CANCELLED" },
      { ...ret, id: "r2", returnNumber: "RET-2", status: "RECEIVED" },
    ];
    patch.mockRejectedValueOnce(refusal());
    await lowerAndSave("RETURN");
    const note = await screen.findByTestId("delivered-line-refusal");
    expect(note).toHaveTextContent(/This order has a return, so this line can't be changed yet\./);
    expect(within(note).getByRole("link", { name: "Open the return" })).toHaveAttribute(
      "href",
      "/returns/r2",
    );
    expect(within(note).queryByRole("button", { name: "Reopen order" })).toBeNull();
    expect(get.mock.calls.filter(([url]) => url === "/returns")).toHaveLength(1); // the page's own list
  });

  // Save sits in the sticky bar, far below the note on a long order: with no toast, the note has to come to the person.
  it("W-3624: every refusal, the same one twice too, brings the note into view and focuses it", async () => {
    const scroll = jest.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      patch.mockRejectedValueOnce(refusal()).mockRejectedValueOnce(refusal());
      await lowerAndSave("ROUTE");
      const note = await screen.findByTestId("delivered-line-refusal");
      await waitFor(() => expect(note).toHaveFocus());
      const atNote = () => scroll.mock.contexts.filter((el) => el === note).length;
      expect(atNote()).toBe(1);
      const save = screen.getByRole("button", { name: /^save changes$/i });
      save.focus();
      fireEvent.click(save);
      await waitFor(() => expect(atNote()).toBe(2));
      expect(note).toHaveFocus();
      expect(mockToast).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("W-3624: any other refusal of the save still has its toast", async () => {
    patch.mockRejectedValueOnce({ response: { status: 500, data: {} } });
    await lowerAndSave();
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("delivered-line-refusal")).toBeNull();
  });

  it("names the refused line and shows one Reopen order button while the note is up", async () => {
    patch.mockRejectedValueOnce(refusal());
    await lowerAndSave();
    const note = await screen.findByTestId("delivered-line-refusal");
    expect(note).toHaveTextContent(/^Widget:/);
    expect(screen.getAllByRole("button", { name: "Reopen order" })).toHaveLength(1);
  });

  it("the note is gone after a reopen and a second save", async () => {
    patch
      .mockRejectedValueOnce(refusal())
      .mockResolvedValueOnce({ data: { ...order, status: "CONFIRMED" } })
      .mockResolvedValueOnce({ data: { ...order, status: "CONFIRMED" } });
    await lowerAndSave();
    fireEvent.click(
      within(await screen.findByTestId("delivered-line-refusal")).getByRole("button", {
        name: "Reopen order",
      }),
    );
    fireEvent.change(await screen.findByPlaceholderText(/Customer called/), {
      target: { value: "office correction" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(screen.queryByTestId("delivered-line-refusal")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(3));
    expect(screen.queryByTestId("delivered-line-refusal")).toBeNull();
  });

  it("Cancel after the refusal brings the top Reopen order button back", async () => {
    patch.mockRejectedValueOnce(refusal());
    await lowerAndSave();
    await screen.findByTestId("delivered-line-refusal");
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    await waitFor(() => expect(screen.queryByTestId("delivered-line-refusal")).toBeNull());
    expect(screen.getAllByRole("button", { name: "Reopen order" })).toHaveLength(1);
  });
});
