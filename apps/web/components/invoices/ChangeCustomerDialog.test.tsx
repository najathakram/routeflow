import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CHANGE_CUSTOMER_SHEET_CLASS, ChangeCustomerDialog } from "./ChangeCustomerDialog";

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
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [
        { id: "c-old", businessName: "Acme Old" },
        { id: "c-new", businessName: "Acme New" },
      ],
    },
  }),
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

beforeEach(() => jest.clearAllMocks());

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
