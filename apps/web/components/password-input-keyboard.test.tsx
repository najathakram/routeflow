import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders as render, screen } from "@/test-utils/render";
import { PasswordInput } from "@routeflow/ui/web";

// W-2466: the show/hide button must be reachable by keyboard.
describe("PasswordInput: keyboard access to the show/hide button (W-2466)", () => {
  it("the toggle is not removed from the tab order and has a visible focus ring", () => {
    render(<PasswordInput label="Password" />);
    const toggle = screen.getByRole("button", { name: "Show password" });
    expect(toggle).not.toHaveAttribute("tabindex", "-1");
    expect(toggle).toHaveClass("focus-visible:ring-2", "focus-visible:ring-brand-500");
    expect(toggle).not.toHaveAttribute("aria-pressed");
  });

  it("Tab from the input lands on the toggle", async () => {
    const user = userEvent.setup();
    render(<PasswordInput label="Password" />);
    await user.click(screen.getByLabelText("Password"));
    await user.tab();
    expect(screen.getByRole("button", { name: "Show password" })).toHaveFocus();
  });

  it.each(["{Enter}", " "])(
    "pressing %j on the focused toggle reveals the password",
    async (key) => {
      const user = userEvent.setup();
      render(<PasswordInput label="Password" />);
      const input = screen.getByLabelText("Password");
      expect(input).toHaveAttribute("type", "password");
      await user.click(input);
      await user.tab();
      await user.keyboard(key);
      expect(input).toHaveAttribute("type", "text");
      const hide = screen.getByRole("button", { name: "Hide password" });
      expect(hide).not.toHaveAttribute("aria-pressed");
    },
  );
});
