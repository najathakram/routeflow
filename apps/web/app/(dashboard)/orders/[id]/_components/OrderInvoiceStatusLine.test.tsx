import * as React from "react";
import { render, screen } from "@testing-library/react";
import { OrderInvoiceStatusLine } from "./OrderInvoiceStatusLine";

/**
 * W-1470 PR-2, R-356 F4: the order page's invoice card says the invoice status in the shared staff tone for staff (Sent is
 * blue), and a CUSTOMER keeps master's Badge (Sent amber) per ruling 7210882888. The due line is unchanged.
 */
describe("OrderInvoiceStatusLine", () => {
  it("staff: a SENT invoice reads the info tone", () => {
    render(<OrderInvoiceStatusLine status="SENT" dueDate="2026-12-01" staff />);
    const badge = screen.getByTestId("invoice-status-badge");
    expect(badge.className).toMatch(/bg-info-bg/);
    expect(badge).toHaveTextContent("Sent");
  });

  it("a customer keeps master's amber Sent", () => {
    render(<OrderInvoiceStatusLine status="SENT" dueDate="2026-12-01" staff={false} />);
    const badge = screen.getByTestId("invoice-status-badge");
    expect(badge.className).toMatch(/bg-warning-bg/);
    expect(badge).toHaveTextContent("Sent");
  });

  it("staff: VOID is grey and WRITTEN_OFF says Written off", () => {
    const { unmount } = render(<OrderInvoiceStatusLine status="VOID" staff />);
    expect(screen.getByTestId("invoice-status-badge").className).toMatch(/bg-sunken/);
    unmount();
    render(<OrderInvoiceStatusLine status="WRITTEN_OFF" staff />);
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent("Written off");
  });

  it("shows the due date when there is one, and no due line without one", () => {
    const { unmount } = render(<OrderInvoiceStatusLine status="SENT" dueDate="2026-12-01" staff />);
    expect(screen.getByText(/^Due /)).toBeInTheDocument();
    unmount();
    render(<OrderInvoiceStatusLine status="SENT" dueDate={null} staff />);
    expect(screen.queryByText(/^Due /)).toBeNull();
  });
});
