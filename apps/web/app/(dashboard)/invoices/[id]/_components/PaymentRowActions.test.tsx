import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import type { InvoicePayment, InvoiceStatus } from "@/lib/api/invoices";
import { PaymentRowActions, isPaymentEditable } from "./PaymentRowActions";

/** W-1899 PR-3a: the payment row's Edit and Void buttons, moved verbatim out of the invoice page. */
const row = (over: Record<string, unknown> = {}) =>
  ({
    id: "pay-1",
    method: "CASH",
    amount: "40.00",
    status: "CONFIRMED",
    ...over,
  }) as unknown as InvoicePayment;

function renderActions(pmt: InvoicePayment, status: InvoiceStatus = "PARTIAL", isStaff = true) {
  const onEdit = jest.fn();
  const onVoid = jest.fn();
  render(
    <PaymentRowActions
      payment={pmt}
      invoiceStatus={status}
      isStaff={isStaff}
      onEdit={onEdit}
      onVoid={onVoid}
    />,
  );
  return { onEdit, onVoid };
}

describe("PaymentRowActions", () => {
  it("shows Edit and Void for an editable row and fires each callback once with the row", () => {
    const pmt = row();
    const { onEdit, onVoid } = renderActions(pmt);
    fireEvent.click(screen.getByTitle("Edit payment"));
    fireEvent.click(screen.getByTitle("Void payment"));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledWith(pmt);
    expect(onVoid).toHaveBeenCalledTimes(1);
    expect(onVoid).toHaveBeenCalledWith(pmt);
  });

  it.each<[string, InvoicePayment, InvoiceStatus, boolean]>([
    ["a voided row", row({ status: "VOID" }), "PARTIAL", true],
    ["a credit-note row", row({ method: "CREDIT_NOTE" }), "PARTIAL", true],
    ["an advance row", row({ method: "ADVANCE" }), "PARTIAL", true],
    ["a PAID invoice", row(), "PAID", true],
    ["a VOID invoice", row(), "VOID", true],
    ["a written-off invoice", row(), "WRITTEN_OFF", true],
    ["a non-staff viewer", row(), "PARTIAL", false],
  ])("hides both buttons for %s", (_label, pmt, status, isStaff) => {
    renderActions(pmt, status, isStaff);
    expect(screen.queryByTitle("Edit payment")).toBeNull();
    expect(screen.queryByTitle("Void payment")).toBeNull();
  });

  it("isPaymentEditable is true only for an open invoice's live, non-credit row", () => {
    expect(isPaymentEditable(row(), "SENT")).toBe(true);
    expect(isPaymentEditable(row(), "PAID")).toBe(false);
  });
});
