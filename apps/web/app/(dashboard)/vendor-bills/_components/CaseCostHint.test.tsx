import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { CaseCostHint, caseCostHintProps } from "./CaseCostHint";
import { linePrefillFor } from "@/lib/bill-case-prefill";

const HINT = "Type the cost per case from the bill.";
const suspect = {
  id: "p7",
  name: "Acme Cola",
  averageCost: "37.50",
  unitsPerBox: 5,
  pricePerUnit: "37.50",
};
const sane = { ...suspect, averageCost: "7.50" };

// A line the way both bill screens hold it: the prefill spread onto the row, the input typed into.
function Line({ product }: { product: typeof suspect }) {
  const [row, setRow] = React.useState<Parameters<typeof CaseCostHint>[0]["row"]>({ unitCost: "" });
  React.useEffect(() => setRow((r) => ({ ...r, ...linePrefillFor(product, {}) })), [product]);
  return (
    <div>
      <input
        aria-label="Case cost"
        value={row.unitCost}
        onChange={(e) => setRow({ ...row, unitCost: e.target.value })}
        {...caseCostHintProps(row, 0)}
      />
      <CaseCostHint row={row} i={0} />
    </div>
  );
}

describe("CaseCostHint (W-2135 PR-A2)", () => {
  it("shows the hint, tied to the input, when the 2x rule blanked the cost", () => {
    render(<Line product={suspect} />);
    expect(screen.getByText(HINT)).toBeTruthy();
    expect(screen.getByLabelText("Case cost").getAttribute("aria-describedby")).toBe(
      screen.getByText(HINT).id,
    );
  });
  it("shows no hint when the case cost was prefilled", () => {
    render(<Line product={sane} />);
    expect(screen.queryByText(HINT)).toBeNull();
    expect((screen.getByLabelText("Case cost") as HTMLInputElement).value).toBe("37.5000");
    expect(screen.getByLabelText("Case cost").getAttribute("aria-describedby")).toBeNull();
  });
  it("clears once the operator types a cost", () => {
    render(<Line product={suspect} />);
    fireEvent.change(screen.getByLabelText("Case cost"), { target: { value: "39" } });
    expect(screen.queryByText(HINT)).toBeNull();
  });
  it("a filled cost above the selling price says check the bill, until a cost is typed (W-3581)", () => {
    const row = { unitCost: "3.9167", suspectCost: true };
    const { rerender } = render(<CaseCostHint row={row} i={0} />);
    const note = screen.getByText("Check the bill: the product's saved cost looks too high.");
    expect(caseCostHintProps(row, 0)["aria-describedby"]).toBe(note.id);
    // Typed, then a piece line's cost cleared by hand: no case to ask about.
    for (const unitCost of ["4", ""]) {
      rerender(<CaseCostHint row={{ ...row, unitCost, costTyped: true }} i={0} />);
      expect(document.querySelector("p")).toBeNull();
    }
  });
});
