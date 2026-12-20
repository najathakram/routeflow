import * as React from "react";
import { renderWithProviders as render, screen, fireEvent } from "@/test-utils/render";
import { PasswordInput } from "@routeflow/ui/web";

// W-2464: the show/hide (eye) button is a 44 x 44 touch target. The input keeps its h-10 and
// reserves room for the button with pr-12.
describe("PasswordInput: eye button touch target (W-2464)", () => {
  it("the eye button is h-11 w-11 and the input reserves pr-12", () => {
    render(<PasswordInput label="Password" />);
    const input = screen.getByLabelText("Password");
    expect(input).toHaveClass("pr-12");
    expect(input).not.toHaveClass("pr-10");

    const show = screen.getByRole("button", { name: "Show password" });
    expect(show).toHaveClass("h-11", "w-11");
  });

  it("after a click the label flips to Hide password at the same size", () => {
    render(<PasswordInput label="Password" />);
    fireEvent.click(screen.getByRole("button", { name: "Show password" }));
    const hide = screen.getByRole("button", { name: "Hide password" });
    expect(hide).toHaveClass("h-11", "w-11");
  });
});
