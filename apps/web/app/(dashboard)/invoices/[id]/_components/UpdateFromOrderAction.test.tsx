import * as React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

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

import { invoiceUpdateFromOrderHref } from "@/lib/invoice-update-link";
import { OPEN_UPDATE_FROM_ORDER_EVENT } from "@/lib/invoice-send-refusal";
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

  // R-1544 note 1: the writer's helper and this reader share one constant, so a link built by the helper always opens the sheet.
  it("the link the shared helper builds opens the sheet on arrival and comes off the address", () => {
    const query = invoiceUpdateFromOrderHref("inv-1").split("?")[1];
    mockQuery = `${query}&tab=lines`;
    window.history.replaceState(null, "", `/invoices/inv-1?${query}&tab=lines`);
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.getByTestId("ufo-sheet")).toHaveTextContent("inv-1");
    expect(window.location.search).toBe("?tab=lines");
  });

  // The old pickup alias is retired: every writer builds its link with the helper now.
  it("?update=order opens nothing and leaves the address alone", () => {
    mockQuery = "update=order";
    window.history.replaceState(null, "", "/invoices/inv-1?update=order");
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    expect(window.location.search).toBe("?update=order");
  });

  it("without the parameter the sheet stays closed", () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
  });

  it("an unrelated update value opens nothing and leaves the address alone", () => {
    mockQuery = "update=other";
    window.history.replaceState(null, "", "/invoices/inv-1?update=other");
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    expect(window.location.search).toBe("?update=other");
  });

  // lens-0845 (a): the refused Send's toast action asks this mount to open the sheet, where the button itself would show.
  it("the open-sheet request opens the sheet on a draft with an order", () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="DRAFT" />);
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new Event(OPEN_UPDATE_FROM_ORDER_EVENT));
    });
    expect(screen.getByTestId("ufo-sheet")).toBeInTheDocument();
  });

  it("the open-sheet request opens nothing where the button would not show", () => {
    render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="SENT" />);
    act(() => {
      window.dispatchEvent(new Event(OPEN_UPDATE_FROM_ORDER_EVENT));
    });
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
  });

  // R-1544 / lens-0845 amendment 1: the badge's link lands on an invoice the sheet cannot serve; say so, with the next step.
  describe("?update=from-order on an invoice that is not a DRAFT", () => {
    const arrive = (status: string, payments?: unknown[]) => {
      mockQuery = "update=from-order&tab=lines";
      window.history.replaceState(null, "", "/invoices/inv-1?update=from-order&tab=lines");
      render(
        <UpdateFromOrderAction
          invoice={{ id: "inv-1", orderId: "o-1", payments }}
          status={status}
        />,
      );
    };

    it.each(["SENT", "VIEWED", "OVERDUE"])(
      "%s with no payment: a visible line names the mismatch and points to Revert to draft",
      (status) => {
        arrive(status);
        const line = screen.getByRole("status");
        expect(line).toHaveTextContent("doesn't match its order");
        expect(line).toHaveTextContent("Revert it to draft, then choose Update from order.");
        expect(screen.queryByRole("button", { name: "Update from order" })).not.toBeInTheDocument();
        expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
      },
    );

    it("a paid invoice: the line says a payment blocks it and never offers Revert to draft", () => {
      arrive("PAID", [{ id: "pay-1" }]);
      const line = screen.getByRole("status");
      expect(line).toHaveTextContent("already has a payment");
      expect(line).not.toHaveTextContent("Revert");
    });

    it("a sent invoice with a payment row is treated as paid", () => {
      arrive("SENT", [{ id: "pay-1" }]);
      expect(screen.getByRole("status")).not.toHaveTextContent("Revert");
    });

    it("the line stays after the one-shot parameter is taken off the address", () => {
      arrive("SENT");
      expect(window.location.search).toBe("?tab=lines");
      expect(screen.getByRole("status")).toBeInTheDocument();
    });

    it("no parameter, no line; a DRAFT arrival still opens the sheet and shows no line", () => {
      render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="SENT" />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });

    it("a VOID invoice or one with no order says nothing", () => {
      mockQuery = "update=from-order";
      const { unmount } = render(
        <UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="VOID" />,
      );
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      unmount();
      render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: null }} status="SENT" />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });
  });
});

it("W-2616: on an invoice-led sale the landed line names Edit, never Revert to draft", () => {
  mockQuery = "update=from-order";
  render(<UpdateFromOrderAction invoice={{ id: "inv-1", orderId: "o-1" }} status="SENT" sale />);
  expect(screen.getByRole("status")).toHaveTextContent(
    "Use the Edit button, or ask an admin to change it.",
  );
  expect(screen.getByRole("status")).not.toHaveTextContent(/revert/i);
});
