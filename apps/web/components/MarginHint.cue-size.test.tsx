import * as React from "react";
import { render, screen } from "@testing-library/react";
import { MarginHint } from "./MarginHint";

jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({ data: [], isLoading: false }),
}));

describe("W-1870 r2: the floor cues' size is the caller's choice", () => {
  const props = {
    unitPrice: 1,
    unitCost: 2,
    floor: 3,
    onSetToFloor: jest.fn(),
    onSellAnyway: jest.fn(),
  };

  it("cueSize body sets Set to floor and Sell anyway in text-sm", () => {
    render(<MarginHint {...props} cueSize="body" />);
    expect(screen.getByRole("button", { name: /set to floor/i }).className).toContain("text-sm");
    expect(screen.getByRole("button", { name: /sell anyway/i }).className).toContain("text-sm");
  });

  it("the default stays text-[10px]", () => {
    render(<MarginHint {...props} />);
    expect(screen.getByRole("button", { name: /set to floor/i }).className).toContain(
      "text-[10px]",
    );
    expect(screen.getByRole("button", { name: /sell anyway/i }).className).toContain("text-[10px]");
  });
});

describe("W-1870 polish: the margin figure", () => {
  const props = {
    unitPrice: 1,
    unitCost: 2,
    floor: 3,
    onSetToFloor: jest.fn(),
    onSellAnyway: jest.fn(),
    productId: "p1",
  };

  it("R2: cueSize body sets the cost/margin figure in text-sm, the default stays text-[10px]", () => {
    const { unmount } = render(<MarginHint {...props} cueSize="body" />);
    expect(screen.getByText(/cost \$2\.00/).className).toContain("text-sm");
    unmount();
    render(<MarginHint {...props} />);
    expect(screen.getByText(/cost \$2\.00/).className).toContain("text-[10px]");
  });
});
