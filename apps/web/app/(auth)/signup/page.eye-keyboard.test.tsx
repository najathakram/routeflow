import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen } from "@testing-library/react";
import SignupPage from "./page";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => "/signup",
}));

beforeEach(() => {
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({ available: true }),
  })) as unknown as typeof fetch;
});

// W-2466: the sign-up show-password button is reachable by keyboard.
describe("SignupPage show-password button keyboard reach (W-2466)", () => {
  it("has no tabindex -1 and Tab from the password input lands on it", async () => {
    const user = userEvent.setup();
    render(<SignupPage />);
    const button = screen.getByRole("button", { name: "Show password" });
    expect(button).not.toHaveAttribute("tabindex", "-1");
    expect(button).toHaveClass("focus-visible:ring-2", "focus-visible:ring-brand-500");
    await user.click(screen.getByLabelText("Password"));
    await user.tab();
    expect(button).toHaveFocus();
  });
});
