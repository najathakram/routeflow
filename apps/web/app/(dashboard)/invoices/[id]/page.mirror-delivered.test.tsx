import * as React from "react";
import { fireEvent, screen, waitFor, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { apiClient } from "@/lib/api-client";
import { markReadOnlyToasted } from "@/lib/read-only-refusal";
import InvoiceDetailPage from "./page";

/** W-3147: "Mark delivered" on the invoice of any undelivered sale, through the order page's own status door. */
let mockInvoice: Record<string, unknown>;
let mockOrder: Record<string, unknown>;
let mockDenied: string[] = [];
let mockReadOnly = false;
let mockReadFails = false;
let mockStop: string | null = null;
let wire: jest.SpyInstance;
const mockSend = jest.fn();
const mockInvalidate = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: false,
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  });
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  return {
    ...actual,
    ...hooks,
    invalidateInvoiceMoney: (...args: unknown[]) => mockInvalidate(...args),
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  };
});
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useUpdateOrderStatus: () => ({ mutateAsync: mockSend }),
  useDeleteOrder: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: mockReadOnly, line: null, hintId: "h" }),
}));
jest.mock("@/lib/api/counter-sale", () => ({
  ...jest.requireActual("@/lib/api/counter-sale"),
  useCounterSaleGate: () => ({ capability: undefined, mayUseTill: true, loading: false }),
}));
jest.mock("../../orders/[id]/_components/PickupCompleteDialog", () => ({
  PickupCompleteDialog: ({
    open,
    orderNumber,
    onClose,
  }: {
    open: boolean;
    orderNumber: string;
    onClose: () => void;
  }) =>
    open ? (
      <div role="dialog">
        Hand over {orderNumber}
        <button onClick={onClose}>Done</button>
      </div>
    ) : null,
}));
jest.mock("@/lib/api/invoice-cc", () => ({
  useInvoiceCc: () => ({ data: { recipients: [] }, isPending: false, isError: false }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const order = (status: string, fulfillPath = "ROUTE") => ({
  id: "o1",
  orderNumber: "ORD-9",
  status,
  fulfillPath,
  lineItems: [],
});
const sale = (status: string, fulfillPath = "ROUTE", more: object = {}) => {
  mockOrder = order(status, fulfillPath);
  mockInvoice = {
    id: "inv-1",
    invoiceNumber: "INV-0015",
    status: "DRAFT",
    pendingMirror: true,
    total: "100.00",
    paidAmount: "0.00",
    balanceDue: "100.00",
    issueDate: "2026-09-01T00:00:00.000Z",
    customer: { id: "c1", businessName: "Acme Foods", email: "buyer@acme.test" },
    items: [],
    payments: [],
    orderId: "o1",
    order: { status, orderNumber: "ORD-9", fulfillPath },
    ...more,
  };
};

beforeEach(() => {
  seedSession("OPERATOR");
  mockDenied = [];
  mockReadOnly = false;
  mockReadFails = false;
  mockStop = null;
  wire = jest.spyOn(apiClient, "get").mockImplementation(async (url: string) => {
    if (url === "/orders/o1" && !mockReadFails) return { data: mockOrder };
    if (url === "/orders/") return { data: { data: [] } };
    if (url === "/route-runs/run-1" && mockStop)
      return { data: { stops: [{ id: "stop-1", status: mockStop }] } };
    throw new Error("no answer");
  });
  mockSend.mockReset().mockResolvedValue({});
  mockInvalidate.mockReset();
});
afterEach(() => seedSession(null));

const show = () => renderWithProviders(<InvoiceDetailPage />);
const button = (name = "Mark delivered") => screen.queryByRole("button", { name });
const press = () => {
  fireEvent.click(button()!);
  const all = screen.getAllByRole("button", { name: "Mark delivered" });
  fireEvent.click(all[all.length - 1]!);
};
const sent = () => mockSend.mock.calls.map(([v]) => v.status);

describe("Mark delivered on an undelivered sale's invoice", () => {
  it("a pending sale is confirmed, then delivered, then the invoice is re-read", async () => {
    sale("PENDING");
    show();
    press();
    await waitFor(() => expect(sent()).toEqual(["CONFIRMED", "DELIVERED"]));
    await waitFor(() => expect(mockInvalidate).toHaveBeenCalledWith(expect.anything(), "inv-1"));
  });

  it.each(["CONFIRMED", "OUT_FOR_DELIVERY"])("a %s sale takes one step", async (status) => {
    sale(status);
    show();
    press();
    await waitFor(() => expect(sent()).toEqual(["DELIVERED"]));
  });

  it("a refused second step says why, keeps the button and goes on from Confirmed", async () => {
    sale("PENDING");
    mockSend.mockImplementation(async ({ status }) => {
      if (status === "CONFIRMED") {
        mockOrder = order("CONFIRMED");
        return {};
      }
      throw { response: { status: 409, data: { message: "This order is on a delivery run." } } };
    });
    show();
    press();
    expect(
      await screen.findByText(
        "The order is confirmed, but not delivered yet. This order is on a delivery run.",
      ),
    ).toBeInTheDocument();
    expect(mockInvalidate).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Not yet" }));
    mockSend.mockClear().mockResolvedValue({});
    press();
    await waitFor(() => expect(sent()).toEqual(["DELIVERED"]));
  });

  it("two quick presses send once", async () => {
    sale("CONFIRMED");
    show();
    fireEvent.click(button()!);
    const yes = screen.getAllByRole("button", { name: "Mark delivered" }).pop()!;
    fireEvent.click(yes);
    fireEvent.click(yes);
    await waitFor(() => expect(mockInvalidate).toHaveBeenCalled());
    expect(sent()).toEqual(["DELIVERED"]);
  });

  it("someone else delivered it first: nothing is sent", async () => {
    sale("CONFIRMED");
    mockOrder = order("DELIVERED");
    show();
    press();
    await waitFor(() => expect(mockInvalidate).toHaveBeenCalled());
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("a credit-limit refusal opens the credit dialog", async () => {
    sale("CONFIRMED");
    mockSend.mockRejectedValue({
      response: {
        status: 409,
        data: { code: "CREDIT_LIMIT_EXCEEDED", message: "Over the limit.", limit: 1, exposure: 2 },
      },
    });
    show();
    press();
    expect(await screen.findByText("Credit limit exceeded")).toBeInTheDocument();
  });

  it("a pickup sale says Picked up and opens the hand-over", async () => {
    sale("CONFIRMED", "PICKUP");
    show();
    expect(button()).toBeNull();
    fireEvent.click(button("Picked up")!);
    expect(await screen.findByText("Hand over ORD-9")).toBeInTheDocument();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("a pending pickup gets Picked up and opens the hand-over", async () => {
    sale("PENDING", "PICKUP");
    show();
    fireEvent.click(button("Picked up")!);
    expect(await screen.findByText("Hand over ORD-9")).toBeInTheDocument();
    expect(mockSend).not.toHaveBeenCalled();
  });

  const onStop = (stopStatus: string | null) => {
    sale("PENDING");
    mockOrder = { ...order("PENDING"), routeRunId: "run-1", routeRunStopId: "stop-1" };
    mockStop = stopStatus;
  };

  it.each(["PENDING", null])(
    "a pending sale on a stop not known to be completed (%s) sends nothing",
    async (stopStatus) => {
      onStop(stopStatus);
      show();
      press();
      expect(await screen.findByText(/This order is on a delivery run/)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open the run" })).toHaveAttribute(
        "href",
        "/routes/run-1",
      );
      expect(mockSend).not.toHaveBeenCalled();
    },
  );

  it("a pending sale on a completed stop goes through", async () => {
    onStop("COMPLETED");
    show();
    press();
    await waitFor(() => expect(sent()).toEqual(["CONFIRMED", "DELIVERED"]));
  });

  it("a lost answer says one thing: we couldn't confirm it", async () => {
    sale("PENDING");
    mockSend.mockImplementation(async ({ status }) => {
      if (status === "DELIVERED") throw new Error("Network Error");
      return {};
    });
    show();
    press();
    expect(
      await screen.findByText(
        "We couldn't confirm this went through. Press Mark delivered again to check.",
      ),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("not delivered yet");
  });

  it.each([
    ["PENDING", "They get your usual messages for both steps: order confirmed, then delivered."],
    ["CONFIRMED", "They get your usual delivered message."],
  ])("the confirm on a %s sale says who is told and the way back", (status, words) => {
    sale(status);
    show();
    fireEvent.click(button()!);
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain(words);
    expect(dialog.textContent).toContain("choose Reopen order");
    expect(screen.getByRole("link", { name: "Open the order" })).toHaveAttribute(
      "href",
      "/orders/o1",
    );
  });

  it("closing the confirm hands focus back to the button", async () => {
    sale("CONFIRMED");
    show();
    button()!.focus();
    fireEvent.click(button()!);
    fireEvent.click(screen.getByRole("button", { name: "Not yet" }));
    await waitFor(() => expect(document.activeElement).toBe(button()));
  });

  it("after delivery focus goes to Issue invoice", async () => {
    sale("CONFIRMED");
    mockSend.mockImplementation(async () => {
      mockInvoice = { ...mockInvoice, pendingMirror: false, order: { status: "DELIVERED" } };
      return {};
    });
    const view = show();
    // the mocked read has no subscription: the refetch's re-render is done by hand
    mockInvalidate.mockImplementation(() => view.rerender(<InvoiceDetailPage />));
    button()!.focus();
    press();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Issue invoice" })),
    );
  });

  it.each([
    ["a carrier sale", () => sale("CONFIRMED", "SHIP")],
    ["a partly delivered order", () => sale("PARTIALLY_DELIVERED")],
    ["no orders access", () => (sale("CONFIRMED"), (mockDenied = ["ORDERS"]))],
    ["a read-only workspace", () => (sale("CONFIRMED"), (mockReadOnly = true))],
  ])("%s gets the note with no button", (_name, set) => {
    set();
    show();
    expect(document.body.textContent).toContain("This invoice follows order #ORD-9");
    expect(button()).toBeNull();
    expect(button("Picked up")).toBeNull();
  });

  it("never two buttons: a deliver-later sale keeps the W-2860 button only", () => {
    sale("PENDING", "ROUTE", { issueSaleOffered: true, deliverLater: true });
    show();
    expect(screen.getAllByRole("button", { name: "Mark delivered" })).toHaveLength(1);
    expect(document.body.textContent).not.toContain("This invoice follows");
  });

  it("'edit the order' is a link to the order where the lines can't be changed here", () => {
    sale("CONFIRMED");
    show();
    expect(screen.getByRole("link", { name: "edit the order" })).toHaveAttribute(
      "href",
      "/orders/o1",
    );
  });

  /** The server stored DELIVERED, then answered with what is wrong with the invoice. */
  const storedThenFails = (response: object | null) =>
    mockSend.mockImplementation(async ({ status }) => {
      if (status === "CONFIRMED") return {};
      mockOrder = order("DELIVERED");
      throw response ? { response } : new Error("Network Error");
    });

  const SETTLE =
    "This sale is marked delivered. Its invoice isn't finished: check it before you send it.";
  const REVIEW =
    "This sale is marked delivered. Its invoice doesn't match the order: choose Update from order before you send it.";
  it.each([
    ["ORDER_INVOICE_SETTLE_FAILED", SETTLE],
    ["ORDER_INVOICES_NEED_REVIEW", REVIEW],
  ])("%s after delivery says what is wrong with the invoice", async (code, sentence) => {
    sale("PENDING");
    storedThenFails({ status: 409, data: { code, message: "server words" } });
    show();
    press();
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.textContent).not.toContain("not delivered yet");
    expect(mockInvalidate).toHaveBeenCalled();
  });

  it("a settle failure that carries the saved order says it too", async () => {
    sale("CONFIRMED");
    storedThenFails({
      status: 409,
      data: {
        code: "ORDER_INVOICE_SETTLE_FAILED",
        message: "server words",
        missing: "invoice",
        saved: { orderId: "o1", status: "delivered" },
      },
    });
    show();
    press();
    expect(await screen.findByText(SETTLE)).toBeInTheDocument();
  });

  it.each([
    ["no answer", null],
    ["a 502", { status: 502, data: {} }],
  ])("after %s the next press never hides an unfinished invoice", async (_name, response) => {
    sale("PENDING");
    storedThenFails(response);
    show();
    press();
    await screen.findByText(
      "We couldn't confirm this went through. Press Mark delivered again to check.",
    );
    expect(document.body.textContent).not.toContain("not delivered yet");
    mockOrder = {
      ...order("DELIVERED"),
      invoicesNeedReview: { flagged: true, reason: "The invoice doesn't match the order." },
    };
    const all = screen.getAllByRole("button", { name: "Mark delivered" });
    fireEvent.click(all[all.length - 1]!);
    expect(await screen.findByText(REVIEW)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("try again");
    expect(screen.queryByText("Already marked delivered")).toBeNull();
  });

  it("a read-only refusal the app already toasted closes the question quietly", async () => {
    sale("CONFIRMED");
    mockSend.mockImplementation(async () => {
      const err = { response: { status: 403, data: { code: "READ_ONLY" } } };
      markReadOnlyToasted(err);
      throw err;
    });
    show();
    press();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a failed order read sends nothing and says so", async () => {
    sale("CONFIRMED");
    mockReadFails = true;
    show();
    press();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("a role that is not staff gets no button", () => {
    seedSession("CUSTOMER");
    sale("CONFIRMED");
    show();
    expect(button()).toBeNull();
  });

  it("an invoice that waits for no order has no note and no button", () => {
    sale("CONFIRMED", "ROUTE", { pendingMirror: false });
    show();
    expect(document.body.textContent).not.toContain("This invoice follows");
    expect(button()).toBeNull();
  });

  it("the hand-over stays open when the note goes, and closing it re-reads", async () => {
    sale("CONFIRMED", "PICKUP");
    const view = show();
    fireEvent.click(button("Picked up")!);
    await screen.findByText("Hand over ORD-9");
    mockInvoice = { ...mockInvoice, pendingMirror: false };
    view.rerender(<InvoiceDetailPage />);
    expect(screen.getByText("Hand over ORD-9")).toBeInTheDocument();
    mockInvalidate.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(mockInvalidate).toHaveBeenCalledWith(expect.anything(), "inv-1");
  });

  it("a pickup handed over meanwhile opens nothing and re-reads", async () => {
    sale("CONFIRMED", "PICKUP");
    mockOrder = order("DELIVERED", "PICKUP");
    show();
    fireEvent.click(button("Picked up")!);
    await waitFor(() => expect(mockInvalidate).toHaveBeenCalled());
    expect(screen.queryByText("Hand over ORD-9")).toBeNull();
  });

  it("a restriction warning hands the screen to its dialog and names the product", async () => {
    sale("CONFIRMED");
    mockSend.mockRejectedValue({
      response: {
        status: 409,
        data: {
          code: "RESTRICTION_WARNING",
          warningHash: "rw1:abc",
          lines: [
            {
              lineKey: "n:0",
              productId: "p1",
              displayName: "Acme Gummies",
              outcome: "BLOCK",
              rules: [{ id: "r1", states: ["CA"], legal: true, reasonText: "Restricted in CA." }],
            },
          ],
        },
      },
    });
    show();
    press();
    expect((await screen.findAllByText(/Acme Gummies/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/The goods are with the customer/)).toBeNull();
  });

  /** The invoice read catches up (the mocked one has no subscription): the note and its button go. */
  const catchesUp = (view: ReturnType<typeof show>, status: string) =>
    mockInvalidate.mockImplementation(() => {
      mockInvoice = { ...mockInvoice, pendingMirror: false, order: { status } };
      view.rerender(<InvoiceDetailPage />);
    });
  const again = () =>
    fireEvent.click(screen.getAllByRole("button", { name: "Mark delivered" }).pop()!);

  it("after a lost answer the second press reads the order, not the list", async () => {
    sale("CONFIRMED");
    storedThenFails(null);
    const view = show();
    catchesUp(view, "DELIVERED");
    press();
    await screen.findByText(/We couldn't confirm this went through/);
    again();
    expect(await screen.findByText("Already marked delivered")).toBeInTheDocument();
    expect(wire).not.toHaveBeenCalledWith("/orders/");
  });

  const STALE = "This sale can't be marked delivered now. Check the order.";
  it("a cancelled sale says so, and a second press still reads the order", async () => {
    sale("CONFIRMED");
    mockOrder = order("CANCELLED");
    const view = show();
    catchesUp(view, "CANCELLED");
    press();
    await screen.findByText(STALE);
    wire.mockClear();
    again();
    await waitFor(() => expect(wire).toHaveBeenCalledWith("/orders/o1"));
    expect(wire).not.toHaveBeenCalledWith("/orders/");
    expect(screen.getByText(STALE)).toBeInTheDocument();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("a cancel landing between the read and the call reads the same way", async () => {
    sale("PENDING");
    mockSend.mockImplementation(async () => {
      mockOrder = order("CANCELLED");
      throw {
        response: {
          status: 400,
          data: { message: "Cannot transition from CANCELLED to CONFIRMED" },
        },
      };
    });
    show();
    press();
    expect(await screen.findByText(STALE)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Cannot transition");
    expect(mockInvalidate).toHaveBeenCalled();
  });

  it("a colleague delivers while the question is open: plain words, nothing sent", async () => {
    sale("CONFIRMED");
    const view = show();
    fireEvent.click(button()!);
    // the page's own first read has landed (in flight, the press would share it)
    await new Promise((r) => setTimeout(r, 50));
    // their delivery, then this page's own re-read of the invoice: the note and its button go
    mockOrder = order("DELIVERED");
    mockInvoice = { ...mockInvoice, pendingMirror: false, order: { status: "DELIVERED" } };
    view.rerender(<InvoiceDetailPage />);
    again();
    expect(await screen.findByText("Already marked delivered")).toBeInTheDocument();
    expect(mockSend).not.toHaveBeenCalled();
    expect(wire).not.toHaveBeenCalledWith("/orders/");
  });

  it("after invoice trouble focus lands on the line that says what is left", async () => {
    sale("CONFIRMED");
    storedThenFails({ status: 409, data: { code: "ORDER_INVOICES_NEED_REVIEW" } });
    const view = show();
    catchesUp(view, "DELIVERED");
    button()!.focus();
    press();
    await screen.findByText(REVIEW);
    await waitFor(() => expect(document.activeElement?.textContent).toContain(REVIEW));
  });
});
