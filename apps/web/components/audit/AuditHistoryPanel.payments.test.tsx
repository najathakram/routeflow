import * as React from "react";
import { render, screen } from "@testing-library/react";
import type { AuditHistoryEntry } from "@routeflow/types";
import { HistoryRow } from "./AuditHistoryPanel";

/** W-2963: a recorded payment and an emailed invoice read as facts, in words. */
const entry = (over: Partial<AuditHistoryEntry>): AuditHistoryEntry => ({
  id: "e1",
  at: "2026-12-20T15:04:00.000Z",
  action: "payment.recorded",
  label: "Payment recorded",
  area: "PAYMENTS",
  actor: { id: null, name: "Customer" },
  bySupport: false,
  via: "BUYER_ONLINE",
  before: null,
  after: null,
  reason: null,
  refs: [],
  source: "AUDIT",
  legacy: false,
  ...over,
});
const show = (over: Partial<AuditHistoryEntry>) =>
  render(
    <ul>
      <HistoryRow entry={entry(over)} />
    </ul>,
  );

describe("History lines (W-2963)", () => {
  it("a check payment shows amount, method and check number", () => {
    show({ after: { amount: 40, method: "CHECK", checkNumber: "1042", status: "PAID" } });
    expect(screen.getByText("Amount: $40.00")).toBeInTheDocument();
    expect(screen.getByText("Method: Check")).toBeInTheDocument();
    expect(screen.getByText("Check number: 1042")).toBeInTheDocument();
    expect(screen.queryByText(/Status/)).toBeNull();
  });

  it("another method shows its reference, and an unconfirmed payment says so", () => {
    show({ after: { amount: 5, method: "CASH", reference: "till 2", status: "DRAFT" } });
    expect(screen.getByText("Reference: till 2")).toBeInTheDocument();
    expect(screen.getByText("Status: Draft")).toBeInTheDocument();
  });

  it("an emailed invoice shows who it was sent to, on a row from before the history format", () => {
    show({
      action: "invoice.emailed",
      label: "Invoice emailed",
      legacy: true,
      after: { sentTo: "buyer@acme.invalid" },
    });
    expect(screen.getByText("Sent to buyer@acme.invalid")).toBeInTheDocument();
  });

  it("W-3600: an invoice issued without an email reads Issued, never Sent", () => {
    const change = { before: { status: "DRAFT" }, after: { status: "SENT" } };
    show({ action: "invoice.marked-sent", ...change });
    expect(screen.getByText("Status: Draft → Issued")).toBeInTheDocument();
    show({ action: "invoice.reopened", ...change }); // every status line; only the email's own line says Sent
    expect(screen.getAllByText("Status: Draft → Issued")).toHaveLength(2);
  });

  it("W-3148: a moved invoice date and its due date read old to new", () => {
    show({
      action: "invoice.revised",
      label: "Invoice changed",
      legacy: true,
      before: { issueDate: "2026-12-10T00:00:00.000Z", dueDate: "2026-12-25T00:00:00.000Z" },
      after: { issueDate: "2026-12-05T00:00:00.000Z", dueDate: "2026-12-20T00:00:00.000Z" },
    });
    expect(screen.getByText("Invoice date: Dec 10, 2026 → Dec 5, 2026")).toBeInTheDocument();
    expect(screen.getByText("Due date: Dec 25, 2026 → Dec 20, 2026")).toBeInTheDocument();
  });
});
