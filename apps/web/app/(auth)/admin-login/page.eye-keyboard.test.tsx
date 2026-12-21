import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen } from "@testing-library/react";
import AdminLoginPage from "./page";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("axios");
jest.mock("@/lib/in-shell", () => ({ isInShell: () => false }));

// W-2466: the admin sign-in show-password button is reachable by keyboard.
describe("admin sign-in show-password button keyboard reach (W-2466)", () => {
  it("has no tabindex -1 and Tab from the password input lands on it", async () => {
    const user = userEvent.setup();
    render(<AdminLoginPage />);
    const button = screen.getByRole("button", { name: "Show password" });
    expect(button).not.toHaveAttribute("tabindex", "-1");
    expect(button).toHaveClass("focus-visible:ring-2", "focus-visible:ring-[#0f1b2d]");
    expect(button).not.toHaveClass("focus-visible:ring-brand-500");
    await user.click(screen.getByLabelText("Password"));
    await user.tab();
    expect(button).toHaveFocus();
  });

  it("the eye icon uses the darker #3b4f66, not #688099 (control contrast)", () => {
    render(<AdminLoginPage />);
    const button = screen.getByRole("button", { name: "Show password" });
    expect(button).toHaveClass("text-[#3b4f66]");
    expect(button).not.toHaveClass("text-[#688099]");
  });
});
