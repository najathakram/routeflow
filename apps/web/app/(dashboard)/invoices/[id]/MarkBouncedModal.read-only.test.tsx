import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { MarkBouncedModal } from "./MarkBouncedModal";

/** W-1797 (#5391): the bounce dialog's submit is a WriteButton, so a read-only tenant cannot use it. */
const open = (status: string) =>
  renderWithProviders(
    <ReadOnlyGateProvider view={{ status } as never}>
      <MarkBouncedModal
        isOpen
        invoiceId="inv-1"
        onClose={jest.fn()}
        onConfirm={jest.fn()}
        amount={40}
        isPending={false}
      />
    </ReadOnlyGateProvider>,
  );

describe("MarkBouncedModal while the tenant is read-only", () => {
  it("disables Mark Bounced", () => {
    open("READ_ONLY");
    expect(screen.getByRole("button", { name: "Mark Bounced" })).toBeDisabled();
  });
  it("positive control: it is enabled otherwise", () => {
    open("ACTIVE");
    expect(screen.getByRole("button", { name: "Mark Bounced" })).not.toBeDisabled();
  });
});
