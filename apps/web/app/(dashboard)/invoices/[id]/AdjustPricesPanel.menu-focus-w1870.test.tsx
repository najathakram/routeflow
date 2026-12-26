/**
 * W-1870 beta (390): Adjust prices chosen from the More menu left focus on <body>, so Escape did nothing. The panel
 * takes focus on its first price field once the menu has closed, and Escape hands focus back to More actions.
 */
import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AdjustPricesPanel } from "./AdjustPricesPanel";
import { useAdjustFromMenu } from "./_components/invoice-bar-fold";
import { OrdersMoreMenu } from "../../orders/_components/OrdersMoreMenu";

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn(), dismiss: jest.fn() }),
}));

const invoice: any = {
  id: "inv-1",
  customer: { businessName: "Acme Foods" },
  items: [{ id: "l1", description: "Widget", qty: 1, unitPrice: 50 }],
};

function Harness() {
  const [open, setOpen] = React.useState(false);
  const menu = useAdjustFromMenu(open);
  return (
    <QueryClientProvider client={new QueryClient()}>
      <div data-testid="invoice-action-bar">
        <OrdersMoreMenu
          onCloseAutoFocus={menu.onCloseAutoFocus}
          items={[
            {
              label: "Adjust prices",
              onSelect: () => {
                menu.onAdjustChosen();
                setOpen((v) => !v);
              },
            },
          ]}
        />
      </div>
      {open && <AdjustPricesPanel invoice={invoice} onClose={() => setOpen(false)} />}
    </QueryClientProvider>
  );
}

it("Adjust prices from the More menu: focus lands on the first price, Escape returns it to More actions", async () => {
  const user = userEvent.setup();
  render(<Harness />);
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Adjust prices" }));
  await waitFor(() => expect(screen.getAllByRole("spinbutton")[0]).toHaveFocus());
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "More actions" })).toHaveFocus();
});
