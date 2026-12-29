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
});

describe("CaseCostHint: what a changed price comes to (W-3458)", () => {
  const was = { unitCost: "10", packSize: "5" };
  function Draft({ box, ...line }: { box?: number; packSize?: string; [more: string]: unknown }) {
    const [row, setRow] = React.useState({ was, ...was, ...line });
    const field = (name: "unitCost" | "packSize") => ({
      "aria-label": name,
      value: row[name],
      onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
        setRow({ ...row, [name]: e.target.value }),
    });
    return (
      <div>
        <input {...field("packSize")} />
        <input {...field("unitCost")} {...caseCostHintProps(row, 0, undefined, box)} />
        <CaseCostHint row={row} i={0} box={box} />
      </div>
    );
  }
  const type = (name: string, value: string) =>
    fireEvent.change(screen.getByLabelText(name), { target: { value } });
  const line = () => screen.queryByText(/^That's/)?.textContent ?? null;

  it("says it a piece while the price is typed, tied to the field, and leaves with the change", () => {
    render(<Draft box={5} />);
    expect(line()).toBeNull();
    type("unitCost", "11");
    expect(line()).toBe("That's $2.20 a piece.");
    expect(screen.getByLabelText("unitCost").getAttribute("aria-describedby")).toBe(
      screen.getByText(/^That's/).id,
    );
    type("unitCost", "55");
    expect(line()).toBe("That's $11.00 a piece.");
    type("unitCost", "10.00");
    expect(line()).toBeNull();
    expect(screen.getByLabelText("unitCost").getAttribute("aria-describedby")).toBeNull();
  });
  it("says it a case when the line has no case size and the product has one", () => {
    render(<Draft box={5} />);
    type("packSize", "");
    expect(line()).toBe("That's $50.00 a case of 5.");
    type("unitCost", "11");
    expect(line()).toBe("That's $55.00 a case of 5.");
  });
  it("shows four decimals where cents would say another price", () => {
    render(<Draft packSize="3" was={{ unitCost: "9", packSize: "3" }} />);
    expect(line()).toBe("That's $3.3333 a piece.");
  });
  it("says nothing for an empty, zero or negative price, a product without a box, a lot, a locked or a new line", () => {
    const { unmount } = render(<Draft box={5} />);
    for (const cost of ["", "0", "-4"]) {
      type("unitCost", cost);
      expect(line()).toBeNull();
    }
    unmount();
    for (const more of [
      { packSize: "" },
      { unitLabel: "lot of 12", box: 5 },
      { locked: true, box: 5 },
      { was: undefined, box: 5 },
    ]) {
      const { unmount: leave } = render(<Draft unitCost="11" {...more} />);
      expect(line()).toBeNull();
      leave();
    }
  });
});
