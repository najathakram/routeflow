import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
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
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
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
  fireEvent.click(await screen.findByRole("button", { name: "Acme New" }, { timeout: 2000 }));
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
  const voided = { ...(invoice as object), status: "VOID" } as never;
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

  it("T13: Change is shown on a VOID invoice, with the stays-void notice once a customer is picked; PAID still has none", async () => {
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
        invoice={{ ...(invoice as object), status: "PAID" } as never}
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
      "This invoice's order now belongs to another customer. Change this invoice's customer to match, then unvoid.",
    );
    expect(alert).not.toHaveTextContent("RAW SERVER TEXT");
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
      "This invoice's order was cancelled, so the invoice can't be restored. Create a new invoice instead.",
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
    expect(screen.getByRole("alert")).toBeInTheDocument();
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
    for (const call of mockUseCustomers.mock.calls)
      expect(call[0]).toMatchObject({ status: "ACTIVE", limit: 50 });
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
