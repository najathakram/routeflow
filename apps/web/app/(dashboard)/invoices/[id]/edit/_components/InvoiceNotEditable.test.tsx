import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { InvoiceNotEditable } from "./InvoiceNotEditable";

/** W-3624: a void invoice names Unvoid only where there is one (W-2857: none once its order is cancelled). */
describe("InvoiceNotEditable: a void invoice", () => {
  it.each([undefined, "CONFIRMED"])("order %s: Unvoid first, no New invoice button", (status) => {
    renderWithProviders(<InvoiceNotEditable invoiceId="i1" reason="VOID" orderStatus={status} />);
    expect(
      screen.getByText("This invoice is void. Restore it first, then edit it."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "New invoice" })).toBeNull();
  });

  it("order cancelled: a new invoice, with the button that opens one", () => {
    renderWithProviders(
      <InvoiceNotEditable invoiceId="i1" reason="VOID" orderStatus="CANCELLED" />,
    );
    expect(
      screen.getByText(
        "This invoice is void and its order is cancelled. Make a new invoice instead.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "New invoice" })).toHaveAttribute(
      "href",
      "/invoices/new",
    );
  });
});
