import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render } from "@testing-library/react";
import BuyerRegisterPage from "./page";

jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/buyer-auth-context", () => ({
  useBuyerAuth: () => ({ register: jest.fn(), isAuthenticated: false }),
}));

// W-2466: both buyer-register show-password buttons are reachable by keyboard.
describe("BuyerRegisterPage show-password buttons keyboard reach (W-2466)", () => {
  it.each(["password", "confirmPassword"])(
    "%s: no tabindex -1 and Tab from its input lands on the button",
    async (name) => {
      const user = userEvent.setup();
      render(<BuyerRegisterPage />);
      const input = document.querySelector(`input[name='${name}']`) as HTMLInputElement;
      const button = input.parentElement?.querySelector("button") as HTMLButtonElement;
      expect(button).not.toHaveAttribute("tabindex", "-1");
      expect(button).toHaveClass("focus-visible:ring-2", "focus-visible:ring-brand-500");
      await user.click(input);
      await user.tab();
      expect(button).toHaveFocus();
    },
  );
});
