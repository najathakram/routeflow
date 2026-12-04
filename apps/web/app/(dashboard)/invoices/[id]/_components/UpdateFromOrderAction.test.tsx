import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

/**
 * B1659 PR-C2, C2-12: the invoice page's "Update from order" button exists only where it can work (an order-linked
 * DRAFT that is not a pending mirror), and the order badge's link (`?update=from-order`) opens the sheet on arrival.
 */
let mockQuery = "";
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
jest.mock("./UpdateFromOrderSheet", () => ({
  UpdateFromOrderSheet: (p: { open: boolean; invoiceId: string }) =>
    p.open ? <div data-testid="ufo-sheet">{p.invoiceId}</div> : null,
}));

import { UpdateFromOrderAction } from "./UpdateFromOrderAction";

beforeEach(() => {
  mockQuery = "";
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

  it("opens on arrival from the order badge's link", () => {
    mockQuery = "update=from-order";
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.getByTestId("ufo-sheet")).toBeInTheDocument();
  });
});
