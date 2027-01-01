import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import type { Order } from "@/lib/api/orders";
import { UNCONFIRMED_COPY } from "@/lib/credit-note-error-copy";
import { OrderDateHeader, OrderDateRows } from "./OrderDateLine";

// W-1188: what the order shows. A dated sale reads as ONE pair "Dated … · entered …"; an undated one is unchanged.
const get = jest.fn();
const patch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => get(...a), patch: (...a: unknown[]) => patch(...a) },
}));

beforeEach(() => {
  jest.clearAllMocks();
  get.mockResolvedValue({ data: { timezone: "America/Chicago" } });
});

// entered Mon Nov 9 2026 4:12 PM Chicago = 22:12Z
const ENTERED = "2026-11-09T22:12:00.000Z";

describe("OrderDateHeader", () => {
  it("a backdated order is one line: Dated Fri, Nov 6 · entered Mon, Nov 9, 4:12 PM", async () => {
    renderWithProviders(
      <OrderDateHeader createdAt={ENTERED} orderDate="2026-11-06T00:00:00.000Z" />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("order-dated-line")).toHaveTextContent(
        "Dated Fri, Nov 6 · entered Mon, Nov 9, 4:12 PM",
      ),
    );
    expect(screen.queryByText(/^Created/)).toBeNull();
    expect(screen.queryByText(/Order date:/)).toBeNull();
  });

  it("a future-dated order says future", async () => {
    renderWithProviders(
      <OrderDateHeader createdAt={ENTERED} orderDate="2026-11-16T00:00:00.000Z" />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("order-dated-line")).toHaveTextContent(
        "Dated Mon, Nov 16 (future) · entered Mon, Nov 9, 4:12 PM",
      ),
    );
  });

  it("an undated order keeps Created", async () => {
    renderWithProviders(<OrderDateHeader createdAt={ENTERED} orderDate={null} />);
    expect(await screen.findByText(/^Created Nov 9, 2026/)).toBeInTheDocument();
    expect(screen.queryByTestId("order-dated-line")).toBeNull();
  });

  it("an order dated to its own entry day keeps Created and the plain Order date pill", async () => {
    renderWithProviders(
      <OrderDateHeader createdAt={ENTERED} orderDate="2026-11-09T00:00:00.000Z" />,
    );
    expect(await screen.findByText(/^Created Nov 9, 2026/)).toBeInTheDocument();
    expect(screen.getByText(/Order date: Nov 9, 2026/)).toBeInTheDocument();
    expect(screen.queryByTestId("order-dated-line")).toBeNull();
  });
});

// W-3627: the Summary's two day rows and the dialog behind their Edit links.
describe("OrderDateRows", () => {
  const order = (over = {}) =>
    ({
      id: "o1",
      status: "CONFIRMED",
      createdAt: "2026-12-30T22:12:00.000Z",
      orderDate: "2026-12-30T00:00:00.000Z",
      requestedDeliveryDate: "2099-01-05T00:00:00.000Z",
      invoices: [
        { id: "i1", invoiceNumber: "INV-12", status: "SENT", issueDate: "2026-12-30T00:00:00Z" },
        { id: "i2", invoiceNumber: "INV-13", status: "SENT", issueDate: "2026-12-31T00:00:00Z" },
        { id: "i3", invoiceNumber: "INV-14", status: "VOID", issueDate: "2026-12-30T00:00:00Z" },
      ],
      ...over,
    }) as unknown as Order;
  const show = (over = {}, staff = true) =>
    renderWithProviders(
      <dl>
        <OrderDateRows order={order(over)} staff={staff} />
      </dl>,
    );
  const day = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
  const openDialog = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Edit order date" }));
    return screen.findByRole("dialog", { name: "Order dates" });
  };
  const set = (label: string, value: string) => fireEvent.change(day(label), { target: { value } });
  const saveIt = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

  it("shows the chosen day and when it was entered", async () => {
    show({ createdAt: ENTERED, orderDate: "2026-11-06T00:00:00.000Z" });
    await waitFor(() =>
      expect(screen.getByTestId("order-dated-row")).toHaveTextContent(
        "Order dateFri, Nov 6 · entered Mon, Nov 9, 4:12 PM",
      ),
    );
  });

  it("an undated order shows the day it was entered in the business's zone, and an empty delivery day as Not set", async () => {
    show({ createdAt: "2026-12-31T03:00:00.000Z", orderDate: null, requestedDeliveryDate: null });
    expect(await screen.findByText("Dec 30, 2026")).toBeInTheDocument();
    expect(screen.getByText("Not set")).toBeInTheDocument();
  });

  it("a driver sees the days and no Edit", async () => {
    show({}, false);
    expect(await screen.findByText("Dec 30, 2026")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names the invoice that moves too, sends the changed day alone, and says the saved days", async () => {
    patch.mockResolvedValue({
      data: {
        invoices: [
          {
            invoiceNumber: "INV-12",
            issueDate: "2026-12-28T00:00:00.000Z",
            dueDate: "2027-01-27T00:00:00.000Z",
          },
        ],
      },
    });
    show();
    await openDialog();
    expect(screen.queryByText(/moves to this day too/)).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    set("Order date", "2026-12-28");
    expect(
      screen.getByText(
        "INV-12 moves to this day too. Its due date moves too, unless it was typed by hand.",
      ),
    ).toBeInTheDocument();
    saveIt();
    expect(
      await screen.findByText("INV-12 is dated Dec 28, 2026, due Jan 27, 2027."),
    ).toBeInTheDocument();
    expect(patch).toHaveBeenCalledWith("/orders/o1/dates", { orderDate: "2026-12-28" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Edit order date" })).toHaveFocus(),
    );
  });

  it("an emptied delivery day is sent as null; only an order on a route says that it stays there", async () => {
    patch.mockResolvedValue({ data: { invoices: [] } });
    const { unmount } = show();
    await openDialog();
    set("Delivery date", "2099-01-07");
    expect(screen.queryByText(/stays on its route/)).toBeNull();
    unmount();
    show({ routeRunId: "r1" });
    await openDialog();
    expect(screen.queryByText(/stays on its route/)).toBeNull();
    set("Delivery date", "");
    expect(
      screen.getByText("This order stays on its route. Take it off on the route's page if needed."),
    ).toBeInTheDocument();
    saveIt();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith("/orders/o1/dates", { requestedDeliveryDate: null }),
    );
  });

  // The page reads the order again while the dialog is open: on any change in the business, and after a refused save.
  const reread = (view: ReturnType<typeof show>, over: object) =>
    view.rerender(
      <dl>
        <OrderDateRows order={order(over)} staff />
      </dl>,
    );
  const MOVED = {
    orderDate: "2026-12-28T00:00:00.000Z",
    invoices: [
      { id: "i1", invoiceNumber: "INV-12", status: "SENT", issueDate: "2026-12-28T00:00:00Z" },
    ],
  };

  it("a colleague's new order day is not sent back by a delivery day saved here", async () => {
    patch.mockResolvedValue({ data: { invoices: [] } });
    const view = show();
    await openDialog();
    reread(view, MOVED);
    set("Delivery date", "2099-01-07");
    expect(screen.queryByText(/moves to this day too/)).toBeNull();
    saveIt();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith("/orders/o1/dates", {
        requestedDeliveryDate: "2099-01-07",
      }),
    );
  });

  it("a colleague's new delivery day is not sent back by an order day saved here", async () => {
    patch.mockResolvedValue({ data: { invoices: [] } });
    const view = show();
    await openDialog();
    reread(view, { requestedDeliveryDate: "2099-01-09T00:00:00.000Z" });
    set("Order date", "2026-12-28");
    saveIt();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith("/orders/o1/dates", { orderDate: "2026-12-28" }),
    );
  });

  it("a save whose answer was lost can be pressed again", async () => {
    patch.mockRejectedValueOnce(new Error("Network Error"));
    patch.mockResolvedValue({ data: { invoices: [] } });
    const view = show();
    await openDialog();
    set("Order date", "2026-12-28");
    saveIt();
    expect(await screen.findByRole("alert")).toHaveTextContent(UNCONFIRMED_COPY);
    reread(view, MOVED);
    expect(screen.queryByText(/moves to this day too/)).toBeNull(); // it is there already
    saveIt();
    expect(await screen.findByText("Dates saved")).toBeInTheDocument();
    expect(patch.mock.calls.map(([, body]) => body)).toEqual([
      { orderDate: "2026-12-28" },
      { orderDate: "2026-12-28" },
    ]);
  });

  it("a half typed delivery day can't be saved as no day; a whole one or an empty one can", async () => {
    show();
    await openDialog();
    const save = screen.getByRole("button", { name: "Save" });
    // A browser reports it as "", with `badInput`; jsdom has no badInput, so it is set by hand.
    const type = (value: string, badInput: boolean) => {
      const field = day("Delivery date");
      Object.defineProperty(field, "validity", { configurable: true, value: { badInput } });
      fireEvent.change(field, { target: { value } });
      fireEvent.keyUp(field);
    };
    type("", true);
    expect(save).toBeDisabled();
    type("2099-01-07", false);
    expect(save).toBeEnabled();
    type("", true);
    set("Order date", "2026-12-28");
    expect(save).toBeDisabled();
    type("", false);
    expect(save).toBeEnabled();
  });

  it.each(["DELIVERED", "REFUSED", "CANCELLED"] as const)(
    "a %s order is off the road: no word about its route, and a past delivery day can be saved",
    async (status) => {
      patch.mockResolvedValue({ data: { invoices: [] } });
      show({ status, routeRunId: "r1" });
      await openDialog();
      set("Delivery date", "2026-12-20");
      expect(screen.queryByText(/stays on its route/)).toBeNull();
      saveIt();
      await waitFor(() =>
        expect(patch).toHaveBeenCalledWith("/orders/o1/dates", {
          requestedDeliveryDate: "2026-12-20",
        }),
      );
    },
  );

  it("a year typed as 27 is 2027 on both days, and the field keeps what was typed", async () => {
    patch.mockResolvedValue({ data: { invoices: [] } });
    show({ orderDate: "2027-01-02T00:00:00.000Z" });
    await openDialog();
    set("Order date", "0027-01-02");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled(); // the day it has
    set("Order date", "0027-01-01");
    set("Delivery date", "0027-01-09");
    expect(day("Delivery date").value).toBe("0027-01-09");
    saveIt();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith("/orders/o1/dates", {
        orderDate: "2027-01-01",
        requestedDeliveryDate: "2027-01-09",
      }),
    );
  });

  it("a refusal goes when its own field changes, and hides the sentence about the invoice until then", async () => {
    const data = { code: "INVOICE_SALE_DETAIL_REFUSED", message: "Ask an admin." };
    patch.mockRejectedValueOnce({ response: { status: 403, data } });
    patch.mockRejectedValueOnce({
      response: { status: 400, data: { code: "DELIVERY_DATE_IN_PAST" } },
    });
    show(MOVED);
    await openDialog();
    const moves = () => screen.queryByText(/moves to this day too/);
    set("Order date", "2026-12-20");
    expect(moves()).not.toBeNull();
    saveIt();
    expect(await screen.findByText("Ask an admin.")).toBeInTheDocument();
    expect(moves()).toBeNull();
    set("Delivery date", "2026-12-01");
    expect(screen.getByText("Ask an admin.")).toBeInTheDocument();
    set("Order date", "2026-12-21");
    expect(screen.queryByText("Ask an admin.")).toBeNull();
    expect(moves()).not.toBeNull();
    saveIt();
    expect(await screen.findByText(/That day has passed/)).toBeInTheDocument();
    fireEvent.keyUp(day("Delivery date"), { key: "Tab" }); // nothing typed
    expect(screen.getByText(/That day has passed/)).toBeInTheDocument();
    set("Delivery date", "2099-01-07");
    expect(screen.queryByText(/That day has passed/)).toBeNull();
  });

  it.each([
    [
      400,
      { code: "ORDER_DATE_OUT_OF_RANGE", policy: "OFFICE", min: "2024-12-31", max: "2026-12-31" },
      "Order date",
      "That day is still to come. Pick today or an earlier day.",
    ],
    [
      409,
      { code: "ORDER_DATE_PERIOD_LOCKED", periodKey: "2026-11", categoryName: "Tobacco" },
      "Order date",
      "November 2026 is filed and locked for Tobacco. Pick a date in an open month, or use today.",
    ],
    [
      400,
      { code: "INVOICE_SALE_DETAIL_REFUSED", message: "Counted in December 2026." },
      "Order date",
      "Counted in December 2026.",
    ],
    [
      403,
      { code: "INVOICE_SALE_DETAIL_REFUSED", message: "This order is on invoice INV-12." },
      "Order date",
      "This order is on invoice INV-12.",
    ],
    [
      400,
      { code: "DELIVERY_DATE_IN_PAST" },
      "Delivery date",
      "That day has passed. Pick today or a later date.",
    ],
    [404, {}, null, "The dates were not saved. Try again."],
    [500, {}, null, UNCONFIRMED_COPY],
  ])(
    "a %s %j stands beside its day and keeps what was typed",
    async (status, data, field, words) => {
      patch.mockRejectedValue({ response: { status, data } });
      show();
      await openDialog();
      set("Order date", "2027-03-01");
      set("Delivery date", "2099-01-07");
      saveIt();
      expect(await screen.findByRole("alert")).toHaveTextContent(words);
      if (field) expect(day(field)).toHaveAccessibleDescription(words);
      expect([day("Order date").value, day("Delivery date").value]).toEqual([
        "2027-03-01",
        "2099-01-07",
      ]);
    },
  );
});
