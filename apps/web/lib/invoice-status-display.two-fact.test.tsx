import * as React from "react";
import { render, screen } from "@testing-library/react";
import { InvoiceStatusBadge, InvoiceStatusText } from "./invoice-status-display";

/**
 * W-1470 PR-3 slice 2: the staff list cell and the staff detail badge read `invoiceTwoFactView` (SA-1554) when the
 * server sent its two figures (`balanceDue`, `isOverdue`). Brackets: what the stored-status view showed before.
 */
const fact = {
  total: 100,
  balanceDue: 100,
  isOverdue: true,
  dueDate: "2026-11-16T00:00:00.000Z",
  tenantDay: "2026-11-26",
};

describe("InvoiceStatusText (staff list) reads the two-fact view", () => {
  it.each([
    // [Overdue by 10 days]: the payment state was dropped
    ["SENT", { isOverdue: true }, "Sent · Overdue by 10 days", "danger"],
    // [Overdue by 10 days]: a stored OVERDUE hid the part payment
    ["OVERDUE", { balanceDue: 40 }, "Partial · Overdue by 10 days", "danger"],
    // [Sent]: a stored SENT with money confirmed against it is Partial
    [
      "SENT",
      { balanceDue: 40, isOverdue: false, dueDate: "2026-12-01" },
      "Partial · Due in 5 days",
      "warning",
    ],
    // [Partial · Due today]: a stored PARTIAL owing the whole total reads Sent (SA-1554 c1)
    ["PARTIAL", { isOverdue: false, dueDate: "2026-11-26" }, "Sent · Due today", "warning"],
    // [Overdue]: no day count while the tenant day is unknown, but the state stays
    ["SENT", { tenantDay: undefined }, "Sent · Overdue", "danger"],
  ])("%s %j reads %s", (status, over, label, tone) => {
    render(<InvoiceStatusText status={status} {...fact} {...over} />);
    const cell = screen.getByText(label);
    expect(cell).toHaveAttribute("data-tone", tone);
    expect(cell).toHaveAttribute("data-invoice-status", status);
    const aria = label.replace(/ · (.)/, (_m, c: string) => `, ${c.toLowerCase()}`);
    expect(cell).toHaveAttribute("aria-label", aria); // "Sent, overdue by 10 days"
  });

  it("a read without balanceDue keeps the stored-status view (customer page, older reads)", () => {
    render(
      <InvoiceStatusText
        status="SENT"
        dueDate={fact.dueDate}
        isOverdue
        tenantDay={fact.tenantDay}
      />,
    );
    expect(screen.getByText("Overdue by 10 days")).toHaveAttribute("data-tone", "danger");
  });
});

describe("InvoiceStatusBadge (staff detail header) reads the two-fact view", () => {
  it("a stored OVERDUE with a part payment reads 'Partial · Overdue by 10 days' in danger", () => {
    render(<InvoiceStatusBadge status="OVERDUE" staff twoFact={{ ...fact, balanceDue: 40 }} />);
    const badge = screen.getByTestId("invoice-status-badge");
    expect(badge).toHaveTextContent("Partial · Overdue by 10 days"); // [Overdue]
    expect(badge).toHaveAttribute("data-tone", "danger");
    expect(badge).toHaveAttribute("data-invoice-status", "OVERDUE");
  });

  it("a stored SENT the server calls overdue says both facts", () => {
    render(<InvoiceStatusBadge status="SENT" staff twoFact={fact} />);
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent(
      "Sent · Overdue by 10 days",
    ); // [Sent]
  });

  it("a CUSTOMER keeps master's badge even when the facts are passed (ruling 7210882888)", () => {
    render(<InvoiceStatusBadge status="SENT" staff={false} twoFact={fact} />);
    const badge = screen.getByTestId("invoice-status-badge");
    expect(badge.textContent).not.toContain("Overdue");
    expect(badge).not.toHaveAttribute("data-tone");
  });

  it("without the facts the staff badge keeps the stored word", () => {
    render(<InvoiceStatusBadge status="OVERDUE" staff />);
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent("Overdue");
  });
});
