import * as React from "react";
import { render, screen } from "@testing-library/react";
import { HiddenCost } from "./HiddenCost";

describe("HiddenCost", () => {
  it("shows a dash and speaks 'Cost hidden'", () => {
    render(<HiddenCost />);
    expect(screen.getByText("Cost hidden")).toBeInTheDocument();
    expect(screen.getByText("—")).toHaveAttribute("aria-hidden", "true");
  });

  it("is positioned, so its screen-reader label stays inside a scrolling table and cannot widen the page", () => {
    render(<HiddenCost />);
    expect(screen.getByText("Cost hidden").parentElement).toHaveClass("relative");
  });
});
