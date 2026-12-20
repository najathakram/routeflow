import * as React from "react";
import { render, screen } from "@testing-library/react";
import { CostHistoryCard } from "./CostHistoryCard";
import { viewAsZone } from "@/test-utils/viewer-zone";

viewAsZone("America/Chicago");

// W-2440: a purchase backdated to a chosen day (stored at exactly 00:00:00.000Z) labels as that day. recharts has no layout in jsdom, so the chart is replaced by its own data.
jest.mock("recharts", () => ({
  LineChart: ({ data }: { data: Array<{ date: string }> }) => (
    <ul>
      {data.map((d, i) => (
        <li key={i} data-testid="label">
          {d.date}
        </li>
      ))}
    </ul>
  ),
  Line: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({
    data: [
      { date: "2026-11-01T00:00:00.000Z", type: "PURCHASE", unitCost: 1, avgCostAfter: 1 },
      { date: "2026-11-04T02:30:00.000Z", type: "PURCHASE", unitCost: 1, avgCostAfter: 1 },
    ],
  }),
}));

it("a chosen day labels as itself, a real moment keeps the viewer's local day", () => {
  render(<CostHistoryCard productId="p1" />);
  const labels = screen.getAllByTestId("label").map((n) => n.textContent);
  expect(labels[0]).toBe("Nov 1");
  expect(labels[1]).toBe("Nov 3");
});
