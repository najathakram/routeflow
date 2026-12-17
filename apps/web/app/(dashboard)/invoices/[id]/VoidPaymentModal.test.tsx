import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import type { PaymentVoidImpact } from "@routeflow/types";
import { VoidPaymentModal } from "./VoidPaymentModal";

/**
 * W-1503 K2w: a payment whose receipt kept credit (`impact.reasonRequired`) asks why it is voided: two choices, the plain
 * one pre-selected, and the confirm hands the choice up. Any other payment is unchanged: no choice, no reason sent.
 */
const impact = (over: Partial<PaymentVoidImpact> = {}): PaymentVoidImpact => ({
  reasonRequired: true,
  useCount: 1,
  invoiceCount: 1,
  uses: [],
  credit: 30,
  unspent: 30,
  receiptLegs: [],
  tooWide: false,
  reconciled: true,
  maxUses: 10,
  ...over,
});

function open(over: Partial<React.ComponentProps<typeof VoidPaymentModal>> = {}) {
  const onConfirm = jest.fn();
  renderWithProviders(
    <VoidPaymentModal
      isOpen
      onClose={jest.fn()}
      onConfirm={onConfirm}
      amount={50}
      isPending={false}
      impact={undefined}
      impactLoading={false}
      {...over}
    />,
  );
  return onConfirm;
}

describe("VoidPaymentModal (W-1503 K2w)", () => {
  it("a payment with no kept credit shows no choice and confirms with no reason", () => {
    const onConfirm = open({ impact: impact({ reasonRequired: false }) });
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Void payment" }));
    expect(onConfirm).toHaveBeenCalledWith(undefined);
  });

  it("a payment that kept credit asks why, with the plain void pre-selected", () => {
    const onConfirm = open({ impact: impact() });
    const staff = screen.getByRole("radio", { name: /never arrived/i }) as HTMLInputElement;
    const wrong = screen.getByRole("radio", { name: /wrong invoice/i }) as HTMLInputElement;
    expect(staff.checked).toBe(true);
    expect(wrong.checked).toBe(false);
    expect(screen.getByText(/left \$30\.00 of credit/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Void payment" }));
    expect(onConfirm).toHaveBeenCalledWith("STAFF_VOID");
  });

  it("sends MISAPPLIED when staff pick the wrong-invoice choice", () => {
    const onConfirm = open({ impact: impact() });
    fireEvent.click(screen.getByRole("radio", { name: /wrong invoice/i }));
    fireEvent.click(screen.getByRole("button", { name: "Void payment" }));
    expect(onConfirm).toHaveBeenCalledWith("MISAPPLIED");
  });

  it("waits for the read: no confirm while the impact is loading", () => {
    open({ impactLoading: true });
    expect(screen.getByRole("button", { name: "Void payment" })).toBeDisabled();
  });
});
