import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { InvoiceNotEditable } from "./InvoiceNotEditable";

/** W-3626: every void invoice has Unvoid on its page, its order cancelled or not. */
it("a void invoice: Unvoid first, no New invoice button", () => {
  renderWithProviders(<InvoiceNotEditable invoiceId="i1" reason="VOID" />);
  expect(
    screen.getByText("This invoice is void. Unvoid it first, then edit it."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "New invoice" })).toBeNull();
});
