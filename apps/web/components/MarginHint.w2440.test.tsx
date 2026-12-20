import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MarginHint } from "./MarginHint";
import { viewAsZone } from "@/test-utils/viewer-zone";

viewAsZone("America/Chicago");

// W-2440: the cost-history popover prints a chosen day (exactly 00:00:00.000Z) as that day.
jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({
    isLoading: false,
    data: [
      { date: "2026-11-04T02:30:00.000Z", type: "PURCHASE", unitCost: 1, avgCostAfter: 1 },
      { date: "2026-11-01T00:00:00.000Z", type: "PURCHASE", unitCost: 1, avgCostAfter: 1 },
    ],
  }),
}));

it("a chosen day reads as itself in the popover; a real moment keeps the viewer's local day", () => {
  render(<MarginHint unitPrice={20} unitCost={10} floor={0.15} productId="p1" />);
  fireEvent.click(screen.getByTitle("View cost history"));
  const dialog = screen.getByRole("dialog", { name: "Cost history" });
  expect(within(dialog).getByText("Nov 1")).toBeInTheDocument();
  expect(within(dialog).getByText("Nov 3")).toBeInTheDocument();
});
