import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import SettingsPage from "./page";

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "someone", role: "TENANT_ADMIN" } }),
}));
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("tab=email"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/api/restrictions-settings", () => ({
  useRestrictionsSettings: () => ({ data: { enabled: true }, isLoading: false, isError: false }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

// W-2466: the SMTP password show/hide button is reachable by keyboard.
describe("SettingsPage SMTP password eye (W-2466)", () => {
  it("has no tabindex -1 and Tab from the password input lands on it", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsPage />);
    await screen.findByRole("heading", { name: "Email sending (SMTP)" });
    await user.click(await screen.findByText("Gmail"));
    const input = document.querySelector("input[type='password']") as HTMLInputElement;
    expect(input).not.toBeNull();
    const button = input.parentElement?.querySelector("button") as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button).not.toHaveAttribute("tabindex", "-1");
    expect(button).toHaveClass("focus-visible:ring-2", "focus-visible:ring-brand-500");
    await user.click(input);
    await user.tab();
    expect(button).toHaveFocus();
  });

  it("the toggle is named Show password, and Hide password after Enter", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsPage />);
    await screen.findByRole("heading", { name: "Email sending (SMTP)" });
    await user.click(await screen.findByText("Gmail"));
    const input = document.querySelector("input[type='password']") as HTMLInputElement;
    await user.click(input);
    await user.tab();
    expect(screen.getByRole("button", { name: "Show password" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Hide password" })).toHaveFocus();
    expect(input).toHaveAttribute("type", "text");
  });
});
