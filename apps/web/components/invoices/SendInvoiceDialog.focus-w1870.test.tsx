import * as React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { SendInvoiceDialog } from "./SendInvoiceDialog";

/**
 * W-1870 feel: with CC recipients the dialog must not open on the first "Don't copy <addr>" chip (Enter would drop a
 * CC). It opens on Cancel, the first safe control.
 */
describe("SendInvoiceDialog opening focus with recipients", () => {
  it("lands on Cancel, never a chip button", async () => {
    render(
      <SendInvoiceDialog
        open
        onClose={() => {}}
        onSend={() => {}}
        title="Email invoice"
        intro="Email the invoice to a@acme.test."
        confirmLabel="Send"
        recipients={["cc1@acme.test", "cc2@acme.test"]}
      />,
    );
    await screen.findByRole("dialog");
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus());
    expect(screen.getByRole("button", { name: /don't copy cc1@acme.test/i })).not.toHaveFocus();
  });
});
