import { render, screen } from "@testing-library/react";
import type { AuditHistoryEntry } from "@routeflow/types";
import { HistoryRow } from "./AuditHistoryPanel";

/** W-2963: price lines say which price, old and new. */
const entry = (over: Partial<AuditHistoryEntry>): AuditHistoryEntry => ({
  id: "a1",
  at: "2026-12-01T10:00:00.000Z",
  actor: null,
  action: "product.price-changed",
  label: "Price changed",
  area: "PRICES",
  bySupport: false,
  via: null,
  before: null,
  after: null,
  reason: null,
  refs: [],
  source: "AUDIT",
  legacy: false,
  ...over,
});

describe("HistoryRow: price lines", () => {
  it("standard first, then tiers, old and new", () => {
    render(
      <HistoryRow
        entry={entry({
          before: { priceTier2: 3, pricePerUnit: 4 },
          after: { priceTier2: 3.5, pricePerUnit: 5 },
        })}
      />,
    );
    expect(screen.getByText("Standard price: $4.00 → $5.00")).toBeInTheDocument();
    expect(screen.getByText("Tier 2 price: $3.00 → $3.50")).toBeInTheDocument();
  });

  it("shows the price table's older-shaped rows, a customer price, and the many-products count", () => {
    render(
      <>
        <HistoryRow
          entry={entry({
            action: "product.prices-saved",
            legacy: true,
            before: { pricePerUnit: 1 },
            after: { pricePerUnit: 2 },
          })}
        />
        <HistoryRow
          entry={entry({
            action: "product.customer-price-changed",
            before: { price: 9 },
            after: { price: 8 },
            refs: [{ type: "Customer", id: "c1", label: "Acme Deli" }],
          })}
        />
        <HistoryRow entry={entry({ action: "products.prices-changed", after: { products: 3 } })} />
      </>,
    );
    expect(screen.getByText("Standard price: $1.00 → $2.00")).toBeInTheDocument();
    expect(screen.getByText("Customer: Acme Deli")).toBeInTheDocument();
    expect(screen.getByText("Customer price: $9.00 → $8.00")).toBeInTheDocument();
    expect(screen.getByText("3 products")).toBeInTheDocument();
  });

  it("prices kept per piece: the box size is a count, not money and not a field name (W-3898)", () => {
    render(
      <HistoryRow
        entry={entry({
          action: "product.prices-per-piece",
          legacy: true,
          before: { packSize: 1 },
          after: { packSize: 24 },
        })}
      />,
    );
    expect(screen.getByText("Box size: 1 → 24")).toBeInTheDocument();
    expect(screen.queryByText(/packSize|\$/)).not.toBeInTheDocument();
  });

  it("a price table row: one customer by name, or how many customer prices moved", () => {
    render(
      <>
        <HistoryRow
          entry={entry({
            action: "product.prices-saved",
            legacy: true,
            before: { price: 12 },
            after: { price: 9, unit: "Box" },
            refs: [{ type: "Customer", id: "c1", label: "Acme Deli" }],
          })}
        />
        <HistoryRow
          entry={entry({
            action: "product.prices-undone",
            legacy: true,
            before: {},
            after: { customerPrices: 2 },
          })}
        />
      </>,
    );
    expect(screen.getByText("Customer: Acme Deli")).toBeInTheDocument();
    expect(screen.getByText("Customer price, Box: $12.00 → $9.00")).toBeInTheDocument();
    expect(screen.getByText("Customer prices: 2")).toBeInTheDocument();
  });
});
