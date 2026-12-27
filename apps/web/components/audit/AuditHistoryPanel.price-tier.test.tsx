import { render, screen } from "@testing-library/react";
import type { AuditHistoryEntry } from "@routeflow/types";
import { HistoryRow } from "./AuditHistoryPanel";

/** W-3030: a customer's general price tier line, in the business's own tier names. */
jest.mock("@/lib/api/tier-labels", () => ({
  useTierLabels: () => ({ data: { "3": "Wholesale" } }),
}));

const entry: AuditHistoryEntry = {
  id: "a1",
  at: "2026-12-24T10:00:00.000Z",
  actor: { id: "u1", name: "Pat" },
  action: "customer.price-tier-changed",
  label: "Price tier changed",
  area: "PRICES",
  bySupport: false,
  via: "STAFF",
  before: { pricingTier: 1 },
  after: { pricingTier: 3 },
  reason: null,
  refs: [{ type: "Customer", id: "c1", label: "Acme Deli" }],
  source: "AUDIT",
  legacy: false,
};

describe("HistoryRow: price tier line", () => {
  it('names the customer and shows the tier\'s own name, else "Tier N"', () => {
    render(<HistoryRow entry={entry} />);
    expect(screen.getByText("Customer: Acme Deli")).toBeInTheDocument();
    expect(screen.getByText("Price tier: Tier 1 → Wholesale")).toBeInTheDocument();
    expect(screen.getByText(/Pat ·/)).toBeInTheDocument();
  });

  it("on the customer's own page, leaves the customer's name out", () => {
    render(<HistoryRow entry={entry} own />);
    expect(screen.queryByText(/^Customer:/)).toBeNull();
    expect(screen.getByText("Price tier: Tier 1 → Wholesale")).toBeInTheDocument();
  });

  it("lets a long name with no spaces wrap inside the row (W-3152)", () => {
    render(<HistoryRow entry={entry} />);
    expect(screen.getByRole("listitem")).toHaveClass("[overflow-wrap:anywhere]");
  });
});
