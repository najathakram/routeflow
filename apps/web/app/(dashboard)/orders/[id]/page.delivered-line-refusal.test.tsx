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
const mockDismiss = jest.fn();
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
  useToast: () => ({ toast: mockToast, dismiss: mockDismiss }),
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

  describe("W-3624: Save after Reopen order, the editor still open", () => {
    const gum = { ...order.lineItems[0], id: "li-2", productId: "p2" };
    gum.product = { id: "p2", name: "Gum", unit: "each", unitsPerBox: null };
    const locked = { lineEditMode: "LOCKED", lockedReason: "REOPEN_FIRST" };
    const correct = { lineEditMode: "CORRECT", lockedReason: null, correctionBasis: "OFFICE" };
    const now = (status: string, mode: object, lines: object[] = [order.lineItems[0], gum]) => ({
      ...order,
      status,
      revisionNumber: 1,
      lineItems: lines.map((l) => ({ ...l, ...mode })),
    });
    const scroll = Element.prototype.scrollIntoView; // jsdom has none; an added line scrolls to itself
    beforeAll(() => void (Element.prototype.scrollIntoView = jest.fn()));
    afterAll(() => void (Element.prototype.scrollIntoView = scroll));

    /** What GET /orders/o1 answers; the reopen changes it, as on the server. */
    let served: () => Promise<{ data: unknown }>;
    const qty = (at: number) => screen.getAllByRole("spinbutton", { name: /qty/i })[at];
    const type = (at: number, value: string) => fireEvent.change(qty(at), { target: { value } });
    const save = () => fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    const itemsSent = () =>
      patch.mock.calls.filter(([url]) => url === "/orders/o1/items").map(([, body]) => body);

    const openEditor = async (opened: object = now("DELIVERED", locked)) => {
      seedSession("TENANT_ADMIN");
      served = () => Promise.resolve({ data: opened });
      get.mockImplementation((url: string) =>
        url === "/orders/o1" ? served() : Promise.resolve({ data: [] }),
      );
      patch.mockReset();
      let reopened = false;
      patch.mockImplementation((url: string) => {
        if (url === "/orders/o1/status") {
          reopened = true;
          served = () => Promise.resolve({ data: now("CONFIRMED", correct) });
          return served();
        }
        return reopened ? served() : Promise.reject(refusal());
      });
      render(
        <Providers>
          <OrderDetailPage />
        </Providers>,
      );
      fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
      await screen.findAllByRole("spinbutton", { name: /qty/i });
    };
    const confirmReopen = async (button: HTMLElement) => {
      fireEvent.click(button);
      fireEvent.change(await screen.findByPlaceholderText(/Customer called/), {
        target: { value: "office correction" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    };
    const reopenInNote = async () => {
      const note = await screen.findByTestId("delivered-line-refusal");
      await confirmReopen(within(note).getByRole("button", { name: "Reopen order" }));
    };
    const reopenDone = () =>
      waitFor(() => expect(screen.queryByPlaceholderText(/Customer called/)).toBeNull());

    it("sends the typed quantity as a correction of what was delivered", async () => {
      await openEditor();
      type(0, "3");
      save();
      await reopenInNote();
      await reopenDone();
      expect(qty(0)).toHaveValue(3);
      save();
      await waitFor(() => expect(itemsSent()).toHaveLength(2));
      expect(itemsSent()[0].items[0]).not.toHaveProperty("correctDelivered");
      expect(itemsSent()[1].items).toEqual([
        expect.objectContaining({ id: "li-1", qty: 3, correctDelivered: true }),
      ]);
      expect(itemsSent()[1].expectedRevisionNumber).toBe(1);
    });

    it("keeps a second change typed after the reopen", async () => {
      await openEditor();
      type(0, "3");
      save();
      await reopenInNote();
      await reopenDone();
      type(1, "4");
      save();
      await waitFor(() => expect(itemsSent()).toHaveLength(2));
      expect(itemsSent()[1].items).toEqual([
        expect.objectContaining({ id: "li-1", qty: 3, correctDelivered: true }),
        expect.objectContaining({ id: "li-2", qty: 4, correctDelivered: true }),
      ]);
    });

    /** The one message Reload has, naming the lines put back. */
    const namedBack = () =>
      mockToast.mock.calls.filter(([t]) =>
        /^Put back as it was, already delivered: Gum$/.test(t.title),
      ).length;
    const bin = () => fireEvent.click(screen.getByRole("button", { name: "Remove Gum" }));
    const answer = async (word: "Take off" | "Keep") => {
      const ask = await screen.findByRole("alertdialog", { name: "Take Gum off this order?" });
      fireEvent.click(within(ask).getByRole("button", { name: word }));
    };

    it("keeps a line added; a line removed before is back on the list, named, and asked again", async () => {
      await openEditor();
      bin();
      fireEvent.click(screen.getByRole("button", { name: "Add custom item" }));
      const name = screen.getByPlaceholderText(/Pallet delivery/);
      const form = within(name.closest<HTMLElement>(".flex-wrap")!);
      fireEvent.change(name, { target: { value: "Pallet fee" } });
      fireEvent.change(form.getByPlaceholderText("0.00"), { target: { value: "15" } });
      fireEvent.click(form.getByRole("button", { name: "Add" }));
      save();
      await reopenInNote();
      await reopenDone();
      expect(namedBack()).toBe(1);
      bin();
      await answer("Take off");
      save();
      await waitFor(() => expect(itemsSent()).toHaveLength(2));
      expect(itemsSent()[1].items).toContainEqual({ id: "li-2", action: "DELETE", deliveredTo: 0 });
      expect(itemsSent()[1].items).toContainEqual(
        expect.objectContaining({ name: "Pallet fee", qty: 1, unitPrice: 15 }),
      );
      expect(itemsSent()[1].items).toHaveLength(2);
    });

    it("the Undo of an earlier removal goes with the reopen: the line is back already", async () => {
      await openEditor();
      mockToast.mockReturnValueOnce("undo-gum");
      bin();
      await confirmReopen(screen.getByRole("button", { name: "Reopen order" }));
      await reopenDone();
      expect(mockDismiss).toHaveBeenCalledWith("undo-gum");
      expect(screen.getByRole("button", { name: "Remove Gum" })).toBeInTheDocument();
    });

    it("a colleague's change met by my own reopen is said, and Reload lays my edit on it", async () => {
      await openEditor();
      type(0, "3");
      const theirs = now("CONFIRMED", correct, [order.lineItems[0], { ...gum, qty: 9 }]);
      patch.mockImplementationOnce(() => {
        served = () => Promise.resolve({ data: { ...theirs, revisionNumber: 2 } });
        return served();
      });
      await confirmReopen(screen.getByRole("button", { name: "Reopen order" }));
      const notice = await screen.findByTestId("order-stale-notice");
      expect(qty(1)).toHaveValue(5);
      fireEvent.click(within(notice).getByRole("button", { name: "Reload" }));
      await waitFor(() => expect(qty(1)).toHaveValue(9));
      expect(qty(0)).toHaveValue(3);
      expect(screen.queryByTestId("order-stale-notice")).toBeNull();
    });

    it("delivered by a colleague while I edit: Reload, then the note with Reopen order", async () => {
      await openEditor(
        now("CONFIRMED", { lineEditMode: "EDIT", deliveredQty: 0, lockedReason: null }),
      );
      type(0, "3");
      served = () => Promise.resolve({ data: now("DELIVERED", locked) });
      save();
      const notice = await screen.findByTestId("order-stale-notice");
      expect(mockToast).not.toHaveBeenCalled();
      fireEvent.click(within(notice).getByRole("button", { name: "Reload" }));
      await waitFor(() => expect(screen.queryByTestId("order-stale-notice")).toBeNull());
      expect(screen.queryByTestId("delivered-line-refusal")).toBeNull();
      expect(qty(0)).toHaveValue(3);
      save();
      const note = await screen.findByTestId("delivered-line-refusal");
      expect(within(note).getByRole("button", { name: "Reopen order" })).toBeInTheDocument();
    });

    it("a line I removed and a driver delivered is back after Reload; the rest saves", async () => {
      const free = { lineEditMode: "EDIT", deliveredQty: 0, lockedReason: null };
      await openEditor(now("OUT_FOR_DELIVERY", free));
      type(0, "3");
      bin();
      const part = now("PARTIALLY_DELIVERED", free);
      Object.assign(part.lineItems[1], locked, { deliveredQty: 5, lockedReason: "ROUTE" });
      served = () => Promise.resolve({ data: part });
      save();
      const notice = await screen.findByTestId("order-stale-notice");
      fireEvent.click(within(notice).getByRole("button", { name: "Reload" }));
      await waitFor(() => expect(namedBack()).toBe(1));
      save();
      await waitFor(() => expect(itemsSent()).toHaveLength(2));
      expect(itemsSent()[1].items).toEqual([expect.objectContaining({ id: "li-1", qty: 3 })]);
    });

    it.each([
      ["DELIVERED", "ROLE", "12", 0], // the office delivered it: the server takes the count from staff
      ["PARTIALLY_DELIVERED", "ROUTE", "5", 1], // a driver delivered it: the line is shut
    ])(
      "%s since (%s): after Reload the count typed on Gum is %s",
      async (to, reason, left, named) => {
        const free = { lineEditMode: "EDIT", deliveredQty: 0, lockedReason: null };
        await openEditor(now("OUT_FOR_DELIVERY", free));
        type(1, "12");
        const fresh = now(to, free);
        Object.assign(fresh.lineItems[1], locked, { deliveredQty: 5, lockedReason: reason });
        served = () => Promise.resolve({ data: fresh });
        save();
        const notice = await screen.findByTestId("order-stale-notice");
        fireEvent.click(within(notice).getByRole("button", { name: "Reload" }));
        await waitFor(() => expect(screen.queryByTestId("order-stale-notice")).toBeNull());
        if (named) expect(screen.queryByDisplayValue("12")).toBeNull();
        else expect(qty(1)).toHaveValue(Number(left));
        expect(namedBack()).toBe(named);
      },
    );

    it("part delivered since, same lock reason: after Reload the count typed on Gum is back", async () => {
      const free = { lineEditMode: "EDIT", deliveredQty: 0, lockedReason: null };
      const at = (status: string) => {
        const o = now(status, free);
        Object.assign(o.lineItems[1], locked, { deliveredQty: 5, lockedReason: "UNIT" });
        return o;
      };
      await openEditor(at("OUT_FOR_DELIVERY"));
      type(1, "12");
      const changed = { status: 409, data: { code: "ORDER_REVISION_STALE" } };
      patch.mockImplementation(() => Promise.reject({ response: changed }));
      served = () => Promise.resolve({ data: at("PARTIALLY_DELIVERED") });
      save();
      const notice = await screen.findByTestId("order-stale-notice");
      fireEvent.click(within(notice).getByRole("button", { name: "Reload" }));
      await waitFor(() => expect(namedBack()).toBe(1));
      expect(screen.queryByDisplayValue("12")).toBeNull();
    });

    it("a line removed before and not answered again stays: the save never takes it off", async () => {
      await openEditor();
      type(0, "3");
      bin();
      await confirmReopen(screen.getByRole("button", { name: "Reopen order" }));
      await reopenDone();
      save();
      await waitFor(() => expect(itemsSent()).toHaveLength(1));
      expect(itemsSent()[0].items).toEqual([
        expect.objectContaining({ id: "li-1", qty: 3, correctDelivered: true }),
      ]);
    });

    it("a line removed after the reopen asks first; no keeps it, yes takes it off", async () => {
      await openEditor();
      type(0, "3");
      await confirmReopen(screen.getByRole("button", { name: "Reopen order" }));
      await reopenDone();
      expect(mockToast).not.toHaveBeenCalled();
      bin();
      await answer("Keep");
      expect(screen.getByRole("button", { name: "Remove Gum" })).toBeInTheDocument();
      save();
      await waitFor(() => expect(itemsSent()).toHaveLength(1));
      expect(itemsSent()[0].items).toEqual([expect.objectContaining({ id: "li-1", qty: 3 })]);
    });

    it("'Not available' before is undone and named; after, the button is not offered", async () => {
      await openEditor();
      fireEvent.click(screen.getAllByRole("button", { name: "Not available" })[1]);
      type(0, "3");
      await confirmReopen(screen.getByRole("button", { name: "Reopen order" }));
      await reopenDone();
      expect(namedBack()).toBe(1);
      expect(screen.queryByText("Not available")).toBeNull();
      expect(screen.queryByRole("button", { name: "Substitute" })).toBeNull();
      save();
      await waitFor(() => expect(itemsSent()).toHaveLength(1));
      expect(itemsSent()[0].items).toEqual([expect.objectContaining({ id: "li-1", qty: 3 })]);
    });

    it("a typed count on a delivered line says what it changes", async () => {
      await openEditor();
      type(0, "3");
      const note = /Changing this corrects what was delivered/;
      expect(screen.queryByText(note)).toBeNull();
      await confirmReopen(screen.getByRole("button", { name: "Reopen order" }));
      await reopenDone();
      expect(screen.getAllByText(note)).toHaveLength(2);
      expect(qty(0)).toHaveValue(3);
    });

    it("an order that can't be read again keeps the typed lines and offers Reload", async () => {
      await openEditor();
      type(0, "3");
      bin();
      patch.mockImplementationOnce(() => {
        served = () => Promise.reject({ response: { status: 500, data: {} } });
        return Promise.resolve({ data: {} });
      });
      await confirmReopen(screen.getByRole("button", { name: "Reopen order" }));
      const notice = await screen.findByTestId("order-stale-notice", {}, { timeout: 4000 });
      expect(qty(0)).toHaveValue(3);
      expect(screen.queryByRole("button", { name: "Remove Gum" })).toBeNull();
      served = () => Promise.resolve({ data: now("CONFIRMED", correct) });
      fireEvent.click(within(notice).getByRole("button", { name: "Reload" }));
      await waitFor(() => expect(namedBack()).toBe(1));
      expect(qty(0)).toHaveValue(3);
      expect(screen.queryByTestId("order-stale-notice")).toBeNull();
    });

    it("works the same when reopened from the page header", async () => {
      await openEditor();
      type(0, "3");
      await confirmReopen(screen.getByRole("button", { name: "Reopen order" }));
      await reopenDone();
      save();
      await waitFor(() => expect(itemsSent()).toHaveLength(1));
      expect(itemsSent()[0].items).toEqual([
        expect.objectContaining({ id: "li-1", qty: 3, correctDelivered: true }),
      ]);
    });

    it("the prompt stays up until the reopened order is read, so Save can't go out on the old one", async () => {
      await openEditor();
      type(0, "3");
      save();
      await screen.findByTestId("delivered-line-refusal");
      let arrive = () => {};
      patch.mockImplementationOnce(() => {
        served = () =>
          new Promise((resolve) => {
            arrive = () => resolve({ data: now("CONFIRMED", correct) });
          });
        return Promise.resolve({ data: {} });
      });
      await reopenInNote();
      await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.getByPlaceholderText(/Customer called/)).toBeInTheDocument();
      arrive();
      await reopenDone();
    });

    it("a refused or cancelled reopen leaves the editor and the typed values", async () => {
      await openEditor();
      type(0, "3");
      save();
      const note = await screen.findByTestId("delivered-line-refusal");
      patch.mockRejectedValueOnce({ response: { status: 409, data: {} } });
      await reopenInNote();
      await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
      const cancel = within(
        screen.getByPlaceholderText(/Customer called/).closest<HTMLElement>(".fixed")!,
      ).getByRole("button", { name: "Cancel" });
      await waitFor(() => expect(cancel).toBeEnabled());
      fireEvent.click(cancel);
      await reopenDone();
      expect(note).toBeInTheDocument();
      expect(qty(0)).toHaveValue(3);
    });

    it("someone else's change meanwhile still says so and keeps the typed values", async () => {
      await openEditor();
      type(0, "3");
      save();
      await reopenInNote();
      await reopenDone();
      patch.mockRejectedValueOnce({
        response: { status: 409, data: { code: "ORDER_REVISION_STALE" } },
      });
      save();
      expect(await screen.findByTestId("order-stale-notice")).toHaveTextContent(
        /changed since you opened it/,
      );
      expect(itemsSent()[1].expectedRevisionNumber).toBe(1);
      expect(qty(0)).toHaveValue(3);
    });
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
