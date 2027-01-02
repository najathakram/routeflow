import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { renderWithProviders } from "@/test-utils/render";
import { fmtDate } from "@/lib/formatting";
import { moveFailureCopy } from "@/lib/invoice-customer-move-failure-copy";
import { readOnlyRefusalCopy } from "@/lib/read-only-refusal";
import {
  invoiceCustomerMoveCopy,
  INVOICE_CUSTOMER_MOVE_SENT_PAYMENT_COPY,
  INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY,
} from "@routeflow/types";
import {
  CHANGE_CUSTOMER_SHEET_CLASS,
  ChangeCustomerAction,
  ChangeCustomerDialog,
} from "./ChangeCustomerDialog";

/** W-1850 T16: the notice names the old customer; a refusal keeps the pick and the reason; Undo moves back. */
const mutateAsync = jest.fn();
const mutate = jest.fn();
const toast = jest.fn();

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api/invoices", () => ({
  useChangeInvoiceCustomer: () => ({ mutate, mutateAsync, isPending: false }),
  fetchInvoice: (id: string) => mockFetchInvoice(id),
}));
/** The order read behind "These move together" (W-3910); null = it didn't load. */
let mockOrder: { data?: unknown; isFetching: boolean };
const mockFetchInvoice = jest.fn(); // the invoice as it reads after an Undo that failed
const mockFetchOrder = jest.fn(); // the order as it reads just before an Undo
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useOrder: (id: string) => (id ? mockOrder : { isFetching: false }),
  fetchOrder: (id: string) => mockFetchOrder(id),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-12-29",
}));
const mockOverride = jest.fn().mockResolvedValue({});
jest.mock("@/lib/api/authorizations", () => ({
  ...jest.requireActual("@/lib/api/authorizations"),
  useCreateAuthorization: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useCreateAuthorizationOverride: () => ({ mutateAsync: mockOverride, isPending: false }),
}));
let mockRole: string | undefined;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => (mockRole ? { user: { role: mockRole } } : null),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
let mockLed = false;
jest.mock("@/lib/invoice-first-business", () => ({
  useInvoiceLedSwitch: () => mockLed,
}));
const ALL_CUSTOMERS = {
  data: {
    data: [
      { id: "c-old", businessName: "Acme Old" },
      { id: "c-new", businessName: "Acme New" },
    ],
  },
};
const mockUseCustomers = jest.fn((..._args: unknown[]) => ALL_CUSTOMERS);
jest.mock("@/lib/api/customers", () => ({
  useCustomers: (...args: unknown[]) => mockUseCustomers(...args),
}));

const invoice = {
  id: "inv-1",
  status: "DRAFT",
  updatedAt: "2026-12-07T10:00:00.000Z",
  orderId: null,
  customer: { id: "c-old", businessName: "Acme Old" },
} as never;

function open() {
  const onNextStep = jest.fn();
  renderWithProviders(
    <ChangeCustomerDialog open onClose={jest.fn()} invoice={invoice} onNextStep={onNextStep} />,
  );
  return onNextStep;
}

async function pickNew() {
  fireEvent.change(screen.getByLabelText("Search customers"), { target: { value: "Acme" } });
  fireEvent.click(await screen.findByRole("button", { name: "Acme New" }));
}

const warning409 = {
  response: {
    status: 409,
    data: {
      code: "RESTRICTION_WARNING",
      message: "Some items are restricted.",
      warningHash: "rw1:abc",
      lines: [
        {
          lineKey: "n:0",
          productId: "prod-1",
          displayName: "Widget",
          outcome: "BLOCK",
          rules: [
            { id: "r1", states: ["CA"], legal: true, reasonText: "Restricted in CA: State ban." },
          ],
        },
      ],
    },
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  mockUseCustomers.mockImplementation(() => ALL_CUSTOMERS);
  mockLed = false;
  mockOrder = { isFetching: false };
  mockFetchOrder.mockRejectedValue(new Error("offline"));
  mockFetchInvoice.mockRejectedValue(new Error("offline"));
});

describe("ChangeCustomerDialog", () => {
  it("the full-screen small-screen classes also cancel the horizontal centering shift", () => {
    open();
    const cls = screen.getByRole("dialog").className;
    expect(cls).toContain("max-md:inset-0");
    expect(cls).toContain("max-md:translate-x-0");
  });

  it("the notice names the old customer once a customer is picked", async () => {
    open();
    await pickNew();
    expect(screen.getByRole("note")).toHaveTextContent(
      "Prices, terms and notes were set for Acme Old. Check them before you send.",
    );
    expect(screen.getByRole("button", { name: "Move to Acme New" })).toBeEnabled();
  });

  const USE_VOID_SALE = "Use Void sale, then make a new invoice for the right customer.";

  it("W-2588: where the page offers no plain void, a refusal says Use Void sale", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({
        response: {
          data: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "PAYMENT_RECORDED" },
        },
      }),
    );
    renderWithProviders(
      <ChangeCustomerDialog
        open
        plainVoid={false}
        onClose={jest.fn()}
        invoice={invoice}
        onNextStep={jest.fn()}
      />,
    );
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByRole("alert")).toHaveTextContent(USE_VOID_SALE);
    expect(screen.getByRole("alert")).not.toHaveTextContent(/void it/i);
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
  });

  it.each([
    ["part paid", "PARTIAL", "CASH"],
    ["part paid by credit only", "PARTIAL", "ADVANCE"],
    ["paid by credit only", "PAID", "CREDIT_NOTE"],
  ])("W-2588: %s with no plain void says Use Void sale", (_n, status, method) => {
    renderWithProviders(
      <ChangeCustomerDialog
        open
        plainVoid={false}
        onClose={jest.fn()}
        invoice={
          {
            ...(invoice as object),
            status,
            payments: [{ id: "p1", amount: 5, method, status: "PAID" }],
          } as any
        }
        onNextStep={jest.fn()}
      />,
    );
    expect(screen.getByText(USE_VOID_SALE)).toBeInTheDocument();
    expect(screen.queryByText(/void the invoice|void it and/i)).toBeNull();
  });

  it("W-2588: a paid split sale, where Void sale is not offered, is not told to use it", () => {
    renderWithProviders(
      <ChangeCustomerDialog
        open
        onClose={jest.fn()}
        invoice={
          {
            ...(invoice as object),
            status: "PAID",
            voidSaleOffered: false,
            payments: [{ id: "p1", amount: 5, method: "CASH", status: "PAID" }],
          } as any
        }
        onNextStep={jest.fn()}
      />,
    );
    expect(
      screen.getByText("This invoice is paid, so its customer can't change."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Use Void sale/)).toBeNull();
  });

  it("a refusal shows its sentence and next-step button, and keeps the pick and the reason", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({
        response: {
          data: {
            code: "INVOICE_CUSTOMER_MOVE_REFUSED",
            reason: "PAYMENT_RECORDED",
          },
        },
      }),
    );
    const onNextStep = open();
    await pickNew();
    fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "typo" } });
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByRole("alert")).toHaveTextContent("A payment or credit is recorded");
    expect(screen.getByRole("button", { name: "Move to Acme New" })).toBeInTheDocument();
    expect(screen.getByLabelText("Reason (optional)")).toHaveValue("typo");
    fireEvent.click(screen.getByRole("button", { name: "Void this invoice" }));
    expect(onNextStep).toHaveBeenCalledWith("VOID_INVOICE");
  });

  it("success toasts 'Moved to {new}.' and Undo moves back with the fresh token", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "2026-12-07T10:05:00.000Z" }),
    );
    mutateAsync.mockResolvedValue({});
    open();
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(mutate.mock.calls[0][0]).toMatchObject({ id: "inv-1", customerId: "c-new" });
    const t = toast.mock.calls[0][0];
    expect(t.title).toBe("Moved to Acme New.");
    expect(t.description).toBeUndefined();
    t.action.onClick();
    expect(mutateAsync).toHaveBeenCalledWith({
      id: "inv-1",
      customerId: "c-old",
      expectedUpdatedAt: "2026-12-07T10:05:00.000Z",
    });
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Back to Acme Old." })),
    );
  });

  it("W-3620: a move or an Undo that takes the order off its run says it needs a new stop", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "2026-12-07T10:05:00.000Z", needsStop: true }),
    );
    mutateAsync.mockResolvedValue({ needsStop: true });
    open();
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    const description = "This order needs a new stop.";
    expect(toast.mock.calls[0][0]).toMatchObject({ title: "Moved to Acme New.", description });
    toast.mock.calls[0][0].action.onClick();
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Back to Acme Old.", description }),
      ),
    );
  });

  it("a restriction warning for the new customer shows its copy; Sell anyway resends the move with the ack", async () => {
    mutate
      .mockImplementationOnce((_dto: unknown, h: { onError: (e: unknown) => void }) =>
        h.onError(warning409),
      )
      .mockImplementation(() => undefined);
    open();
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(await screen.findByText("Restricted in CA: State ban.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Why is this sale OK?"), {
      target: { value: "Owner approved" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sell anyway" }));
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(mutate.mock.calls[1][0]).toMatchObject({
      customerId: "c-new",
      warningHash: "rw1:abc",
      restrictionOverrides: [{ lineKey: "n:0", reason: "Owner approved" }],
    });
  });

  it("a sent invoice explains and offers Revert to draft", () => {
    const onNextStep = jest.fn();
    renderWithProviders(
      <ChangeCustomerDialog
        open
        onClose={jest.fn()}
        invoice={{ ...(invoice as object), status: "SENT" } as never}
        onNextStep={onNextStep}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Revert to draft" }));
    expect(onNextStep).toHaveBeenCalledWith("REVERT_TO_DRAFT");
  });
});

describe("the full-screen sheet under 768 px (R-2622)", () => {
  it("opens and closes from the corner: the slide-in and slide-out offsets are 0 on small screens", () => {
    open();
    const dialog = screen.getByRole("dialog");
    for (const cls of [
      "max-md:data-[state=open]:slide-in-from-left-0",
      "max-md:data-[state=open]:slide-in-from-top-0",
      "max-md:data-[state=closed]:slide-out-to-left-0",
      "max-md:data-[state=closed]:slide-out-to-top-0",
    ]) {
      expect(CHANGE_CUSTOMER_SHEET_CLASS).toContain(cls);
      expect(dialog.className).toContain(cls);
    }
  });
});

/** W-1909: a VOID invoice moves to an active customer, stays void, and can be unvoided from the same sheet. */
describe("ChangeCustomerDialog on a VOID invoice (W-1909)", () => {
  const voided = { ...(invoice as object), status: "VOID", orderId: "o-1" } as never;
  const openVoid = (onUnvoid?: (v: unknown) => Promise<unknown>) => {
    const onClose = jest.fn();
    const onMoved = jest.fn();
    renderWithProviders(
      <ChangeCustomerDialog
        open
        onClose={onClose}
        invoice={voided}
        onNextStep={jest.fn()}
        onMoved={onMoved}
        onUnvoid={onUnvoid as never}
      />,
    );
    return { onClose, onMoved };
  };
  const landMove = () =>
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "2026-12-10T10:05:00.000Z" }),
    );
  const refuseWith = (reason: string) =>
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({ response: { data: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason } } }),
    );

  it("T13: Change is shown on a VOID invoice, with the stays-void notice once a customer is picked; a written-off one has none", async () => {
    const { unmount } = renderWithProviders(
      <ChangeCustomerAction
        invoice={voided}
        readOnly={false}
        onRevert={jest.fn()}
        onVoid={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await pickNew();
    expect(screen.getAllByRole("note")[0]).toHaveTextContent(
      "This invoice stays void. After the move, unvoid it to bill Acme New.",
    );
    unmount();
    renderWithProviders(
      <ChangeCustomerAction
        invoice={{ ...(invoice as object), status: "WRITTEN_OFF" } as never}
        readOnly={false}
        onRevert={jest.fn()}
        onVoid={jest.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
  });

  it("T14: after the move it stays open on 'Moved to {new}. It's still void.' with Unvoid now and Done; after Unvoid: 'Reopened as a draft for {new}. Check it, then send.'", async () => {
    landMove();
    const onUnvoid = jest.fn().mockResolvedValue({ amendedPeriod: null });
    const { onClose, onMoved } = openVoid(onUnvoid);
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(await screen.findByText("Moved to Acme New. It's still void.")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(onMoved).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Unvoid now" }));
    expect(
      await screen.findByText("Reopened as a draft for Acme New. Check it, then send."),
    ).toBeInTheDocument();
    expect(onUnvoid).toHaveBeenCalledWith("inv-1");
    expect(screen.queryByRole("button", { name: "Unvoid now" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("W-3626: Unvoid now brought the order back too: the sheet says so, and that it isn't marked delivered", async () => {
    landMove();
    const saleRestored = {
      order: "no-record",
      delivered: false,
      creditMade: 0,
      creditLeft: 0,
      otherCredit: 0,
      taken: 0,
      goesBack: 0,
    };
    openVoid(jest.fn().mockResolvedValue({ saleRestored, credit: { back: 0, notBack: 100 } }));
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    fireEvent.click(await screen.findByRole("button", { name: "Unvoid now" }));
    expect(await screen.findByText(/The sale is open again/)).toHaveTextContent(
      "The sale is open again. How it was before isn't on record, so it isn't marked delivered. $100.00 of credit memos didn't come back. Send the invoice, then give the credit again if needed.",
    );
    expect(
      screen.getByText("Reopened as a draft for Acme New. Check it, then send."),
    ).toBeInTheDocument();
  });

  it("an unvoid that is refused keeps the sheet on the moved state and shows the sentence the screen owns, not the server's text", async () => {
    landMove();
    const onUnvoid = jest.fn().mockRejectedValue({
      response: {
        status: 409,
        data: {
          code: "ORDER_CUSTOMER_CHANGED",
          message: "RAW SERVER TEXT that must never reach the user",
        },
      },
    });
    openVoid(onUnvoid);
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    fireEvent.click(await screen.findByRole("button", { name: "Unvoid now" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "This invoice's order now belongs to another customer, so this invoice can't be restored under the old one. Open the order to bill it for its current customer.",
    );
    expect(alert).not.toHaveTextContent("RAW SERVER TEXT");
    expect(screen.getByRole("link", { name: "Open the order" })).toBeInTheDocument();
    expect(screen.getByText("Moved to Acme New. It's still void.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unvoid now" })).toBeEnabled();
  });

  it.each([
    [
      "INVOICE_WRITTEN_OFF_LOCKED",
      { door: "unvoid", invoiceNumber: "INV-1001" },
      "Invoice INV-1001 was written off before it was voided, so it can't be restored.",
    ],
    [
      "UNVOID_ORDER_CANCELLED",
      {},
      "This invoice's order is cancelled, so the two come back together. Refresh the page, then press Unvoid again.",
    ],
  ])(
    "an unvoid refused with %s shows the sentence the screen owns, not the generic retry line or the server's text",
    async (code, extra, sentence) => {
      landMove();
      const onUnvoid = jest.fn().mockRejectedValue({
        response: {
          status: 409,
          data: { code, ...extra, message: "RAW SERVER TEXT that must never reach the user" },
        },
      });
      openVoid(onUnvoid);
      await pickNew();
      fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
      fireEvent.click(await screen.findByRole("button", { name: "Unvoid now" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(sentence);
      expect(alert).not.toHaveTextContent("Could not unvoid. Try again.");
      expect(alert).not.toHaveTextContent("RAW SERVER TEXT");
    },
  );

  it("a refused VOID move in a filed tax month shows the void sentence and no step button", async () => {
    refuseWith("FILED_PERIOD");
    openVoid(jest.fn());
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This invoice's tax month is already filed, so its customer can't change. Create a new invoice for the right customer.",
    );
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
  });

  it("a refusal that points at 'Void this invoice' offers no such button on an invoice that is already void", async () => {
    refuseWith("TOTALS_WOULD_CHANGE");
    openVoid(jest.fn());
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Moving this invoice would change what it bills (tax or currency), so its customer can't change. Create a new invoice for the right customer.",
    );
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
  });

  it("TARGET_INACTIVE names the picked customer", async () => {
    refuseWith("TARGET_INACTIVE");
    open();
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Acme New is inactive. Pick an active customer.",
    );
  });

  it("T15: the picker asks for active customers only", () => {
    open();
    expect(mockUseCustomers).toHaveBeenCalled();
    // useSellableCustomers adds a one-row INACTIVE count (disabled until a search finds nothing): no query is unfiltered
    const params = mockUseCustomers.mock.calls.map(
      (c) => c[0] as { status?: string; limit?: number },
    );
    expect(params.some((p) => p.status === "ACTIVE" && p.limit === 50)).toBe(true);
    expect(params.every((p) => p.status === "ACTIVE" || p.status === "INACTIVE")).toBe(true);
  });

  it("T16: Undo back to an old customer the picker no longer lists (inactive) still sends the move", async () => {
    mockUseCustomers.mockImplementation(() => ({
      data: { data: [{ id: "c-new", businessName: "Acme New" }] }, // the old one is inactive: not offered
    }));
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "2026-12-10T10:05:00.000Z" }),
    );
    mutateAsync.mockResolvedValue({});
    open();
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    toast.mock.calls[0][0].action.onClick();
    expect(mutateAsync).toHaveBeenCalledWith({
      id: "inv-1",
      customerId: "c-old",
      expectedUpdatedAt: "2026-12-10T10:05:00.000Z",
    });
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Back to Acme Old." })),
    );
  });
});

/** W-1909 PR-2: every refusal of the move and of the unvoid is one owned sentence with a step the user can take. */
describe("W-1909 PR-2: refusal sentences with a next step", () => {
  const refused = (reason: string, extra: Record<string, unknown> = {}) =>
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({
        response: { data: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason, ...extra } },
      }),
    );
  const submitMove = async () => {
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
  };
  const withOrder = { ...(invoice as object), orderId: "o-1" } as never;
  const openOn = (inv: unknown, from?: "order") => {
    const onNextStep = jest.fn();
    renderWithProviders(
      <ChangeCustomerDialog
        open
        onClose={jest.fn()}
        invoice={inv as never}
        onNextStep={onNextStep}
        from={from}
      />,
    );
    return onNextStep;
  };

  it("T19: from the order page an ORDER_LINKED refusal never links to the current order; it opens the invoice", async () => {
    refused("ORDER_LINKED", { detail: "ROUTE" });
    openOn(withOrder, "order");
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This order went out on a route, so its customer can't change here. Open the invoice to void it and bill the right customer.",
    );
    expect(screen.getByRole("link", { name: "Open the invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-1",
    );
    expect(screen.queryByRole("link", { name: "Open the order" })).toBeNull();
  });

  it("T19b: with no detail (an older server) the order page still never links to itself", async () => {
    refused("ORDER_LINKED");
    openOn(withOrder, "order");
    await submitMove();
    expect(screen.queryByRole("link", { name: "Open the order" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open the invoice" })).toBeInTheDocument();
  });

  it("W-1913 PR-B: a route order still on the road says so in one sentence and offers no step", async () => {
    refused("ORDER_LINKED", {
      detail: "ORDER_STATUS",
      orderStatus: "PARTIALLY_DELIVERED",
      onRoad: true,
    });
    openOn(withOrder, "order");
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This order is still on the road. Move it after it's delivered.",
    );
    expect(screen.queryByRole("link", { name: "Open the invoice" })).toBeNull();
  });

  it("W-1913 PR-B: a stop shared with other orders says so and points to Void this invoice", async () => {
    refused("ORDER_LINKED", { detail: "STOP_SHARED" });
    const onNextStep = openOn(withOrder);
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This delivery stop also has other orders, so this order can't be moved on its own. Void it and bill the right customer.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Void this invoice" }));
    expect(onNextStep).toHaveBeenCalledWith("VOID_INVOICE");
  });

  it("W-3620: the driver is at the stop: says so and offers no step", async () => {
    refused("ORDER_LINKED", { detail: "ORDER_STATUS", atStop: true });
    openOn(withOrder, "order");
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The driver is at this stop now. Try again when they finish.",
    );
    expect(screen.queryByRole("link", { name: "Open the invoice" })).toBeNull();
  });

  it("from the invoice page the same route refusal says why and offers Void this invoice", async () => {
    refused("ORDER_LINKED", { detail: "ROUTE" });
    const onNextStep = openOn(withOrder);
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This invoice's order went out on a route, so its customer can't change here. Void this invoice and bill the right customer.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Void this invoice" }));
    expect(onNextStep).toHaveBeenCalledWith("VOID_INVOICE");
  });

  it("an order that still has work to finish links to the order, not back to the invoice", async () => {
    refused("ORDER_LINKED", { detail: "OTHER_INVOICE" });
    openOn(withOrder);
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This invoice's order has another live invoice, so this one can't change customer. They move together. Try again.",
    );
    expect(screen.getByRole("link", { name: "Open the order" })).toHaveAttribute(
      "href",
      "/orders/o-1",
    );
  });

  it.each([
    [
      "ORDER_STATUS",
      "This invoice's order isn't delivered yet, so its customer can't change here. Finish or cancel the order first, then try again.",
    ],
    [
      "DELIVERY_BATCH",
      "This invoice's order is part of a delivery stop, so its customer can't change here. Void this invoice and bill the right customer.",
    ],
    [
      "COUNTER_SALE",
      "This invoice's order is a till sale, so its customer can't change. Void it and ring the sale up again for the right customer.",
    ],
    [
      "RETURN",
      "A return is recorded on this invoice's order, so its customer can't change here. Void this invoice and bill the right customer.",
    ],
    [
      "CREDIT_NOTE",
      "A credit memo is recorded on this invoice's order, so its customer can't change here. Void this invoice and bill the right customer.",
    ],
    [
      "TRANSACTION",
      "A payment is recorded on this invoice's order, so its customer can't change here. Void this invoice and bill the right customer.",
    ],
    [
      "OPEN_REVIEW",
      "This invoice's order has a change request still open, so its customer can't change yet. Resolve it, then try again.",
    ],
    [
      "TAX_EXEMPTION",
      "The new customer's tax status differs from this invoice's order, so its customer can't change here. Pick a customer with the same tax status, or void this invoice and bill the right customer.",
    ],
  ])("ORDER_LINKED detail %s has its own sentence", async (detail, sentence) => {
    refused("ORDER_LINKED", { detail });
    openOn(withOrder);
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(sentence);
    expect(screen.getByRole("alert")).not.toHaveTextContent("Cancel the order or void the invoice");
  });

  it("T22: a void till sale shows the till copy, not 'Cancel the order or void the invoice'", async () => {
    refused("ORDER_LINKED", { detail: "COUNTER_SALE" });
    openOn({ ...(withOrder as object), status: "VOID" });
    await submitMove();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "This invoice's order is a till sale, so its customer can't change. Ring the sale up again for the right customer.",
    );
    expect(alert).not.toHaveTextContent("Cancel the order or void the invoice");
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
  });

  it.each([
    [
      "DELIVERY_BATCH",
      "This invoice is part of a delivery, so its customer can't change. Create a new invoice for the right customer.",
    ],
    [
      "PAYMENT_RECORDED",
      "A payment or credit is recorded on this invoice, so its customer can't change. Create a new invoice for the right customer.",
    ],
    [
      "CREDIT_MEMO_LINKED",
      "A credit memo is linked to this invoice, so its customer can't change. Create a new invoice for the right customer.",
    ],
    [
      "LINKED_DOCUMENT",
      "This invoice is linked to another document, so its customer can't change. Create a new invoice for the right customer.",
    ],
    [
      "TOTALS_WOULD_CHANGE",
      "Moving this invoice would change what it bills (tax or currency), so its customer can't change. Create a new invoice for the right customer.",
    ],
  ])("a void invoice refused with %s is not told to void it again", async (reason, sentence) => {
    refused(reason);
    openOn({ ...(invoice as object), status: "VOID" });
    await submitMove();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(sentence);
    expect(alert).not.toHaveTextContent("Void it");
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
  });

  it.each([
    [
      "INVOICE_CHANGED_CONCURRENTLY",
      409,
      "This sale changed since you opened it. Check who it's billed to, then try again.",
    ],
    [
      "SELLING_RESTRICTED",
      409,
      "Acme New can't be sold some items on this invoice. Pick a different customer, or create a new invoice without those items.",
    ],
    [
      "RESTRICTION_OVERRIDE_REASON_INVALID",
      400,
      "The reason for selling anyway wasn't accepted. Move the invoice again and give a reason of 3 to 200 characters.",
    ],
    [undefined, 403, "You can't change an invoice's customer. Ask an admin to do it."],
    [
      undefined,
      404,
      "That customer or invoice is no longer there. Close this, reload the invoice and try again.",
    ],
  ])(
    "a move that fails with %s (%s) shows its own sentence, never the server's text",
    async (code, status, sentence) => {
      mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
        h.onError({ response: { status, data: { code, message: "RAW SERVER TEXT" } } }),
      );
      open();
      await submitMove();
      expect(screen.getByRole("alert")).toHaveTextContent(sentence);
      expect(screen.getByRole("alert")).not.toHaveTextContent("RAW SERVER TEXT");
    },
  );

  it.each([
    ["invoice", undefined],
    ["order", "order"],
  ] as const)(
    "W-1954: with the switch turned off a move says so, has no retry, and re-reads the switch on close (%s dialog)",
    async (_name, from) => {
      const spy = jest.spyOn(QueryClient.prototype, "invalidateQueries");
      mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
        h.onError({
          response: { status: 409, data: { code: "CHANGE_CUSTOMER_OFF", message: "RAW" } },
        }),
      );
      renderWithProviders(
        <ChangeCustomerDialog
          open
          onClose={jest.fn()}
          invoice={invoice}
          from={from}
          onNextStep={jest.fn()}
        />,
      );
      await submitMove();
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(
        "Changing the customer is turned off for this business. Ask support to make the change.",
      );
      expect(alert).not.toHaveTextContent(/try again|RAW/i);
      expect(spy).not.toHaveBeenCalled(); // re-read only when the user closes, so the sentence stays readable
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(spy).toHaveBeenCalledWith({ queryKey: expect.arrayContaining(["features"]) });
      spy.mockRestore();
    },
  );

  it("a READ_ONLY workspace is told so, not that it lacks permission", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({ response: { status: 403, data: { code: "READ_ONLY", message: "RAW" } } }),
    );
    open();
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(readOnlyRefusalCopy());
    expect(screen.getByRole("alert")).not.toHaveTextContent(
      "You can't change an invoice's customer",
    );
  });

  it("a failure where trying again can work keeps the retry line", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({ response: { status: 500, data: {} } }),
    );
    open();
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The customer could not be changed. Try again.",
    );
  });

  it("T20: a sent invoice says who it went to and offers the step; once it is a draft the dialog reopens on its own", async () => {
    const onRevert = jest.fn((after?: (reverted: boolean) => void) => after?.(true)); // the page reverted it
    const sent = { ...(invoice as object), status: "SENT", payments: [] } as never;
    const { rerender } = renderWithProviders(
      <ChangeCustomerAction
        invoice={sent}
        readOnly={false}
        onRevert={onRevert}
        onVoid={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(
      screen.getByText(
        "This invoice was issued to Acme Old. Return it to draft to change the customer.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Revert to draft" }));
    expect(onRevert).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("Search customers")).toBeNull();
    rerender(
      <ChangeCustomerAction
        invoice={invoice}
        readOnly={false}
        onRevert={onRevert}
        onVoid={jest.fn()}
      />,
    );
    expect(await screen.findByLabelText("Search customers")).toBeInTheDocument();
  });

  describe("W-1909 PR-2 fix round: a sent invoice never gets a Revert the server refuses", () => {
    const sentWith = (payments: unknown[], status = "SENT") =>
      ({ ...(invoice as object), status, payments }) as never;
    const openAction = (inv: never, onRevert = jest.fn()) => {
      renderWithProviders(
        <ChangeCustomerAction
          invoice={inv}
          readOnly={false}
          onRevert={onRevert}
          onVoid={jest.fn()}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
    };
    it.each(["SENT", "VIEWED", "OVERDUE"])(
      "%s with a cleared cash/check/card payment: the payment sentence, no button",
      (status) => {
        openAction(sentWith([{ method: "CASH", status: "PAID" }], status));
        expect(
          screen.getByText(INVOICE_CUSTOMER_MOVE_SENT_PAYMENT_COPY.message),
        ).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Revert to draft" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
      },
    );
    it("a post-dated check that has not cleared: says so and what to do, no button", () => {
      openAction(sentWith([{ method: "CHECK", status: "PENDING" }]));
      expect(screen.getByText(INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY.message)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Revert to draft" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
    });
    it("a credit only: the void step (voidInvoice allows it), not Revert", () => {
      const onVoid = jest.fn();
      renderWithProviders(
        <ChangeCustomerAction
          invoice={sentWith([{ method: "CREDIT_NOTE", status: "PAID" }])}
          readOnly={false}
          onRevert={jest.fn()}
          onVoid={onVoid}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      expect(screen.queryByRole("button", { name: "Revert to draft" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Void this invoice" }));
      expect(onVoid).toHaveBeenCalledTimes(1);
    });
    it("no payment rows: Revert to draft is still the step", () => {
      openAction(sentWith([]));
      expect(screen.getByRole("button", { name: "Revert to draft" })).toBeInTheDocument();
    });
    it("a revert that was cancelled or refused never reopens the dialog later", async () => {
      const onRevert = jest.fn((after?: (reverted: boolean) => void) => after?.(false));
      const { rerender } = renderWithProviders(
        <ChangeCustomerAction
          invoice={sentWith([])}
          readOnly={false}
          onRevert={onRevert}
          onVoid={jest.fn()}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      fireEvent.click(screen.getByRole("button", { name: "Revert to draft" }));
      rerender(
        <ChangeCustomerAction
          invoice={invoice}
          readOnly={false}
          onRevert={onRevert}
          onVoid={jest.fn()}
        />,
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.queryByLabelText("Search customers")).toBeNull();
    });
  });

  describe("W-1909 PR-2 beta F2 and F8", () => {
    it("F2: a void invoice from an order that is not delivered: no 'cancel the order' (it is refused anyway), the new-invoice step", async () => {
      refused("ORDER_LINKED", { detail: "ORDER_STATUS", orderStatus: "CANCELLED" });
      openOn({ ...(invoice as object), status: "VOID", orderId: "o-1" });
      await submitMove();
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(
        "This invoice's order isn't delivered yet, so its customer can't change here. Create a new invoice for the right customer.",
      );
      expect(alert).not.toHaveTextContent("Finish or cancel the order");
      expect(screen.queryByRole("link", { name: "Open the order" })).toBeNull();
    });

    it("F2: while the order is still open the order is the step, not a new invoice", async () => {
      refused("ORDER_LINKED", { detail: "ORDER_STATUS", orderStatus: "CONFIRMED" });
      openOn({ ...(invoice as object), status: "VOID", orderId: "o-1" });
      await submitMove();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "This invoice belongs to an order that is still open, so it can't move on its own. Open the order to change it.",
      );
      expect(screen.getByRole("link", { name: "Open the order" })).toHaveAttribute(
        "href",
        "/orders/o-1",
      );
    });

    it("a sent invoice holding only a credit gets the void step from the shared copy, not Revert to draft", () => {
      const c = invoiceCustomerMoveCopy({ reason: "NOT_DRAFT", status: "SENT", creditOnly: true });
      expect(c?.nextStep).toBe("VOID_INVOICE");
      expect(invoiceCustomerMoveCopy({ reason: "NOT_DRAFT", status: "SENT" })?.nextStep).toBe(
        "REVERT_TO_DRAFT",
      );
    });

    it("shared copy: PAID names Reopen first (counter sale: plain sentence; order-linked: the order decides); PARTIAL names Void payment", () => {
      const copy = (status: string, extra = {}) =>
        invoiceCustomerMoveCopy({ reason: "NOT_DRAFT", status, externalPayment: true, ...extra });
      expect(copy("PAID")?.message).toContain("reopen the invoice, use Void payment");
      expect(copy("PAID", { orderLinked: true })?.message).toContain("choose Change again");
      expect(copy("PAID", { walkInSale: true, orderLinked: true })?.message).toBe(
        "This is a paid counter sale, so it can't change customer yet.",
      );
      expect(copy("PARTIAL")?.message).toContain("Void payment");
      expect(copy("PAID", { paymentUncleared: true })?.message).toContain("reopen the invoice");
      for (const status of ["PARTIAL", "SENT"])
        expect(copy(status, { paymentUncleared: true })?.message).toBe(
          INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY.message,
        );
      for (const status of ["PAID", "PARTIAL", "SENT"]) expect(copy(status)?.nextStep).toBeNull();
    });

    it("F8: a customer who exists but is inactive is named, with the step", async () => {
      mockUseCustomers.mockImplementation(((p: { status?: string }) =>
        p.status === "INACTIVE"
          ? {
              data: {
                data: [{ id: "c-dorm", businessName: "Acme Dormant" }],
                meta: { total: 1 },
              },
            }
          : { data: { data: [] } }) as never);
      open();
      fireEvent.change(screen.getByLabelText("Search customers"), { target: { value: "Dorm" } });
      expect(
        await screen.findByText(
          "Acme Dormant is inactive. Reactivate them in Customers to move this invoice to them.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("No customers found.")).toBeNull();
    });
  });

  describe("W-1909 PR-2 fix round: a void invoice whose order has a live invoice", () => {
    it("names the live invoice and links to it; never says to void the extra invoice", async () => {
      mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
        h.onError({
          response: {
            data: {
              code: "INVOICE_CUSTOMER_MOVE_REFUSED",
              reason: "ORDER_LINKED",
              detail: "OTHER_INVOICE",
              otherInvoice: { id: "inv-live", invoiceNumber: "INV-0042" },
            },
          },
        }),
      );
      openOn({ ...(invoice as object), status: "VOID", orderId: "o-1" });
      await pickNew();
      fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        "This order already has a live invoice (INV-0042). Change the customer on that invoice instead. This void invoice stays as a record.",
      );
      expect(alert).not.toHaveTextContent("Void the extra invoice");
      expect(screen.getByRole("link", { name: "Open INV-0042" })).toHaveAttribute(
        "href",
        "/invoices/inv-live",
      );
    });
  });

  it.each(["PAID", "PARTIAL"])(
    "T21: %s shows Change, the payment sentence and Void this invoice",
    (status) => {
      const onVoid = jest.fn();
      renderWithProviders(
        <ChangeCustomerAction
          invoice={
            {
              ...(invoice as object),
              status,
              payments: [{ method: "CREDIT_NOTE", status: "PAID" }], // a credit alone does not stop a void
            } as never
          }
          readOnly={false}
          onRevert={jest.fn()}
          onVoid={onVoid}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      expect(
        screen.getByText(
          "A payment or credit is recorded on this invoice, so it can't move. Void it and create a new one for the right customer.",
        ),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Void this invoice" }));
      expect(onVoid).toHaveBeenCalledTimes(1);
    },
  );

  // The W-1913 panel's User advocate found this dead end: voidInvoice refuses cash, check and card money.
  const EXTERNAL =
    "A payment is recorded on this invoice. To move it, first use Void payment on it, then void the invoice and create a new one for the right customer.";
  const PAID_REOPEN =
    "A payment is recorded on this paid invoice. To move it, reopen the invoice, use Void payment on the payment, then change the customer.";
  const withMoney = (status: string, payments: unknown[]) =>
    ({ ...(invoice as object), status, payments }) as never;
  it("PARTIAL with cash, check or card money recorded: Void payment is on the page, and no Void button", () => {
    renderWithProviders(
      <ChangeCustomerAction
        invoice={withMoney("PARTIAL", [{ method: "CASH", status: "PAID" }])}
        readOnly={false}
        onRevert={jest.fn()}
        onVoid={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getByText(EXTERNAL)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
  });
  it("PAID with cash, check or card money: the page hides Void payment, so the sentence starts with Reopen invoice, and the button is here", () => {
    const onReopen = jest.fn();
    renderWithProviders(
      <ChangeCustomerAction
        invoice={withMoney("PAID", [{ method: "CASH", status: "PAID" }])}
        readOnly={false}
        onRevert={jest.fn()}
        onVoid={jest.fn()}
        onReopen={onReopen}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getByText(PAID_REOPEN)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reopen invoice" }));
    expect(onReopen).toHaveBeenCalledTimes(1);
  });
  it("an uncleared check: PARTIAL says it hasn't cleared; PAID names the reopen path (Void payment is hidden there)", () => {
    const run = (status: string) => {
      const view = renderWithProviders(
        <ChangeCustomerAction
          invoice={withMoney(status, [{ method: "CHECK", status: "PENDING" }])}
          readOnly={false}
          onRevert={jest.fn()}
          onVoid={jest.fn()}
          onReopen={jest.fn()}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      return view;
    };
    const partial = run("PARTIAL");
    expect(screen.getByText(INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY.message)).toBeInTheDocument();
    partial.unmount();
    run("PAID");
    expect(screen.getByText(PAID_REOPEN)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reopen invoice" })).toBeInTheDocument();
  });
  it("a PAID walk-in counter sale: the plain sentence, no Reopen invoice button, no Void button", () => {
    renderWithProviders(
      <ChangeCustomerAction
        invoice={
          {
            ...(withMoney("PAID", [{ method: "CASH", status: "PAID" }]) as object),
            orderId: "o-1",
            customer: { id: "c-w", businessName: "Walk-in", isWalkIn: true },
          } as never
        }
        readOnly={false}
        onRevert={jest.fn()}
        onVoid={jest.fn()}
        onReopen={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(
      screen.getByText("This is a paid counter sale, so it can't change customer yet."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reopen invoice" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
  });
  it("a PAID walk-in sale with cleared cash and a pending check: the counter-sale sentence, no Reopen button", () => {
    renderWithProviders(
      <ChangeCustomerAction
        invoice={
          {
            ...(withMoney("PAID", [
              { method: "CASH", status: "PAID" },
              { method: "CHECK", status: "PENDING" },
            ]) as object),
            orderId: "o-1",
            customer: { id: "c-w", businessName: "Walk-in", isWalkIn: true },
          } as never
        }
        readOnly={false}
        onRevert={jest.fn()}
        onVoid={jest.fn()}
        onReopen={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(
      screen.getByText("This is a paid counter sale, so it can't change customer yet."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reopen invoice" })).toBeNull();
  });
  it("a PAID order-linked invoice: the order still decides the move after the reopen", () => {
    renderWithProviders(
      <ChangeCustomerAction
        invoice={
          {
            ...(withMoney("PAID", [{ method: "CASH", status: "PAID" }]) as object),
            orderId: "o-1",
          } as never
        }
        readOnly={false}
        onRevert={jest.fn()}
        onVoid={jest.fn()}
        onReopen={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getByText(/If this invoice's order doesn't allow the move/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reopen invoice" })).toBeInTheDocument();
  });

  it("a draft refused for money received (externalPayment) shows the same sentence and no Void button", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({
        response: {
          status: 409,
          data: {
            code: "INVOICE_CUSTOMER_MOVE_REFUSED",
            reason: "PAYMENT_RECORDED",
            message: "RAW",
            nextStep: null,
            externalPayment: true,
          },
        },
      }),
    );
    open();
    await submitMove();
    expect(screen.getByRole("alert")).toHaveTextContent(EXTERNAL);
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
  });

  describe("the moved view of a void invoice", () => {
    const voided = { ...(invoice as object), status: "VOID" } as never;
    const landMove = () =>
      mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
        h.onSuccess({ updatedAt: "2026-12-10T10:05:00.000Z" }),
      );
    const openMoved = async (onUnvoid: (v: unknown) => Promise<unknown>, inv: unknown = voided) => {
      const onClose = jest.fn();
      const onMoved = jest.fn();
      const view = renderWithProviders(
        <ChangeCustomerDialog
          open
          onClose={onClose}
          invoice={inv as never}
          onNextStep={jest.fn()}
          onMoved={onMoved}
          onUnvoid={onUnvoid as never}
        />,
      );
      await submitMove();
      await screen.findByText("Moved to Acme New. It's still void.");
      return { onClose, onMoved, ...view };
    };

    it("Undo moves the invoice back to the previous customer with the fresh token", async () => {
      landMove();
      mutateAsync.mockResolvedValue({});
      const { onClose, onMoved } = await openMoved(jest.fn());
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(mutateAsync).toHaveBeenCalledWith({
        id: "inv-1",
        customerId: "c-old",
        expectedUpdatedAt: "2026-12-10T10:05:00.000Z",
      });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(onMoved).toHaveBeenCalledTimes(2);
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Back to Acme Old." }));
    });

    it("a refused Undo stays on the moved view with its sentence", async () => {
      landMove();
      mutateAsync.mockRejectedValue({
        response: { status: 409, data: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "STALE" } },
      });
      const { onClose } = await openMoved(jest.fn());
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Someone changed this invoice since you opened it. Reload it and try again.",
      );
      expect(onClose).not.toHaveBeenCalled();
    });

    it("the reopened sentence names the customer as the page re-read it, not the name stored at move time", async () => {
      landMove();
      const onUnvoid = jest.fn().mockResolvedValue({});
      const { rerender, onClose, onMoved } = await openMoved(onUnvoid);
      rerender(
        <ChangeCustomerDialog
          open
          onClose={onClose}
          invoice={
            {
              ...(voided as object),
              customer: { id: "c-new", businessName: "Acme New Ltd" },
            } as never
          }
          onNextStep={jest.fn()}
          onMoved={onMoved}
          onUnvoid={onUnvoid as never}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Unvoid now" }));
      expect(
        await screen.findByText("Reopened as a draft for Acme New Ltd. Check it, then send."),
      ).toBeInTheDocument();
    });

    it("Unvoid now stays disabled while the Sell anyway re-send is in flight", async () => {
      landMove();
      const onUnvoid = jest
        .fn()
        .mockRejectedValueOnce(warning409)
        .mockImplementationOnce(() => new Promise(() => undefined));
      await openMoved(onUnvoid);
      fireEvent.click(screen.getByRole("button", { name: "Unvoid now" }));
      fireEvent.change(await screen.findByPlaceholderText("Why is this sale OK?"), {
        target: { value: "Owner approved" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Sell anyway" }));
      await waitFor(() => expect(onUnvoid).toHaveBeenCalledTimes(2));
      expect(screen.getByRole("button", { name: /Unvoid now/ })).toBeDisabled();
    });

    it.each([
      [
        "a 400 'only VOID invoices' refusal",
        400,
        {},
        "This invoice is no longer void. Reload it to see where it stands.",
      ],
      [
        "ORDER_BILLING_CHANGED with no reason",
        409,
        { code: "ORDER_BILLING_CHANGED" },
        "This invoice changed while you were working. Reload it, then unvoid it again.",
      ],
      [
        "INVOICE_CHANGED_CONCURRENTLY",
        409,
        { code: "INVOICE_CHANGED_CONCURRENTLY" },
        "This invoice changed while you were working. Reload it, check the customer, then unvoid.",
      ],
      [
        "SELLING_RESTRICTED",
        409,
        { code: "SELLING_RESTRICTED" },
        "An item on this invoice can't be sold to this customer, so it can't be restored. Create a new invoice without that item.",
      ],
      [
        "RESTRICTION_OVERRIDE_REASON_INVALID",
        400,
        { code: "RESTRICTION_OVERRIDE_REASON_INVALID" },
        "The reason for selling anyway wasn't accepted. Unvoid again and give a reason of 3 to 200 characters.",
      ],
    ])(
      "an unvoid refused with %s shows its own sentence",
      async (_label, status, data, sentence) => {
        landMove();
        const onUnvoid = jest.fn().mockRejectedValue({
          response: { status, data: { ...data, message: "RAW SERVER TEXT" } },
        });
        await openMoved(onUnvoid);
        fireEvent.click(screen.getByRole("button", { name: "Unvoid now" }));
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(sentence);
        expect(alert).not.toHaveTextContent("RAW SERVER TEXT");
        expect(alert).not.toHaveTextContent("Could not unvoid. Try again.");
      },
    );

    // W-3624: with no answer the unvoid may have landed, so the line says to check first, then try again.
    it("an unvoid that fails with no answer says to check, then try again", async () => {
      landMove();
      await openMoved(jest.fn().mockRejectedValue(new Error("network")));
      fireEvent.click(screen.getByRole("button", { name: "Unvoid now" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "this may not have gone through. Refresh to check, then try again.",
      );
    });
  });
});

describe("W-1909 PR-3: an admin moves a sent, unpaid invoice in one step", () => {
  const sentInvoice = {
    ...(invoice as object),
    status: "SENT",
    sentAt: "2026-12-01T10:00:00.000Z",
    sendState: { state: "unchanged", lastSentAt: "2026-12-02T10:00:00.000Z", lastSentTo: null },
    payments: [],
  } as never;
  const openSent = (canMoveSent: boolean) => {
    const onNextStep = jest.fn();
    renderWithProviders(
      <ChangeCustomerDialog
        open
        onClose={jest.fn()}
        invoice={sentInvoice}
        onNextStep={onNextStep}
        canMoveSent={canMoveSent}
      />,
    );
    return onNextStep;
  };

  it.each(["SENT", "PAID"])(
    "W-3911: an admin moves a %s invoice with the reason box left empty",
    async (status) => {
      mutate.mockClear();
      renderWithProviders(
        <ChangeCustomerDialog
          open
          onClose={jest.fn()}
          invoice={{ ...(sentInvoice as object), status } as never}
          onNextStep={jest.fn()}
          canMoveSent
        />,
      );
      await pickNew();
      if (status === "SENT")
        expect(
          screen.getByText(
            "This invoice goes back to draft under the new customer. Review it, then issue it again.",
          ),
        ).toBeInTheDocument();
      if (status === "PAID") fireEvent.click(screen.getByRole("radio", { name: "Acme New paid" }));
      expect(screen.getByLabelText("Reason (optional)")).toHaveValue("");
      expect(screen.queryByText("Add a reason to continue.")).toBeNull();
      expect(screen.getByRole("button", { name: "Move to Acme New" })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
      expect(mutate.mock.calls[0][0]).toMatchObject({ customerId: "c-new" });
      expect(mutate.mock.calls[0][0].reason).toBeUndefined();
    },
  );

  it("W-3620: a sent invoice's result, which stays open, says the order needs a new stop", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "2026-12-07T10:05:00.000Z", needsStop: true }),
    );
    openSent(true);
    await pickNew();
    fireEvent.change(screen.getByPlaceholderText("For example: billed to the wrong account"), {
      target: { value: "wrong account" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByText("This order needs a new stop.")).toBeInTheDocument();
  });

  it("W2: success stays open on the moved-and-returned sentence; Move back posts the old customer with the fresh token and toasts the after-Undo sentence", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "2026-12-07T10:05:00.000Z" }),
    );
    mutateAsync.mockResolvedValue({});
    openSent(true);
    await pickNew();
    fireEvent.change(screen.getByPlaceholderText("For example: billed to the wrong account"), {
      target: { value: "wrong account" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(mutate.mock.calls[0][0]).toMatchObject({ reason: "wrong account" });
    expect(
      screen.getByText(
        `Moved to Acme New and returned to draft. Acme Old already has the copy sent on ${fmtDate("2026-12-02T10:00:00.000Z")}. Send this one to Acme New.`,
      ),
    ).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled(); // no timer: the dialog holds the result
    fireEvent.click(screen.getByRole("button", { name: "Move back to Acme Old" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({
        id: "inv-1",
        customerId: "c-old",
        expectedUpdatedAt: "2026-12-07T10:05:00.000Z",
      }),
    );
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Back to Acme Old, as a draft. Send it if Acme Old should have it.",
        }),
      ),
    );
  });

  it("W3 (guard): without canMoveSent a SENT invoice keeps the sent sentence and Return to draft, no picker; the admin hint follows it", () => {
    openSent(false);
    expect(
      screen.getByText(
        "This invoice was issued to Acme Old. Return it to draft to change the customer.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("An admin can move it in one step.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revert to draft" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Search customers")).toBeNull();
  });

  it("fix 2: the admin hint shows only for a non-admin with no payment row of any status; a VOID row hides it for both", () => {
    const voided = {
      ...(sentInvoice as object),
      payments: [{ id: "p1", status: "VOID", method: "CASH", amount: 10 }],
    } as never;
    for (const canMoveSent of [true, false]) {
      const { unmount } = renderWithProviders(
        <ChangeCustomerDialog
          open
          onClose={jest.fn()}
          invoice={voided}
          onNextStep={jest.fn()}
          canMoveSent={canMoveSent}
        />,
      );
      expect(screen.queryByText("An admin can move it in one step.")).toBeNull();
      unmount();
    }
  });

  it("fix 5: no sent date renders no date phrase, never 'sent on —'", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "2026-12-07T10:05:00.000Z" }),
    );
    renderWithProviders(
      <ChangeCustomerDialog
        open
        onClose={jest.fn()}
        invoice={
          {
            ...(sentInvoice as object),
            sendState: { state: "markedSentNotEmailed", lastSentAt: "2026-12-01T10:00:00.000Z" },
          } as never
        }
        onNextStep={jest.fn()}
        canMoveSent
      />,
    );
    await pickNew();
    fireEvent.change(screen.getByPlaceholderText("For example: billed to the wrong account"), {
      target: { value: "wrong account" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(
      screen.getByText("Moved to Acme New and returned to draft. Send this one to Acme New."),
    ).toBeInTheDocument();
  });

  it("W4: a refusal shows the usual words and next step", async () => {
    openSent(true);
    await pickNew();
    fireEvent.change(screen.getByPlaceholderText("For example: billed to the wrong account"), {
      target: { value: "x" },
    });
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({
        response: {
          data: {
            code: "INVOICE_CUSTOMER_MOVE_REFUSED",
            reason: "NOT_DRAFT",
            nextStep: "REVERT_TO_DRAFT",
          },
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByRole("button", { name: "Revert to draft" })).toBeInTheDocument();
  });
});

describe("W-1913 PR-A: an admin moves a PAID invoice when the new customer paid", () => {
  const paidWith = (method: string, checkStatus?: string) =>
    ({
      ...(invoice as object),
      status: "PAID",
      payments: [{ id: "p1", status: "PAID", method, amount: 100, checkStatus }],
    }) as never;
  const openPaid = (o: { admin?: boolean; give?: () => void; inv?: never } = {}) =>
    renderWithProviders(
      <ChangeCustomerDialog
        open
        onClose={jest.fn()}
        invoice={o.inv ?? paidWith("CHECK", "DEPOSITED")}
        onNextStep={jest.fn()}
        canMoveSent={o.admin ?? true}
        onGiveCredit={o.give}
      />,
    );
  const refuseWith = (reason: string) =>
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({ response: { data: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason } } }),
    );
  const answerAndMove = (name: string) => {
    fireEvent.change(screen.getByPlaceholderText("For example: billed to the wrong account"), {
      target: { value: "wrong account" },
    });
    fireEvent.click(screen.getByRole("radio", { name }));
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
  };

  it("Who paid appears only after a customer is picked, names both customers, and holds no default", async () => {
    openPaid();
    expect(screen.queryByText(/Who paid/)).toBeNull();
    await pickNew();
    expect(screen.getByRole("radiogroup", { name: "Who paid $100.00?" })).toBeInTheDocument();
    for (const name of ["Acme New paid", "Acme Old paid", "Not sure"])
      expect(screen.getByRole("radio", { name })).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByText("If this check bounces later, the fee and the balance will be on Acme New."),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("For example: billed to the wrong account"), {
      target: { value: "wrong account" },
    });
    expect(screen.getByRole("button", { name: "Move to Acme New" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Not sure" }));
    expect(
      screen.getByText(
        "Check the check number, reference or check image on this invoice's payments, then choose again.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Acme New paid" }));
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(mutate.mock.calls.at(-1)?.[0]).toMatchObject({
      paidBy: "NEW_CUSTOMER",
      reason: "wrong account",
    });
  });

  it("W-3911: X clears the who-paid answer with the picked customer", async () => {
    openPaid();
    await pickNew();
    fireEvent.click(screen.getByRole("radio", { name: "Acme New paid" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick a different customer" }));
    await pickNew();
    expect(screen.getByRole("radio", { name: "Acme New paid" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(screen.getByRole("button", { name: "Move to Acme New" })).toBeDisabled();
  });

  it("the bounce sentence shows only for a check that has not cleared", async () => {
    openPaid({ inv: paidWith("CHECK", "CLEARED") });
    await pickNew();
    expect(screen.queryByText(/If this check bounces/)).toBeNull();
  });

  it("OLD_CUSTOMER and NOT_SURE: the step opens Give credit for the old customer", async () => {
    refuseWith("WHO_PAID");
    const give = jest.fn();
    openPaid({ give });
    await pickNew();
    answerAndMove("Acme Old paid");
    fireEvent.click(screen.getByRole("button", { name: "Give credit to Acme Old" }));
    expect(give).toHaveBeenCalledTimes(1);
  });

  it("where credit memos are off there is no button, and the sentence says who keeps the invoice", async () => {
    refuseWith("WHO_PAID");
    openPaid();
    await pickNew();
    answerAndMove("Acme Old paid");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The invoice stays with Acme Old, who paid it.",
    );
    expect(screen.queryByRole("button", { name: /Give credit/ })).toBeNull();
  });

  it("when the new customer paid, no refusal tells the admin to bill again", async () => {
    for (const reason of ["CARD_OR_ONLINE", "EXCESS_KEPT", "PAID_MONEY_LINKED"]) {
      refuseWith(reason);
      const { unmount } = openPaid({ give: jest.fn() });
      await pickNew();
      answerAndMove("Acme New paid");
      expect(screen.getByRole("alert")).toHaveTextContent(/stays with Acme Old/);
      expect(screen.getByRole("alert")).not.toHaveTextContent(/credit memo|new invoice|bill/i);
      expect(screen.queryByRole("button", { name: /Give credit/ })).toBeNull();
      unmount();
    }
  });

  it("a PAID payment group says the invoice stays; a $& in the name is not expanded", async () => {
    refuseWith("PAYMENT_GROUP");
    const inv = {
      ...(paidWith("CHECK", "DEPOSITED") as object),
      customer: { id: "c-old", businessName: "Acme $& Old" },
    } as never;
    openPaid({ inv });
    await pickNew();
    answerAndMove("Acme New paid");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This payment also covers another invoice, so this invoice stays with Acme $& Old.",
    );
  });

  it("a non-admin keeps today's sentence and no question", () => {
    openPaid({ admin: false });
    expect(screen.queryByText(/Who paid/)).toBeNull();
    expect(screen.queryByLabelText("Search customers")).toBeNull();
  });

  describe("W-1949 nits", () => {
    const undoToast = async (reason: string) => {
      mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
        h.onSuccess({ updatedAt: "2026-12-07T10:05:00.000Z" }),
      );
      mutateAsync.mockRejectedValue({
        response: { data: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason } },
      });
      openPaid();
      await pickNew();
      answerAndMove("Acme New paid");
      toast.mock.calls[0][0].action.onClick();
      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Could not undo" })),
      );
      return toast.mock.calls.find((c) => c[0].title === "Could not undo")![0];
    };

    it("(a) a refused Undo of a PAID move says 'something was recorded' only when that is the refusal", async () => {
      const t = await undoToast("NOT_DRAFT");
      expect(t.description).toMatch(/Something was recorded on this invoice after the move/);
    });

    it("(a) a STALE Undo gets the STALE sentence, not the 'recorded' one", async () => {
      const t = await undoToast("STALE");
      expect(t.description).toBe(invoiceCustomerMoveCopy({ reason: "STALE" })?.message);
      expect(t.description).not.toMatch(/Something was recorded/);
    });

    it("(c) a PAID invoice with no money on it asks 'Who paid this invoice?', not '$0.00'", async () => {
      openPaid({
        inv: { ...(paidWith("CASH") as object), payments: [], total: 0 } as never,
      });
      await pickNew();
      expect(
        screen.getByRole("radiogroup", { name: "Who paid this invoice?" }),
      ).toBeInTheDocument();
      expect(screen.queryByText(/\$0\.00/)).toBeNull();
    });
  });
});

describe("W-1913 PR-B / W-3911: a route order's move takes an optional reason", () => {
  it("a DRAFT that is not routed still has an optional reason", async () => {
    open();
    await pickNew();
    expect(screen.getByLabelText("Reason (optional)")).toBeInTheDocument();
  });

  it("invoice page: a routed DRAFT moves with no reason for an admin; an operator sees no Change on it", async () => {
    const routed = { ...(invoice as object), routed: true } as never;
    mockRole = "OPERATOR";
    const { unmount } = renderWithProviders(
      <ChangeCustomerAction
        invoice={routed}
        readOnly={false}
        onRevert={jest.fn()}
        onVoid={jest.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    unmount();
    mockRole = "TENANT_ADMIN";
    renderWithProviders(
      <ChangeCustomerAction
        invoice={routed}
        readOnly={false}
        onRevert={jest.fn()}
        onVoid={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await pickNew();
    expect(screen.getByRole("button", { name: "Move to Acme New" })).toBeEnabled();
    mockRole = undefined;
  });

  it("both Undo paths name the move they undo (undoOf) and send no reason", async () => {
    mutateAsync.mockClear();
    mutateAsync.mockResolvedValue({ updatedAt: "t2", customerMoveId: "move-1" });
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (m: unknown) => void }) =>
      h.onSuccess({ updatedAt: "t1", customerMoveId: "move-1" }),
    );
    open();
    await pickNew();
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    const undo = toast.mock.calls.at(-1)![0].action;
    await undo.onClick();
    expect(mutateAsync.mock.calls[0][0]).toEqual({
      id: "inv-1",
      customerId: "c-old",
      expectedUpdatedAt: "t1",
      undoOf: "move-1",
    });
  });
});

describe("W-2616: Change customer on an invoice-led sale", () => {
  const paid = (method: string) => ({ id: "p1", amount: 5, method, status: "PAID" });
  const sale = (over: object) =>
    ({ ...(invoice as object), status: "SENT", orderId: "o1", payments: [], ...over }) as never;
  const show = (inv: never, canMoveSent = false, onReopen?: () => void) =>
    renderWithProviders(
      <ChangeCustomerDialog
        open
        onClose={jest.fn()}
        invoice={inv}
        canMoveSent={canMoveSent}
        onReopen={onReopen}
        onNextStep={jest.fn()}
      />,
    );

  it("staff on a sent sale read Ask an admin, with no Revert to draft", () => {
    mockLed = true;
    show(sale({}));
    expect(screen.getByText("Ask an admin to change the customer.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revert to draft" })).toBeNull();
  });

  it("the same invoice with the switch off keeps Revert to draft", () => {
    show(sale({}));
    expect(screen.getByRole("button", { name: "Revert to draft" })).toBeInTheDocument();
  });

  it.each([
    ["paid", "PAID", "PAID"],
    ["partly paid", "PARTIAL", "PAID"],
    ["sent, with a payment", "SENT", "PAID"],
    ["partly paid, check not cleared", "PARTIAL", "DRAFT"],
  ])("staff on a %s sale read Ask an admin, with no other step", (_n, status, payStatus) => {
    mockLed = true;
    show(sale({ status, payments: [{ ...paid("CASH"), status: payStatus }] }), false, jest.fn());
    expect(screen.getByText("Ask an admin to change the customer.")).toBeInTheDocument();
    expect(screen.queryByText(/payment first/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Reopen|Revert|Void/ })).toBeNull();
  });

  it("an admin picks the new customer on a sent sale whose only payment is voided", () => {
    mockLed = true;
    show(sale({ payments: [{ ...paid("CASH"), status: "VOID" }] }), true);
    expect(screen.getByLabelText("Search customers")).toBeInTheDocument();
  });

  it("a server refusal with saleStep shows the sale sentence", async () => {
    mockLed = true;
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({
        response: {
          data: {
            code: "INVOICE_CUSTOMER_MOVE_REFUSED",
            reason: "NOT_DRAFT",
            saleStep: "ASK_ADMIN",
          },
        },
      }),
    );
    show(sale({}), true);
    await pickNew();
    fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Ask an admin to change the customer.");
    expect(screen.queryByRole("button", { name: "Revert to draft" })).toBeNull();
  });
});

describe("W-3620: the licence question a new order for this customer gets", () => {
  const refused = {
    response: {
      status: 409,
      data: {
        code: "REGULATED_AUTH_REQUIRED",
        blockedCategories: [
          { trackedCategoryId: "cat-1", categoryName: "Tobacco", reason: "NO_AUTH" },
        ],
      },
    },
  };

  it("cancel keeps the pick and the reason; taking responsibility for this order moves it", async () => {
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError(refused),
    );
    renderWithProviders(
      <ChangeCustomerDialog
        open
        onClose={jest.fn()}
        invoice={{ ...(invoice as object), orderId: "ord-1" } as never}
        onNextStep={jest.fn()}
      />,
    );
    await pickNew();
    fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByText("Acme New has no license on file for Tobacco.")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" }).at(-1)!);
    expect(screen.queryByText("License needed")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mutate).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    fireEvent.click(screen.getByRole("button", { name: /Sell and take responsibility/ }));
    fireEvent.change(screen.getByLabelText("Type your business name to confirm"), {
      target: { value: "Acme" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm and save" }));
    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(3));
    expect(mockOverride).toHaveBeenCalledWith(
      expect.objectContaining({ trackedCategoryId: "cat-1", scope: "ORDER:ord-1" }),
    );
    expect(mutate.mock.calls[2][0]).toEqual(mutate.mock.calls[0][0]);
    expect(mutate.mock.calls[2][0]).toMatchObject({ customerId: "c-new", reason: "wrong" });
  });

  it("a person who can't answer it reads what is missing", () => {
    expect(moveFailureCopy(refused)).toContain("no verified license on file");
  });
});

it("W-3911: an older API still asking for a reason says so, in the move window's words", () => {
  const err = {
    response: { status: 400, data: { code: "AUDIT_REASON_REQUIRED", message: "server text" } },
  };
  expect(moveFailureCopy(err)).toBe("Add a reason for this change.");
});

describe("W-3910: the whole sale moves", () => {
  const row = (n: number, status: string, total: number) => ({
    id: `inv-${n}`,
    invoiceNumber: `INV-104${n}`,
    status,
    total,
    updatedAt: `2026-12-07T1${n}:00:00.000Z`,
  });
  const order = (over: object = {}) => ({
    data: {
      customerId: "c-old",
      orderNumber: "312",
      status: "PARTIALLY_DELIVERED",
      invoices: [row(1, "DRAFT", 40), row(2, "PAID", 60), row(3, "SENT", 10.5), row(4, "VOID", 7)],
      ...over,
    },
    isFetching: false,
  });
  const sale = { ...(invoice as object), orderId: "o-1" };
  const show = async (inv: object = sale, canMoveSent = true) => {
    const dialog = (shown: object) => (
      <ChangeCustomerDialog
        open
        onClose={jest.fn()}
        invoice={shown as never}
        canMoveSent={canMoveSent}
        onNextStep={jest.fn()}
      />
    );
    const { rerender } = renderWithProviders(dialog(inv));
    await pickNew();
    return (again: object) => rerender(dialog(again)); // the page read the invoice again
  };
  const list = () => screen.queryByRole("region", { name: "These move together to Acme New" });
  const moveIt = () => screen.getByRole("button", { name: "Move to Acme New" });

  it("lists every invoice, the order and the total, asks who paid once, and sends what was shown", async () => {
    mockOrder = order();
    await show();
    expect([...list()!.querySelectorAll("li, p")].map((e) => e.textContent)).toEqual([
      "These move together to Acme New",
      "INV-1041 · Draft$40.00",
      "INV-1042 · Paid$60.00",
      "INV-1043 · Issued$10.50",
      "Order 312 · Partly delivered",
      "Total$110.50",
      "Payments stay on these invoices.",
      "What is still to be delivered goes to Acme New.",
      "INV-1043 goes back to draft. Send it again to Acme New.",
      "INV-1044 is void and stays where it is.",
    ]);
    expect(screen.getByText("Who paid $60.00?")).toBeInTheDocument();
    expect(moveIt()).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Acme New paid" }));
    fireEvent.click(moveIt());
    expect(mutate.mock.calls[0][0]).toMatchObject({
      paidBy: "NEW_CUSTOMER",
      siblings: [
        { invoiceId: "inv-2", expectedUpdatedAt: "2026-12-07T12:00:00.000Z" },
        { invoiceId: "inv-3", expectedUpdatedAt: "2026-12-07T13:00:00.000Z" },
      ],
    });
    mutate.mock.calls[0][1].onSuccess({ updatedAt: "x", customerMoveId: "m-1" });
    expect(toast.mock.calls[0][0].title).toBe("Moved 3 invoices and the order to Acme New.");
    // Undo meets a payment taken on another invoice after the move: it names that one.
    const otherInvoice = { id: "inv-3", invoiceNumber: "INV-1043" };
    const data = { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "NOT_DRAFT" };
    mutateAsync.mockRejectedValue({
      response: { data: { ...data, otherInvoice, otherStatus: "PAID" } },
    });
    toast.mock.calls[0][0].action.onClick();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({ customerId: "c-old", undoOf: "m-1" });
    expect(toast.mock.calls[1][0].description).toBe(
      "Something was recorded on INV-1043 after the move, so it can't move back on its own. Use Change and say who paid.",
    );
  });

  it("one invoice and its delivered order: no list and no list sent", async () => {
    mockOrder = order({ status: "DELIVERED", invoices: [row(1, "DRAFT", 40), row(4, "VOID", 7)] });
    await show();
    expect(list()).toBeNull();
    fireEvent.click(moveIt());
    expect(mutate.mock.calls[0][0]).not.toHaveProperty("siblings");
  });

  it("Move waits while the order loads, and works without the list when it can't load", async () => {
    mockOrder = { isFetching: true };
    await show();
    expect(screen.getByText("Move to Acme New").closest("button")).toBeDisabled();
    mockOrder = { isFetching: false };
    fireEvent.change(screen.getByPlaceholderText(/^For example/), { target: { value: "x" } });
    expect(list()).toBeNull();
    fireEvent.click(moveIt());
    expect(mutate.mock.calls[0][0]).not.toHaveProperty("siblings");
  });

  it("a void invoice whose order already went to someone else moves alone", async () => {
    mockOrder = order({ customerId: "c-else" });
    await show({ ...sale, id: "inv-4", status: "VOID" });
    expect(list()).toBeNull();
    expect(screen.queryByText(/^Who paid/)).toBeNull();
    fireEvent.click(moveIt());
    expect(mutate.mock.calls[0][0].siblings).toHaveLength(3);
  });

  it("another invoice refuses: its number, its own sentence, and the way to it", async () => {
    mockOrder = order({ invoices: [row(1, "DRAFT", 40), row(2, "DRAFT", 60)] });
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({
        response: {
          data: {
            code: "INVOICE_CUSTOMER_MOVE_REFUSED",
            reason: "FILED_PERIOD",
            otherInvoice: { id: "inv-2", invoiceNumber: "INV-1042" },
            otherStatus: "DRAFT",
          },
        },
      }),
    );
    await show();
    fireEvent.click(moveIt());
    const own = invoiceCustomerMoveCopy({ reason: "FILED_PERIOD", status: "DRAFT" })!.message;
    expect(screen.getByRole("alert")).toHaveTextContent(
      `INV-1042 can't move yet, so nothing moved. ${own}`,
    );
    expect(screen.getByRole("link", { name: "Open INV-1042" })).toHaveAttribute(
      "href",
      "/invoices/inv-2",
    );
    expect(screen.queryByRole("button", { name: "Void this invoice" })).toBeNull();
  });

  const changed = { code: "INVOICE_CHANGED_CONCURRENTLY" };
  const restBilled = {
    code: "INVOICE_CUSTOMER_MOVE_REFUSED",
    reason: "ORDER_LINKED",
    detail: "OTHER_INVOICE",
  };
  const refuse = (data?: object) =>
    mutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError(data ? { response: { status: 409, data } } : new Error("offline")),
    );

  it.each([
    ["changed", changed, "Check who it's billed to"],
    ["was billed further", restBilled, "They move together"],
  ])("the sale %s meanwhile: who paid is asked again", async (_how, data, sentence) => {
    mockOrder = order();
    refuse(data);
    await show();
    fireEvent.click(screen.getByRole("radio", { name: "Acme New paid" }));
    fireEvent.click(moveIt());
    expect(screen.getByRole("alert")).toHaveTextContent(sentence);
    expect(moveIt()).toBeDisabled();
  });

  it.each([
    ["moved in another window", changed],
    ["moved, and the answer was lost", undefined],
  ])("%s to the picked customer: says so and clears the pick", async (_how, data) => {
    mockOrder = order({ invoices: [row(1, "DRAFT", 40)] });
    refuse(data);
    const readAgain = await show();
    fireEvent.click(moveIt());
    readAgain({ ...sale, customer: { id: "c-new", businessName: "Acme New" } });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /^This sale is already billed to Acme New\.$/,
    );
    expect(screen.getByRole("button", { name: "Move" })).toBeDisabled();
    expect(screen.getByLabelText("Search customers")).toBeInTheDocument();
  });

  it("moved in another window to a third customer: the pick stays, for the next press", async () => {
    mockOrder = order({ invoices: [row(1, "DRAFT", 40)] });
    refuse(changed);
    const readAgain = await show();
    fireEvent.click(moveIt());
    readAgain({ ...sale, customer: { id: "c-3", businessName: "Acme Third" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Check who it's billed to");
    expect(moveIt()).toBeEnabled();
  });

  /** Moves `before`, then presses Undo while the order reads `now` (null: that read fails). */
  const undoOf = async (before: object[], now: object[] | null, inv: object = sale) => {
    mockOrder = order({ id: "o-1", status: "DELIVERED", invoices: before });
    if (now) mockFetchOrder.mockResolvedValue({ id: "o-1", invoices: now });
    else mockFetchOrder.mockRejectedValue(new Error("offline"));
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "x", customerMoveId: "m-1" }),
    );
    mutateAsync.mockResolvedValue({});
    await show(inv);
    fireEvent.click(moveIt());
    const back = screen.queryByRole("button", { name: "Move back to Acme Old" });
    if (back) fireEvent.click(back);
    else toast.mock.calls[0][0].action.onClick();
    const isBack = (t: { title: string }) => t.title.startsWith("Back to Acme Old");
    await waitFor(() => expect(toast.mock.calls.some(([t]) => isBack(t))).toBe(true));
    return toast.mock.calls.map(([t]) => t).find(isBack).description;
  };
  const again = "INV-1043 is a draft again. Send it if Acme Old should have it.";

  it.each([
    [
      "issued before the move",
      [row(1, "DRAFT", 40), row(3, "SENT", 10.5)],
      [row(3, "DRAFT", 10.5)],
    ],
    ["issued to the new customer after it", [row(1, "DRAFT", 40)], [row(3, "SENT", 10.5)]],
    ["issued before, and the order can't be read", [row(3, "SENT", 10.5)], null],
  ])("Undo names the invoice it returned to draft: %s", async (_when, before, now) => {
    expect(await undoOf(before, now)).toBe(again);
  });

  it("Undo goes on after 3 seconds when the order read hangs, with what the window knew", async () => {
    mockOrder = order({ id: "o-1", invoices: [row(1, "DRAFT", 40), row(3, "SENT", 10.5)] });
    mockFetchOrder.mockReturnValue(new Promise(() => {}));
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "x", customerMoveId: "m-1" }),
    );
    mutateAsync.mockResolvedValue({});
    await show();
    fireEvent.click(moveIt());
    jest.useFakeTimers();
    try {
      toast.mock.calls[0][0].action.onClick();
      await jest.advanceTimersByTimeAsync(2900);
      expect(mutateAsync).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(100);
      expect(mutateAsync).toHaveBeenCalledTimes(1);
      expect(toast.mock.calls[1][0]).toMatchObject({
        title: "Back to Acme Old.",
        description: again,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it("Undo of a sent invoice, two others issued: both are named", async () => {
    const two = [row(2, "OVERDUE", 60), row(3, "SENT", 10.5)];
    expect(await undoOf(two, two, { ...sale, status: "SENT" })).toBe(
      "INV-1042 and INV-1043 are drafts again. Send them if Acme Old should have them.",
    );
  });

  it("Undo with no other invoice issued adds nothing: a draft, a paid and a void one", async () => {
    const none = [
      row(1, "DRAFT", 40),
      row(2, "DRAFT", 60),
      row(3, "PAID", 10.5),
      row(4, "VOID", 7),
    ];
    expect(await undoOf([row(1, "DRAFT", 40), row(2, "DRAFT", 60)], none)).toBeUndefined();
  });

  const PORTAL = "This was ordered online. After the move, only Acme New sees it there.";
  const STANDING =
    "The standing order doesn't move. Its next order is still for the customer it was set up for.";
  const RECURRING =
    "The recurring invoice doesn't move. Its next invoice is still for the customer it was set up for.";
  const one = { status: "DELIVERED", invoices: [row(1, "DRAFT", 40)] };
  const notes = () => screen.getAllByRole("note").map((n) => n.textContent);
  const TERMS = "Prices, terms and notes were set for Acme Old. Check them before you send.";

  it.each([
    ["an online order", { source: "APP", sourceRecorded: true }, {}, [PORTAL]],
    ["an older order nobody knows the source of", { source: "APP", sourceRecorded: false }, {}, []],
    ["an office sale", { source: "PHONE", sourceRecorded: true }, {}, []],
    ["a standing order's order", { templateId: "t-1" }, {}, [STANDING]],
    [
      "a standing order's daily order, stored as the customer's own channel",
      { source: "APP", sourceRecorded: true, templateId: "t-1" },
      {},
      [STANDING],
    ],
    ["a recurring invoice", {}, { recurringInvoiceId: "r-1" }, [RECURRING]],
  ])("says before the press what stays: %s", async (_what, ofOrder, ofInvoice, said) => {
    mockOrder = order({ ...one, ...ofOrder });
    await show({ ...sale, ...ofInvoice }, false);
    expect(notes()).toEqual([TERMS, ...said]);
  });

  it("a recurring invoice with no order says so too", async () => {
    await show({ ...(invoice as object), recurringInvoiceId: "r-1" }, false);
    expect(notes()).toEqual([TERMS, RECURRING]);
  });

  it("moved once before: no note names the customer it leaves as the one it was set up for", async () => {
    // The standing order and the recurring invoice are a third customer's; the sale is now Acme Old's.
    mockOrder = order({ ...one, source: "APP", sourceRecorded: true, templateId: "t-1" });
    await show({ ...sale, recurringInvoiceId: "r-1" }, false);
    const [terms, ...said] = notes();
    expect(terms).toBe(TERMS);
    expect(said).toEqual([STANDING, RECURRING]);
    expect(said.join(" ")).not.toContain("Acme Old");
  });

  it.each([
    ["the sale is back: the answer got lost", "c-old", "Back to Acme Old."],
    ["the sale is still with the new customer", "c-new", "Could not undo"],
  ])("an Undo that fails reads the invoice again: %s", async (_what, customer, title) => {
    mutate.mockImplementation((_dto: unknown, h: { onSuccess: (r: unknown) => void }) =>
      h.onSuccess({ updatedAt: "x", customerMoveId: "m-1" }),
    );
    mutateAsync.mockRejectedValue(new Error("Network Error"));
    mockFetchInvoice.mockResolvedValue({ id: "inv-1", customer: { id: customer } });
    open();
    await pickNew();
    fireEvent.click(moveIt());
    toast.mock.calls[0][0].action.onClick();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(toast.mock.calls[1][0].title).toBe(title);
  });

  it("a sale someone else changed (STALE) asks who paid again", async () => {
    mockOrder = order();
    refuse({ code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "STALE" });
    await show();
    fireEvent.click(screen.getByRole("radio", { name: "Acme New paid" }));
    fireEvent.click(moveIt());
    expect(screen.getByRole("radio", { name: "Acme New paid" })).not.toBeChecked();
  });
});
