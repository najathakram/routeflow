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
  describe("the payment changes under the open form (W-3140)", () => {
    const props = { isOpen: true, onClose: jest.fn(), maxAmount: 100, isPending: false };
    const type = (from: string, to: string) =>
      fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });
    const open = () => {
      const onSave = jest.fn();
      const form = (over = {}) => (
        <EditPaymentModal {...props} onSave={onSave} payment={{ ...payment, ...over }} />
      );
      const { rerender } = renderWithProviders(form());
      const save = () => {
        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
        return onSave.mock.calls[0][0];
      };
      return { changes: (over: object) => rerender(form(over)), save };
    };

    it("a typed amount stays, whatever the reload brings", () => {
      const { changes, save } = open();
      type("40.00", "45.00");
      changes({ amount: "30.00", notes: "From the office" });
      expect(screen.getByDisplayValue("45.00")).toBeInTheDocument();
      expect(save()).toMatchObject({ amount: "45.00", notes: "From the office" });
    });

    it("a colleague saves only a note: the typed $55.50 stays and the note is the new one", () => {
      const { changes } = open();
      type("40.00", "55.50");
      changes({ notes: "From the office" });
      expect(screen.getByDisplayValue("55.50")).toBeInTheDocument();
      expect(screen.getByDisplayValue("From the office")).toBeInTheDocument();
    });

    it("only a note was typed: the amount follows and is what gets saved", () => {
      const { changes, save } = open();
      type("Dropped at the counter", "Paid at the door");
      changes({ amount: "30.00" });
      changes({ amount: "30.00", imageKey: "k" }); // and once more for a new image
      expect(screen.getByDisplayValue("30.00")).toBeInTheDocument();
      expect(save()).toMatchObject({ amount: "30.00", notes: "Paid at the door" });
    });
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

  it("lets the amount it has through above the cap, but not another one (W-3647)", () => {
    const save = () => fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    const { onSave } = renderModal({ maxAmount: 35 });
    fireEvent.change(screen.getByDisplayValue("40.00"), { target: { value: "41" } });
    save();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(screen.getByDisplayValue("41"), { target: { value: "40.00" } });
    save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ amount: "40.00" }));
  });

  it("holds a voided payment to the cap", () => {
    const voided = { ...payment, status: "VOID" } as InvoicePayment;
    const { onSave } = renderModal({ maxAmount: 35, payment: voided });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(onSave).not.toHaveBeenCalled();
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
