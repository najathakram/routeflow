import { fireEvent, render, screen } from "@testing-library/react";
import { ScanLineUnitToggle } from "./ScanLineUnitToggle";

const base = { item: { ppbDraft: null }, unit: "pieces" as const, hint: 24 };

describe("ScanLineUnitToggle (W-2149)", () => {
  it("undecided: nothing is selected, the hint is shown and a tap reports the unit", () => {
    const onUnit = jest.fn();
    render(<ScanLineUnitToggle {...base} undecided onUnit={onUnit} onPpb={jest.fn()} />);
    expect(screen.getByText(/Choose Boxes or Pieces/).textContent).toContain("24");
    expect(screen.getByRole("spinbutton")).toHaveProperty("value", "24");
    expect(screen.getByText("Pieces").className).not.toContain("bg-brand-500");
    fireEvent.click(screen.getByText("Boxes"));
    expect(onUnit).toHaveBeenCalledWith("boxes");
  });

  it("decided: the current unit is selected and no prompt shows", () => {
    render(<ScanLineUnitToggle {...base} undecided={false} onUnit={jest.fn()} onPpb={jest.fn()} />);
    expect(screen.getByText("Pieces").className).toContain("bg-brand-500");
    expect(screen.queryByText(/Choose Boxes or Pieces/)).toBeNull();
  });
});
