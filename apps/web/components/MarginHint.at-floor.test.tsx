import * as React from "react";
import { render, screen } from "@testing-library/react";
import { MarginHint } from "./MarginHint";

jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({ data: [], isLoading: false }),
}));

/** W-1870 PR-9 section 3: a button that re-offers the price the line already has is a dead control. */
describe("MarginHint at the floor", () => {
  const props = {
    floor: 0.15,
    onSetToFloor: jest.fn(),
    onSellAnyway: jest.fn(),
    cueSize: "body" as const,
  };

  it("cost 10, price 11.76 (rounded DOWN, still under 15%): no Set to floor, an 'At floor $11.76' note", () => {
    render(<MarginHint {...props} unitPrice={11.76} unitCost={10} />);
    expect(screen.queryByRole("button", { name: /set to floor/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /sell anyway/i })).not.toBeInTheDocument();
    const note = screen.getByText("At floor $11.76");
    expect(note.className).toContain("text-[11px]");
  });

  it("cost 18, price 21.18: the same note", () => {
    render(<MarginHint {...props} unitPrice={21.18} unitCost={18} />);
    expect(screen.getByText("At floor $21.18")).toBeVisible();
    expect(screen.queryByRole("button", { name: /set to floor/i })).not.toBeInTheDocument();
  });

  it("price 20 (below the floor): both buttons, 14px, and no note", () => {
    render(<MarginHint {...props} unitPrice={20} unitCost={18} />);
    expect(screen.getByRole("button", { name: "Set to floor $21.18" }).className).toContain(
      "text-sm",
    );
    expect(screen.getByRole("button", { name: "Sell anyway" }).className).toContain("text-sm");
    expect(screen.queryByText(/^At floor/)).not.toBeInTheDocument();
  });

  it("PR-10: Set to floor stays on one line", () => {
    render(<MarginHint {...props} unitPrice={20} unitCost={18} />);
    expect(screen.getByRole("button", { name: /^Set to floor/ }).className).toContain(
      "whitespace-nowrap",
    );
  });

  it("the Set to floor text keeps 4.5:1 on its own tint: it is not text-danger on danger-bg", () => {
    render(<MarginHint {...props} unitPrice={20} unitCost={18} />);
    const cls = screen.getByRole("button", { name: /^Set to floor/ }).className;
    expect(cls).not.toMatch(/(^|\s)text-danger(\s|$)/);
    expect(cls).toContain("text-red-700");
    expect(cls).not.toContain("hover:bg-danger-bg");
  });
});
