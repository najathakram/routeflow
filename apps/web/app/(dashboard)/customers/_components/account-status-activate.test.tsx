import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { AccountStatusControls } from "./walk-in-protection";

/** W-1918: the customer page offers one plain Activate button for an inactive or suspended customer. */
const base = { pending: false, onChange: jest.fn(), onRemove: jest.fn() };

describe("AccountStatusControls: Activate", () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(["INACTIVE", "SUSPENDED"] as const)("a %s customer has an Activate button", (status) => {
    render(<AccountStatusControls {...base} currentStatus={status} isWalkIn={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Activate customer" }));
    expect(base.onChange).toHaveBeenCalledWith("ACTIVE");
  });

  it("an active customer, and the walk-in, have none", () => {
    const { rerender } = render(<AccountStatusControls {...base} currentStatus="ACTIVE" />);
    expect(screen.queryByRole("button", { name: "Activate customer" })).toBeNull();
    rerender(<AccountStatusControls {...base} currentStatus="INACTIVE" isWalkIn />);
    expect(screen.queryByRole("button", { name: "Activate customer" })).toBeNull();
  });
});
