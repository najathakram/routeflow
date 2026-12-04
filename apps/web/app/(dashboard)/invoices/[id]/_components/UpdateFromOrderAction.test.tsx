import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * B1659 PR-C2, C2-12: the invoice page's "Update from order" button exists only where it can work (an order-linked
 * DRAFT that is not a pending mirror), and the order badge's link (`?update=from-order`) opens the sheet on arrival.
 */
let mockQuery = "";
const mockReplace = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockQuery),
  usePathname: () => "/invoices/inv-1",
  useRouter: () => ({ replace: mockReplace }),
}));
jest.mock("./UpdateFromOrderSheet", () => ({
  UpdateFromOrderSheet: (p: { open: boolean; invoiceId: string; onClose: () => void }) =>
    p.open ? (
      <div data-testid="ufo-sheet">
        {p.invoiceId}
        <button onClick={p.onClose}>close sheet</button>
      </div>
    ) : null,
}));

import { UpdateFromOrderAction } from "./UpdateFromOrderAction";

beforeEach(() => {
  mockQuery = "";
  mockReplace.mockClear();
});

describe("UpdateFromOrderAction (B1659 PR-C2)", () => {
  it("shows on a DRAFT with an order and opens the sheet", () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    fireEvent.click(screen.getByRole("button", { name: "Update from order" }));
    expect(screen.getByTestId("ufo-sheet")).toHaveTextContent("inv-1");
  });

  it.each([
    ["a SENT invoice", { status: "SENT", invoice: { id: "inv-1", orderId: "o-1" } }],
    ["a DRAFT with no order", { status: "DRAFT", invoice: { id: "inv-1", orderId: null } }],
    [
      "a pending mirror",
      { status: "DRAFT", invoice: { id: "inv-1", orderId: "o-1" }, hidden: true },
    ],
  ])("is hidden on %s", (_label, props) => {
    render(<UpdateFromOrderAction {...props} />);
    expect(screen.queryByRole("button", { name: "Update from order" })).not.toBeInTheDocument();
  });

  it("arriving from the order badge's link takes the one-shot parameter off the address, keeping the rest", () => {
    mockQuery = "update=from-order&tab=lines";
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(mockReplace).toHaveBeenCalledWith("/invoices/inv-1?tab=lines", { scroll: false });
  });

  it("no parameter, no address change", () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it("closing the sheet puts focus back on the Update from order button", async () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    const trigger = screen.getByRole("button", { name: "Update from order" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "close sheet" }));
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("the button is the page's small secondary size, not a hand-set height", () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.getByRole("button", { name: "Update from order" }).className).not.toContain(
      "h-11",
    );
  });

  it("opens on arrival from the order badge's link", () => {
    mockQuery = "update=from-order";
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.getByTestId("ufo-sheet")).toBeInTheDocument();
  });
});
