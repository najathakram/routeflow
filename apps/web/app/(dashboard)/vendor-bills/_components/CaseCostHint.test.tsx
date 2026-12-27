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
  const [row, setRow] = React.useState({ unitCost: "", suspectCost: false as boolean | undefined });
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
  it("shows no hint when the case cost was prefilled, only where it is from", () => {
    render(<Line product={sane} />);
    expect(screen.queryByText(HINT)).toBeNull();
    expect((screen.getByLabelText("Case cost") as HTMLInputElement).value).toBe("37.5000");
    expect(screen.getByLabelText("Case cost").getAttribute("aria-describedby")).toBe(
      screen.getByText("Product cost").id,
    );
  });
  it("clears once the operator types a cost", () => {
    render(<Line product={suspect} />);
    fireEvent.change(screen.getByLabelText("Case cost"), { target: { value: "39" } });
    expect(screen.queryByText(HINT)).toBeNull();
  });
});
