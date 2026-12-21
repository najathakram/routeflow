import * as React from "react";
import { render, screen } from "@testing-library/react";
import type { ExpiringStockResponse, ExpiringStockRow } from "@routeflow/types";
import { ExpiringSoonPanel } from "./ExpiringSoonPanel";

let data: ExpiringStockResponse | undefined;
let packs: Record<string, number> = {};
jest.mock("@/lib/api/inventory", () => ({ useExpiringStock: () => ({ data }) }));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({
    data: Object.entries(packs).map(([id, unitsPerBox]) => ({ id, unitsPerBox })),
  }),
}));

const row = (o: Partial<ExpiringStockRow> = {}): ExpiringStockRow => ({
  productId: "p1",
  name: "Milk",
  onHand: 100,
  earliestExpiry: "2027-01-15",
  receiptsInWindow: 2,
  pastDateReceipts: 0,
  mayRemainUpTo: 100,
  noDateAtLeast: 0,
  likelyIfOldestFirst: 40,
  likelyExpiry: "2027-01-15",
  ...o,
});
const resp = (o: Partial<ExpiringStockResponse> = {}): ExpiringStockResponse => ({
  todayDay: "2027-01-10",
  withinDays: 30,
  hasDatedStock: true,
  truncated: false,
  rows: [row()],
  ...o,
});

describe("ExpiringSoonPanel (W-2481)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    packs = {};
  });

  it("limits say up to, the estimate says about and names its assumption", () => {
    data = resp({ rows: [row({ noDateAtLeast: 0 })] });
    const { rerender } = render(<ExpiringSoonPanel />);
    expect(screen.getByText(/Up to 100 may remain from 2 dated receipts/)).toBeInTheDocument();
    expect(screen.getByText(/If oldest sells first: about 40/)).toBeInTheDocument();
    expect(screen.queryByText(/at least/i)).toBeNull();
    data = resp({ rows: [row({ noDateAtLeast: 25 })] });
    rerender(<ExpiringSoonPanel />);
    expect(screen.getByText("At least 25 on hand have no date recorded")).toBeInTheDocument();
    expect(screen.getByText(/If oldest sells first: about 40/).textContent).not.toMatch(
      /at least/i,
    );
  });

  it("shows a boxed product's quantity as boxes and pieces", () => {
    packs = { p1: 12 };
    data = resp({
      rows: [row({ onHand: 30, mayRemainUpTo: 30, likelyIfOldestFirst: 0 })],
    });
    render(<ExpiringSoonPanel />);
    expect(screen.getByText("On hand 2 boxes + 6 pcs")).toBeInTheDocument();
    expect(screen.getByText("If oldest sells first: none of it is left")).toBeInTheDocument();
  });

  it("no dated stock shows the hint, never the all-clear; dated stock with no row says undated stock is not checked", () => {
    data = resp({ hasDatedStock: false, rows: [] });
    const { rerender } = render(<ExpiringSoonPanel />);
    expect(
      screen.getByText("Track expiry: add a date when you receive a purchase order."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No dated receipt expires/)).toBeNull();
    data = resp({ rows: [] });
    rerender(<ExpiringSoonPanel />);
    expect(
      screen.getByText(
        /No dated receipt expires in the next 30 days. Stock received without a date is not checked./,
      ),
    ).toBeInTheDocument();
  });

  it("a DATE never shifts a day", () => {
    process.env.TZ = "America/Los_Angeles";
    data = resp({ rows: [row({ earliestExpiry: "2027-01-15", likelyExpiry: "2027-01-15" })] });
    render(<ExpiringSoonPanel />);
    expect(screen.getByText(/Earliest date Jan 15/)).toBeInTheDocument();
  });
});
