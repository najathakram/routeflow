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
    ["a VOID invoice", row(), "VOID", true],
    ["a written-off invoice", row(), "WRITTEN_OFF", true],
    ["a non-staff viewer", row(), "PARTIAL", false],
  ])("hides both buttons for %s", (_label, pmt, status, isStaff) => {
    renderActions(pmt, status, isStaff);
    expect(screen.queryByTitle("Edit payment")).toBeNull();
    expect(screen.queryByTitle("Void payment")).toBeNull();
  });

  it("W-3635: a PAID invoice shows Edit and Void; a voided or credit row still shows neither", () => {
    renderActions(row(), "PAID");
    expect(screen.getByTitle("Edit payment")).toBeInTheDocument();
    expect(screen.getByTitle("Void payment")).toBeInTheDocument();
    expect(isPaymentEditable(row({ status: "VOID" }), "PAID")).toBe(false);
    expect(isPaymentEditable(row({ method: "CREDIT_NOTE" }), "PAID")).toBe(false);
    expect(isPaymentEditable(row(), "WRITTEN_OFF")).toBe(false);
  });

  it("isPaymentEditable is true for a live, non-credit row, on an open and on a PAID invoice (W-3635)", () => {
    expect(isPaymentEditable(row(), "SENT")).toBe(true);
    expect(isPaymentEditable(row(), "PAID")).toBe(true);
  });
});

describe("PaymentRowActions without a mouse (W-2862)", () => {
  it("names both buttons and never hides them behind hover", () => {
    renderActions(row());
    for (const name of ["Edit payment", "Void payment"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveAttribute("aria-label", name);
      expect(button.className).not.toMatch(/opacity-0/);
    }
  });
});
