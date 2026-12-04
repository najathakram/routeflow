import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * B1659 PR-C2, C2-12: the invoice page's "Update from order" button exists only where it can work (an order-linked
 * DRAFT that is not a pending mirror), and the order badge's link (`?update=from-order`) opens the sheet on arrival.
 */
let mockQuery = "";
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockQuery),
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
  window.history.replaceState(null, "", "/invoices/inv-1");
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
    window.history.replaceState(null, "", "/invoices/inv-1?update=from-order&tab=lines");
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(window.location.search).toBe("?tab=lines");
    expect(new URLSearchParams(window.location.search).has("update")).toBe(false);
  });

  it("no parameter, no address change", () => {
    window.history.replaceState(null, "", "/invoices/inv-1?tab=lines");
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(window.location.search).toBe("?tab=lines");
  });

  it("closing the sheet puts focus back on the Update from order button", async () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    const trigger = screen.getByRole("button", { name: "Update from order" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "close sheet" }));
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("the button matches the toolbar (small) and keeps a 44px touch target", () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    const cls = screen.getByRole("button", { name: "Update from order" }).className;
    expect(cls).toContain("h-7"); // size="sm"
    expect(cls).toContain("min-h-11");
  });

  it("opens on arrival from the order badge's link", () => {
    mockQuery = "update=from-order";
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.getByTestId("ufo-sheet")).toBeInTheDocument();
  });

  // Beta O-06: the pickup refusal's "Update invoice" link arrives with `?update=order`.
  it("?update=order opens the sheet on arrival and takes the parameter off the address", () => {
    mockQuery = "update=order&tab=lines";
    window.history.replaceState(null, "", "/invoices/inv-1?update=order&tab=lines");
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.getByTestId("ufo-sheet")).toHaveTextContent("inv-1");
    expect(window.location.search).toBe("?tab=lines");
  });

  it("without the parameter the sheet stays closed", () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
  });

  it("?update=order does not open anything where the button itself would not show", () => {
    mockQuery = "update=order";
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="SENT" />);
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
  });

  it("an unrelated update value opens nothing and leaves the address alone", () => {
    mockQuery = "update=other";
    window.history.replaceState(null, "", "/invoices/inv-1?update=other");
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    expect(window.location.search).toBe("?update=other");
  });
});
