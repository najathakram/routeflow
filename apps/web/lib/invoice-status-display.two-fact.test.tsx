import * as React from "react";
import { render, screen } from "@testing-library/react";
import { StatusRibbon } from "@/app/(dashboard)/invoices/[id]/StatusRibbon";
import {
  INVOICE_STATUS_RIBBON_CLASS,
  InvoiceStatusBadge,
  InvoiceStatusText,
} from "./invoice-status-display";

/**
 * W-1470 PR-3 slice 2: the staff list cell, the staff detail badge and ribbon read `invoiceTwoFactView` (SA-1554) when the
 * server sent its two figures (`balanceDue`, `isOverdue`). Brackets: what the stored-status view showed before.
 */
const fact = {
  emailed: null,
  total: 100,
  balanceDue: 100,
  isOverdue: true,
  dueDate: "2026-11-16T00:00:00.000Z",
  tenantDay: "2026-11-26",
};

describe("InvoiceStatusText (staff list) reads the two-fact view", () => {
  it.each([
    // [Overdue by 10 days]: the payment state was dropped
    ["SENT", { isOverdue: true }, "Issued · Overdue by 10 days", "danger"],
    // [Overdue by 10 days]: a stored OVERDUE hid the part payment
    ["OVERDUE", { balanceDue: 40 }, "Partial · Overdue by 10 days", "danger"],
    // [Sent]: a stored SENT with money confirmed against it is Partial
    [
      "SENT",
      { balanceDue: 40, isOverdue: false, dueDate: "2026-12-01" },
      "Partial · Due in 5 days",
      "warning",
    ],
  ])("%s %j reads %s", (status, over, label, tone) => {
    render(<InvoiceStatusText status={status} {...fact} {...over} />);
    const cell = screen.getByText(label);
    expect(cell).toHaveAttribute("data-tone", tone);
    expect(cell).toHaveAttribute("data-invoice-status", status);
    const aria = label.replace(/ · (.)/, (_m, c: string) => `, ${c.toLowerCase()}`);
    expect(cell).toHaveAttribute("aria-label", aria); // "Issued, overdue by 10 days"
  });

  it("a read without balanceDue keeps the stored-status view (customer page, older reads)", () => {
    render(<InvoiceStatusText status="SENT" {...fact} balanceDue={undefined} />);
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

  it("a CUSTOMER keeps master's badge even when the facts are passed (ruling 7210882888)", () => {
    render(<InvoiceStatusBadge status="SENT" staff={false} twoFact={fact} />);
    const badge = screen.getByTestId("invoice-status-badge");
    expect(badge.textContent).not.toContain("Overdue");
    expect(badge).not.toHaveAttribute("data-tone");
  });
});

describe("StatusRibbon (staff detail) reads the two-fact state and tone", () => {
  const ribbon = () => screen.getByTestId("invoice-status-ribbon");
  it("a stored OVERDUE with a part payment reads PARTIAL in the danger ribbon [Overdue]", () => {
    render(<StatusRibbon status="OVERDUE" staff twoFact={{ ...fact, balanceDue: 40 }} />);
    expect(ribbon()).toHaveTextContent("Partial");
    expect(ribbon().className).toContain(INVOICE_STATUS_RIBBON_CLASS.danger);
  });
  it("a stored SENT the server calls overdue keeps the word Sent in the danger ribbon [blue]", () => {
    render(<StatusRibbon status="SENT" staff twoFact={fact} />);
    expect(ribbon()).toHaveTextContent("Issued");
    expect(ribbon().className).toContain(INVOICE_STATUS_RIBBON_CLASS.danger);
  });
  it("a CUSTOMER keeps master's ribbon", () => {
    render(<StatusRibbon status="OVERDUE" staff={false} twoFact={{ ...fact, balanceDue: 40 }} />);
    expect(ribbon()).toHaveTextContent("Overdue");
  });
});
