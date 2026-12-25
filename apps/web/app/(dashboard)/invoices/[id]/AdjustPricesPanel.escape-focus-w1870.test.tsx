/**
 * W-1870 feel: Escape did not exit Adjust prices and Cancel dropped focus to <body>. Escape and Cancel close the
 * panel and hand focus back to the control that opened it (More actions when that control is gone).
 */
import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AdjustPricesPanel } from "./AdjustPricesPanel";

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn(), dismiss: jest.fn() }),
}));

const invoice: any = {
  id: "inv-1",
  customer: { businessName: "Acme Foods" },
  items: [{ id: "l1", description: "Widget", qty: 1, unitPrice: 50 }],
};

function Harness({ openerInBar = false }: { openerInBar?: boolean }) {
  const [open, setOpen] = React.useState(false);
  const opener = (
    <button onClick={() => setOpen((v) => !v)} data-testid="opener">
      Adjust prices
    </button>
  );
  return (
    <QueryClientProvider client={new QueryClient()}>
      <div data-testid="invoice-action-bar">
        <button aria-label="More actions">...</button>
        {openerInBar ? opener : null}
      </div>
      {!openerInBar && opener}
      {open && <AdjustPricesPanel invoice={invoice} onClose={() => setOpen(false)} />}
    </QueryClientProvider>
  );
}

describe("AdjustPricesPanel: Escape and Cancel close it and return focus (W-1870 feel)", () => {
  it("Escape inside the panel closes it and focuses the opener", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByTestId("opener"));
    expect(screen.getAllByRole("spinbutton")[0]).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    expect(screen.getByTestId("opener")).toHaveFocus();
  });

  it("Cancel closes it and focuses the opener, not <body>", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByTestId("opener"));
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    expect(screen.getByTestId("opener")).toHaveFocus();
  });

  it("with no opener focused (opened from the More menu) focus returns to More actions", async () => {
    const user = userEvent.setup();
    function FromMenu() {
      const [open, setOpen] = React.useState(false);
      React.useEffect(() => {
        (document.activeElement as HTMLElement | null)?.blur?.();
        setOpen(true);
      }, []);
      return (
        <QueryClientProvider client={new QueryClient()}>
          <div data-testid="invoice-action-bar">
            <button aria-label="More actions">...</button>
          </div>
          {open && <AdjustPricesPanel invoice={invoice} onClose={() => setOpen(false)} />}
        </QueryClientProvider>
      );
    }
    render(<FromMenu />);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More actions" })).toHaveFocus();
  });
});
