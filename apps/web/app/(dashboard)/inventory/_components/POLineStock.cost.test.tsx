/**
 * @jest-environment jsdom
 */
import * as React from "react";
import { render, screen } from "@testing-library/react";
import type { StockPositionItem } from "@routeflow/types";
import { POLineStock } from "./POLineStock";

// W-1479: the cost line under the stock line. Text comes from the one pricing helper (poLinePriceText).
const item = (over: Partial<StockPositionItem> = {}): StockPositionItem => ({
  productId: "p1",
  availablePieces: 24,
  reservedPieces: 6,
  onHandPieces: 30,
  incomingPieces: 0,
  incomingPoCount: 0,
  draftPieces: 0,
  ...over,
});
const base = { livePack: 12, loading: false, error: false, onRetry: () => {} };

describe("POLineStock cost line (W-1479)", () => {
  it("shows last, average, this order, the change and the margin", () => {
    render(
      <POLineStock
        {...base}
        livePack={1}
        thisCost={4.4}
        item={item({ lastPoPrice: 4.1, averageCost: 4.25, pricePerUnit: 5.5 })}
      />,
    );
    expect(screen.getByTestId("po-line-cost").textContent).toBe(
      "Last PO price 4.10, average 4.25, this order 4.40, +3.5%, margin 20.0%",
    );
  });

  it("is hidden entirely when the cost keys are absent (a viewer without cost access)", () => {
    render(<POLineStock {...base} thisCost={4.4} item={item()} />);
    expect(screen.queryByTestId("po-line-cost")).toBeNull();
  });

  it("a cost viewer with a null last PO price sees a dash, never 0 or blank", () => {
    const nulls = item({ lastPoPrice: null, averageCost: 4.25, pricePerUnit: null });
    render(<POLineStock {...base} livePack={1} thisCost={4.25} item={nulls} />);
    expect(screen.getByTestId("po-line-cost").textContent).toBe(
      "Last PO price \u2014, average 4.25, this order 4.25, 0.0%",
    );
  });

  it("states what the last PO price means in its hint", () => {
    render(<POLineStock {...base} item={item({ lastPoPrice: 4.1 })} />);
    expect(screen.getByTestId("po-line-cost").getAttribute("title")).toBe(
      "Last PO price: from the most recently placed PO that was received.",
    );
  });

  it("leaves the stock line as it was", () => {
    render(<POLineStock {...base} thisCost={4.4} item={item({ averageCost: 4.25 })} />);
    expect(screen.getByTestId("po-line-on-hand").textContent).toBe(
      "On hand 30 pcs (2 boxes + 6 pcs)",
    );
  });
});
