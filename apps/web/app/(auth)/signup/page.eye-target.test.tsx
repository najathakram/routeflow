import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import SignupPage from "./page";

/**
 * W-2467: the sign-up show-password button is a 44 x 44 target, and the input leaves room for it.
 */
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

describe("SignupPage show-password button (W-2467)", () => {
  it("is 44 x 44 and the password input reserves room for it", () => {
    render(<SignupPage />);
    const button = screen.getByRole("button", { name: "Show password" });
    expect(button).toHaveClass("h-11", "w-11");
    const input = screen.getByLabelText("Password");
    expect(input).toHaveClass("pr-12");
    expect(input).not.toHaveClass("pr-10");
  });

  it("keeps the same size after a click and reveals the password", () => {
    render(<SignupPage />);
    fireEvent.click(screen.getByRole("button", { name: "Show password" }));
    expect(screen.getByRole("button", { name: "Hide password" })).toHaveClass("h-11", "w-11");
    expect(screen.getByLabelText("Password")).toHaveAttribute("type", "text");
  });
});
