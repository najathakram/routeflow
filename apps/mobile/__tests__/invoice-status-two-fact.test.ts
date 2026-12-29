import { invoiceTwoFactView } from "@routeflow/types/invoice-status-two-fact";

/**
 * W-1470 PR-3 (SA-1554 red 8): mobile reads the SAME two-fact helper as web, through the
 * `@routeflow/types/invoice-status-two-fact` subpath (jest maps it to the real source, never the hand stub), so web and
 * mobile cannot disagree. This pins that wiring and a slice of the table; the full table is pinned on web
 * (`apps/web/lib/invoice-status-two-fact.test.ts`).
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const real = require("../../../packages/types/invoice-status-two-fact");

const base = {
  emailed: true,
  status: "SENT",
  total: 100,
  balanceDue: 100,
  isOverdue: false,
  dueDate: "2026-12-03T00:00:00.000Z",
  tenantDay: "2026-11-30",
};

describe("mobile two-fact status = the shared helper (SA-1554 red 8)", () => {
  it("the subpath gives the real file's function, not a copy", () => {
    expect(invoiceTwoFactView).toBe(real.invoiceTwoFactView);
  });

  it.each([
    [
      { status: "OVERDUE", balanceDue: 40, isOverdue: true, dueDate: "2026-11-25" },
      "Partial · Overdue by 5 days",
      "danger",
    ],
    [
      { status: "OVERDUE", isOverdue: true, dueDate: "2026-11-28" },
      "Sent · Overdue by 2 days",
      "danger",
    ],
    [{ status: "OVERDUE", isOverdue: false }, "Sent · Due in 3 days", "info"],
    [{ isOverdue: false, dueDate: "2026-11-29" }, "Sent", "info"],
    [{ status: "VOID", isOverdue: true }, "Void", "muted"],
    // SA-1554 c1 (7290158049): a stored PARTIAL owing the full total reads Sent, as on web.
    [
      { status: "PARTIAL", isOverdue: true, dueDate: "2026-11-28" },
      "Sent · Overdue by 2 days",
      "danger",
    ],
    [{ status: "PARTIAL", isOverdue: false }, "Sent · Due in 3 days", "info"],
  ])("%j → %s (%s)", (over, label, tone) => {
    const v = invoiceTwoFactView({ ...base, ...over });
    expect({ label: v.label, tone: v.tone }).toEqual({ label, tone });
  });
});
