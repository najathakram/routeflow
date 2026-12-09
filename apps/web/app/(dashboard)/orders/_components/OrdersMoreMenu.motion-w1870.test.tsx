import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen } from "@testing-library/react";
import { OrdersMoreMenu } from "./OrdersMoreMenu";

/**
 * W-1870 feel: the More menu popped in with no motion. It takes the house enter/exit (the Modal's animate-in fade and
 * zoom, ease out in / ease in out) and stands down under prefers-reduced-motion.
 */
describe("OrdersMoreMenu motion (W-1870 feel)", () => {
  it("the menu content carries the house enter and exit and a reduced-motion opt-out", async () => {
    const user = userEvent.setup();
    render(<OrdersMoreMenu items={[{ label: "Print", onSelect: () => {} }]} />);
    await user.click(screen.getByRole("button", { name: /more actions/i }));
    const menu = await screen.findByRole("menu");
    const cls = menu.className;
    expect(cls).toContain("data-[state=open]:animate-in");
    expect(cls).toContain("data-[state=closed]:animate-out");
    expect(cls).toContain("data-[state=open]:fade-in-0");
    expect(cls).toContain("data-[state=open]:ease-out");
    expect(cls).toContain("motion-reduce:!animate-none");
  });
});
