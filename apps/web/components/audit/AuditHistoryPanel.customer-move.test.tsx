import * as React from "react";
import { screen } from "@testing-library/react";
import type { AuditHistoryEntry } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { AuditHistoryPanel } from "./AuditHistoryPanel";

/**
 * W-1949: an invoice's History shows a customer move as one plain line: both customers by name, who made the change,
 * who paid and the reason. Admins and staff read the same entry (the panel is the same for both).
 */
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a) },
}));

const move = (over: Partial<AuditHistoryEntry> = {}): AuditHistoryEntry => ({
  id: "e1",
  at: "2026-12-05T15:04:00.000Z",
  action: "invoice.customer-changed",
  label: "Invoice moved to another customer",
  area: "INVOICES",
  actor: { id: "u1", name: "Pat Admin" },
  bySupport: false,
  via: null,
  before: { customerId: "a" },
  after: { customerId: "b" },
  reason: "billed to the wrong account",
  refs: [],
  source: "AUDIT",
  legacy: false,
  customerMove: {
    fromName: "Acme Foods",
    toName: "Acme Deli",
    paidByName: "Acme Deli",
    undo: false,
  },
  ...over,
});

const show = async (e: AuditHistoryEntry) => {
  mockGet.mockResolvedValue({ data: { entries: [e], nextCursor: null } });
  renderWithProviders(<AuditHistoryPanel entityType="invoice" entityId="inv-1" />);
  return screen.findByTestId("audit-history-move");
};

beforeEach(() => mockGet.mockReset());

describe("W-1949 History: a customer move", () => {
  it("reads as one plain line with the customers, who made it, who paid and the reason", async () => {
    const line = await show(move());
    expect(line).toHaveTextContent(
      "Moved from Acme Foods to Acme Deli by Pat Admin. Paid by Acme Deli. Reason: billed to the wrong account.",
    );
  });

  it("a draft move has no payer; no reason and no actor leave those parts out", async () => {
    const line = await show(
      move({
        actor: null,
        reason: null,
        customerMove: {
          fromName: "Acme Foods",
          toName: "Acme Deli",
          paidByName: null,
          undo: false,
        },
      }),
    );
    expect(line).toHaveTextContent(/^Moved from Acme Foods to Acme Deli\.$/);
  });

  it("an Undo reads as moved back", async () => {
    const line = await show(
      move({
        customerMove: { fromName: "Acme Deli", toName: "Acme Foods", paidByName: null, undo: true },
      }),
    );
    expect(line).toHaveTextContent(/^Moved back from Acme Deli to Acme Foods by Pat Admin\./);
  });

  it("a customer that cannot be named reads as 'another customer', never an id or a code", async () => {
    const line = await show(
      move({ customerMove: { fromName: null, toName: null, paidByName: null, undo: false } }),
    );
    expect(line).toHaveTextContent("Moved from another customer to another customer");
    expect(document.body.textContent).not.toMatch(/invoice\.customer-changed|NEW_CUSTOMER|"a"/);
  });

  it("the reason is shown once (in the line), not again under it", async () => {
    await show(move());
    expect(screen.getAllByText(/billed to the wrong account/)).toHaveLength(1);
  });

  it("an old-shape move reads exactly 'Moved from A to B by <user>. Reason: <reason>.' with no undefined or null", async () => {
    const line = await show(
      move({
        customerMove: {
          fromName: "Acme Foods",
          toName: "Acme Deli",
          paidByName: null,
          undo: false,
        },
      }),
    );
    expect(line.textContent).toBe(
      "Moved from Acme Foods to Acme Deli by Pat Admin. Reason: billed to the wrong account.",
    );
    expect(line.textContent).not.toMatch(/undefined|null/);
  });

  it("an old-shape move with no reason drops the Reason part", async () => {
    const line = await show(
      move({
        reason: null,
        customerMove: {
          fromName: "Acme Foods",
          toName: "Acme Deli",
          paidByName: null,
          undo: false,
        },
      }),
    );
    expect(line.textContent).toBe("Moved from Acme Foods to Acme Deli by Pat Admin.");
  });

  it("an Undo drops the automatic 'Moved back to {A}' reason but keeps a typed one", async () => {
    const undo = { fromName: "Acme Deli", toName: "Acme Foods", paidByName: null, undo: true };
    const line = await show(move({ reason: "Moved back to Acme Foods", customerMove: undo }));
    expect(line.textContent).toBe("Moved back from Acme Deli to Acme Foods by Pat Admin.");
  });

  it("a deliberate return with a typed reason keeps it", async () => {
    const undo = { fromName: "Acme Deli", toName: "Acme Foods", paidByName: null, undo: true };
    const line = await show(move({ reason: "wrong again", customerMove: undo }));
    expect(line.textContent).toBe(
      "Moved back from Acme Deli to Acme Foods by Pat Admin. Reason: wrong again.",
    );
  });

  it("a typed reason that only starts with 'Moved back to' is kept (only the exact auto-reason is skipped)", async () => {
    const undo = { fromName: "Acme Deli", toName: "Acme Foods", paidByName: null, undo: true };
    const line = await show(
      move({ reason: "Moved back to Acme Foods, the old account was closed", customerMove: undo }),
    );
    expect(line.textContent).toBe(
      "Moved back from Acme Deli to Acme Foods by Pat Admin. Reason: Moved back to Acme Foods, the old account was closed.",
    );
  });

  it("'Moved back to' naming a different customer is a typed reason too", async () => {
    const undo = { fromName: "Acme Deli", toName: "Acme Foods", paidByName: null, undo: true };
    const line = await show(move({ reason: "Moved back to Acme Bakery", customerMove: undo }));
    expect(line.textContent).toContain("Reason: Moved back to Acme Bakery.");
  });
});
