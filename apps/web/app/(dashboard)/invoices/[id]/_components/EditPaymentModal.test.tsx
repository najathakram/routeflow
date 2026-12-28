import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import type { InvoicePayment } from "@/lib/api/invoices";
import { EditPaymentModal } from "./EditPaymentModal";

/**
 * W-1899 PR-3a: the Edit payment dialog, moved verbatim out of the invoice page. It shows the stored
 * values, validates the amount against the cap, and hands the edited form to `onSave` once.
 */
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: {} })),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const payment = {
  id: "pay-1",
  method: "CHECK",
  amount: "40.00",
  status: "CONFIRMED",
  reference: "CK-1042",
  notes: "Dropped at the counter",
  paidAt: "2026-11-03T15:00:00.000Z",
  settledAt: "2026-11-10T15:00:00.000Z",
  createdAt: "2026-11-03T15:00:00.000Z",
  imageKey: null,
} as unknown as InvoicePayment;

function renderModal(over: Partial<React.ComponentProps<typeof EditPaymentModal>> = {}) {
  const onSave = jest.fn();
  const onClose = jest.fn();
  renderWithProviders(
    <EditPaymentModal
      isOpen
      onClose={onClose}
      onSave={onSave}
      payment={payment}
      maxAmount={100}
      isPending={false}
      {...over}
    />,
  );
  return { onSave, onClose };
}

describe("EditPaymentModal", () => {
  it("a new image on the payment keeps what was typed (W-3140)", () => {
    const props = { isOpen: true, onClose: jest.fn(), onSave: jest.fn(), maxAmount: 100 };
    const { rerender } = renderWithProviders(
      <EditPaymentModal {...props} payment={payment} isPending={false} />,
    );
    fireEvent.change(screen.getByDisplayValue("40.00"), { target: { value: "55.50" } });
    rerender(
      <EditPaymentModal {...props} payment={{ ...payment, imageKey: "k" }} isPending={false} />,
    );
    expect(screen.getByDisplayValue("55.50")).toBeInTheDocument();
  });

  it("shows the stored amount, method and check details and saves an edit", () => {
    const { onSave } = renderModal();
    expect(screen.getByText("Edit payment")).toBeInTheDocument();
    expect(screen.getByLabelText("Payment method *")).toHaveValue("CHECK");
    expect(screen.getByDisplayValue("40.00")).toBeInTheDocument();
    expect(screen.getByDisplayValue("2026-11-10")).toBeInTheDocument();
    expect(screen.getByDisplayValue("CK-1042")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Dropped at the counter")).toBeInTheDocument();
    expect(screen.getByText("Money received in bank (optional)")).toBeInTheDocument();

    fireEvent.change(screen.getByDisplayValue("40.00"), { target: { value: "55.50" } });
    fireEvent.change(screen.getByDisplayValue("CK-1042"), { target: { value: "CK-2000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "CHECK",
        amount: "55.50",
        reference: "CK-2000",
        notes: "Dropped at the counter",
        settledAt: "2026-11-10",
      }),
    );
  });

  it("refuses a zero or over-cap amount with its message and does not save", () => {
    const { onSave } = renderModal();
    fireEvent.change(screen.getByDisplayValue("40.00"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(screen.getByText("Enter an amount greater than 0.")).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue("0"), { target: { value: "150" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(
      screen.getByText(/Amount cannot exceed remaining balance of \$100\.00/),
    ).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("offers Attach image when there is no receipt image", () => {
    renderModal();
    expect(screen.getByRole("button", { name: "Attach image" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
  });

  it("offers View, Replace and Remove when the payment has a receipt image", () => {
    renderModal({ payment: { ...payment, imageKey: "receipts/acme-1.png" } as InvoicePayment });
    for (const name of ["View", "Replace", "Remove"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: "Attach image" })).toBeNull();
  });

  it("Cancel calls onClose", () => {
    const { onClose } = renderModal();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
