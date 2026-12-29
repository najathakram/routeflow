import * as React from "react";
import { render, screen } from "@testing-library/react";
import { OrderInvoiceStatusLine } from "./OrderInvoiceStatusLine";

jest.mock("@/lib/tenant-timezone", () => ({ useTenantToday: () => "2026-12-18" }));

/**
 * W-1470 PR-2, R-356 F4: the order page's invoice card says the invoice status in the shared staff tone for staff (Sent is
 * blue), and a CUSTOMER keeps master's Badge (Sent amber) per ruling 7210882888. The due line is unchanged.
 */
describe("OrderInvoiceStatusLine", () => {
  it("staff: a SENT invoice reads the info tone", () => {
    render(<OrderInvoiceStatusLine status="SENT" dueDate="2026-12-01" staff />);
    const badge = screen.getByTestId("invoice-status-badge");
    expect(badge.className).toMatch(/bg-info-bg/);
    expect(badge).toHaveTextContent("Issued");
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

  // W-1995: staff read "Overdue" from the server's two facts (isOverdue, balanceDue), never from the stored word.
  it("staff: a SENT invoice the server calls overdue reads Overdue, with its due date", () => {
    render(
      <OrderInvoiceStatusLine
        status="SENT"
        dueDate="2026-12-10"
        staff
        facts={{ total: 100, balanceDue: 100, isOverdue: true }}
      />,
    );
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent(/Overdue/);
    expect(screen.getByText(/^Due /)).toBeInTheDocument();
  });

  it("staff: due today (isOverdue false) stays Sent", () => {
    render(
      <OrderInvoiceStatusLine
        status="SENT"
        dueDate="2026-12-18"
        staff
        facts={{ total: 100, balanceDue: 100, isOverdue: false }}
      />,
    );
    expect(screen.getByTestId("invoice-status-badge")).not.toHaveTextContent(/Overdue/);
  });

  it("staff: a stored OVERDUE the server no longer calls overdue does not read Overdue", () => {
    render(
      <OrderInvoiceStatusLine
        status="OVERDUE"
        dueDate="2026-12-10"
        staff
        facts={{ total: 100, balanceDue: 0, isOverdue: false }}
      />,
    );
    expect(screen.getByTestId("invoice-status-badge")).not.toHaveTextContent(/Overdue/);
  });

  it("an old payload without the facts keeps the stored word", () => {
    render(<OrderInvoiceStatusLine status="SENT" dueDate="2026-12-10" staff />);
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent("Issued");
  });

  it("a customer keeps master's Badge even when facts are present", () => {
    render(
      <OrderInvoiceStatusLine
        status="SENT"
        dueDate="2026-12-10"
        staff={false}
        facts={{ total: 100, balanceDue: 100, isOverdue: true }}
      />,
    );
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent("Sent");
  });
});
