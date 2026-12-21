import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import AdminLoginPage from "./page";

/**
 * W-2467: the admin sign-in show-password button has a name and is a 44 x 44 target.
 */
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("axios");
jest.mock("@/lib/in-shell", () => ({ isInShell: () => false }));

describe("admin sign-in show-password button (W-2467)", () => {
  it("is named, 44 x 44, and the input reserves room for it", () => {
    render(<AdminLoginPage />);
    const button = screen.getByRole("button", { name: "Show password" });
    expect(button).toHaveClass("h-11", "w-11");
    expect(screen.getByLabelText("Password")).toHaveClass("pr-12");
  });

  it("keeps the same size after a click and reveals the password", () => {
    render(<AdminLoginPage />);
    fireEvent.click(screen.getByRole("button", { name: "Show password" }));
    expect(screen.getByRole("button", { name: "Hide password" })).toHaveClass("h-11", "w-11");
    expect(screen.getByLabelText("Password")).toHaveAttribute("type", "text");
  });
});
