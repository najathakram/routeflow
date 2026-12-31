import * as React from "react";
import { render, screen } from "@testing-library/react";
import { OrderInvoiceStatusLine } from "./OrderInvoiceStatusLine";

jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-12-18",
  useTenantTimeZone: () => "America/Los_Angeles",
}));
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => mockDenied }));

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

  describe("W-3704: changed after it was emailed", () => {
    // 03:00Z on Dec 29 is still Dec 28 for this business.
    const facts = { id: "i1", changedSinceEmailedAt: "2026-12-29T03:00:00.000Z" };
    const show = (status = "SENT", staff = true, over = {}) =>
      render(
        <OrderInvoiceStatusLine status={status} staff={staff} facts={{ ...facts, ...over }} />,
      );
    const SENTENCE = "Changed since you emailed it on Dec 28, 2026.";
    const link = () => screen.queryByRole("link", { name: "Email it again" });
    beforeEach(() => {
      mockDenied = [];
    });

    it("says so on the business's day, with the way to email it again", () => {
      show();
      expect(screen.getByText(SENTENCE)).toBeInTheDocument();
      expect(link()).toHaveAttribute("href", "/invoices/i1");
    });

    it("a person who may not open invoices reads the sentence without the link", () => {
      mockDenied = ["FINANCE"];
      show();
      expect(screen.getByText(SENTENCE)).toBeInTheDocument();
      expect(link()).toBeNull();
    });

    it("a written-off invoice has no Email button, so no link", () => {
      show("WRITTEN_OFF");
      expect(screen.getByText(SENTENCE)).toBeInTheDocument();
      expect(link()).toBeNull();
    });

    it("nothing without the field, and nothing for a customer", () => {
      show("SENT", true, { changedSinceEmailedAt: undefined });
      show("SENT", false);
      expect(screen.queryByText(/Changed since/)).toBeNull();
      expect(link()).toBeNull();
    });
  });
});
