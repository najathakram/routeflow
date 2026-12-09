import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { DecimalInput } from "./MoneyInput";

const field = (value: number | null, trimZeros?: boolean) => (
  <DecimalInput
    aria-label="f"
    decimals={4}
    value={value}
    onChange={() => {}}
    trimZeros={trimZeros}
  />
);

describe("DecimalInput trimZeros", () => {
  it.each([
    [0, "0"],
    [8.25, "8.25"],
    [7.0625, "7.0625"],
    [10, "10"],
  ])("unfocused %s shows %s", (v, shown) => {
    render(field(v, true));
    expect(screen.getByLabelText("f")).toHaveValue(shown);
  });

  it("without the prop the output is unchanged (fixed decimals)", () => {
    render(field(8.25));
    expect(screen.getByLabelText("f")).toHaveValue("8.2500");
  });

  it("typing keeps full precision, and blur trims", () => {
    render(field(null, true));
    const el = screen.getByLabelText("f");
    fireEvent.focus(el);
    fireEvent.change(el, { target: { value: "8.2500" } });
    expect(el).toHaveValue("8.2500");
    fireEvent.blur(el);
    expect(el).toHaveValue("8.25");
  });
});
