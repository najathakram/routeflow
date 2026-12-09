import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen, waitFor } from "@testing-library/react";
import { OrdersMoreMenu } from "./OrdersMoreMenu";

/**
 * W-1870 PR-8 (R-2856): a menu entry that moves focus itself (Adjust prices, on the saved invoice) needs the menu's
 * own focus-return to stand down, or Radix pulls focus back to "More actions" after the close. The menu forwards
 * Radix's `onCloseAutoFocus`; a handler that calls `preventDefault` keeps focus where the entry put it.
 */
describe("OrdersMoreMenu onCloseAutoFocus (W-1870 PR-8)", () => {
  it("lets the page keep focus off the trigger after an item is chosen", async () => {
    const user = userEvent.setup();
    const onCloseAutoFocus = jest.fn((e: Event) => e.preventDefault());
    render(
      <>
        <OrdersMoreMenu
          items={[{ label: "Adjust prices", onSelect: () => {} }]}
          onCloseAutoFocus={onCloseAutoFocus}
        />
        <input aria-label="elsewhere" />
      </>,
    );
    const trigger = screen.getByRole("button", { name: /more actions/i });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: /adjust prices/i }));
    screen.getByLabelText("elsewhere").focus();
    await waitFor(() => expect(onCloseAutoFocus).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(trigger).not.toHaveFocus();
    expect(screen.getByLabelText("elsewhere")).toHaveFocus();
  });
});
