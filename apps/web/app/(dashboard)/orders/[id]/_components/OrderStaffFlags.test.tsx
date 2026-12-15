import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { invoiceUpdateFromOrderHref } from "@/lib/invoice-update-link";
import { lineShortSentence, OrderStaffFlags } from "./OrderStaffFlags";

/**
 * SA-1026 A: the staff order header's flags in one place: "Invoices need review" (B1116) and "To collect". The server sends
 * both fields to staff only; with neither, nothing renders.
 */
describe("OrderStaffFlags", () => {
  it("a To collect order shows the chip", () => {
    render(<OrderStaffFlags order={{ toCollect: "TO_COLLECT" }} />);
    expect(screen.getByTestId("to-collect-chip")).toHaveTextContent("To collect");
  });

  it("keeps the invoices-need-review badge beside it", () => {
    render(
      <OrderStaffFlags
        order={{ toCollect: "TO_COLLECT", invoicesNeedReview: { flagged: true } }}
      />,
    );
    expect(screen.getByTestId("order-invoices-need-review-badge")).toBeInTheDocument();
    expect(screen.getByTestId("to-collect-chip")).toBeInTheDocument();
  });

  it("NONE, absent and an unflagged order show nothing", () => {
    const { container, rerender } = render(<OrderStaffFlags order={{ toCollect: "NONE" }} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<OrderStaffFlags order={{}} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<OrderStaffFlags order={{ invoicesNeedReview: { flagged: false } }} />);
    expect(container).toBeEmptyDOMElement();
  });

  /**
   * lens-0815 (web items 3 and 4): the flag's sentence is visible text on its own row, never only in the hover title. kind
   * LINE_SHORT says how much of what was delivered is on an invoice, from the lines the page already holds; the action is the
   * real control: update the newest open draft, else split. A missing kind (an older server) reads as REVIEW.
   */
  describe("the visible flag line (lens-0815)", () => {
    const line = (id: string, name: string, delivered: number, invoiced: number) => ({
      id,
      name,
      qty: delivered,
      deliveredQty: delivered,
      invoicedQty: invoiced,
    });
    const flagged = (kind?: "LINE_SHORT" | "REVIEW") => ({
      flagged: true,
      reason: "Part of what was delivered on this order isn't on an invoice yet.",
      ...(kind ? { kind } : {}),
    });
    const status = () => screen.getByTestId("order-invoices-review-line");

    it("(i) LINE_SHORT, one short line, an open draft: the number sentence and the update link, nothing only in title", () => {
      render(
        <OrderStaffFlags
          order={{
            invoicesNeedReview: flagged("LINE_SHORT"),
            lineItems: [line("l1", "Eggs", 10, 6), line("l2", "Milk", 4, 4)],
            invoices: [{ id: "inv-3", status: "DRAFT" }],
          }}
        />,
      );
      expect(status()).toHaveAttribute("role", "status");
      expect(status()).toHaveTextContent("6 of 10 Eggs delivered are on an invoice.");
      expect(status()).toHaveTextContent("Update the invoice from the order.");
      const links = screen.getAllByRole("link", { name: "Update from order" });
      expect(links).toHaveLength(1); // the line owns the control; the badge adds no second one
      expect(links[0]).toHaveAttribute("href", invoiceUpdateFromOrderHref("inv-3"));
    });

    it("(ii) LINE_SHORT, no draft, the viewer can split: the Split button opens the split modal", () => {
      const onSplit = jest.fn();
      render(
        <OrderStaffFlags
          order={{
            invoicesNeedReview: flagged("LINE_SHORT"),
            lineItems: [line("l1", "Eggs", 10, 6)],
            invoices: [{ id: "inv-1", status: "SENT" }],
          }}
          onSplit={onSplit}
        />,
      );
      expect(status()).toHaveTextContent("Bill the rest with Split into invoice.");
      fireEvent.click(screen.getByRole("button", { name: "Split into invoice…" }));
      expect(onSplit).toHaveBeenCalledWith(true);
      expect(screen.queryByRole("link", { name: "Update from order" })).toBeNull();
    });

    it("LINE_SHORT, no draft and no way to split: the sentence alone", () => {
      render(
        <OrderStaffFlags
          order={{
            invoicesNeedReview: flagged("LINE_SHORT"),
            lineItems: [line("l1", "Eggs", 10, 6)],
          }}
        />,
      );
      expect(status()).toHaveTextContent("6 of 10 Eggs delivered are on an invoice.");
      expect(screen.queryByRole("button", { name: "Split into invoice…" })).toBeNull();
      expect(screen.queryByRole("link")).toBeNull();
    });

    it("(iii) LINE_SHORT, four short lines: three names, then 'and 1 more'", () => {
      render(
        <OrderStaffFlags
          order={{
            invoicesNeedReview: flagged("LINE_SHORT"),
            lineItems: [
              line("l1", "Eggs", 10, 6),
              line("l2", "Milk", 4, 1),
              line("l3", "Flour", 8, 0),
              line("l4", "Salt", 2, 1),
            ],
          }}
        />,
      );
      expect(status()).toHaveTextContent(
        "Some delivered items aren't fully on an invoice: Eggs (6 of 10), Milk (1 of 4), Flour (0 of 8), and 1 more.",
      );
    });

    it("LINE_SHORT beats the sent-invoice words; none short on this copy falls back to the server's sentence", () => {
      const { rerender } = render(
        <OrderStaffFlags
          order={{
            invoicesNeedReview: flagged("LINE_SHORT"),
            lineItems: [line("l1", "Eggs", 10, 6)],
            invoices: [{ id: "inv-1", status: "SENT" }],
          }}
        />,
      );
      expect(status()).not.toHaveTextContent(/already been sent/);
      rerender(
        <OrderStaffFlags
          order={{
            invoicesNeedReview: flagged("LINE_SHORT"),
            lineItems: [line("l1", "Eggs", 10, 10)],
          }}
        />,
      );
      expect(status()).toHaveTextContent(
        "Part of what was delivered on this order isn't on an invoice yet.",
      );
    });

    it.each([
      ["(iv) kind REVIEW", "REVIEW" as const],
      ["(v) kind missing (an older server)", undefined],
    ])("%s: the server's reason is visible text, with the flag time muted after it", (_n, kind) => {
      render(
        <OrderStaffFlags
          order={{
            invoicesNeedReview: {
              flagged: true,
              reason: "A line on this invoice points at nothing on the order.",
              ...(kind ? { kind } : {}),
              flaggedAtStop: { by: "Dana Driver", at: "2026-12-04T10:00:00.000Z" },
            } as never,
          }}
        />,
      );
      expect(status()).toHaveTextContent("A line on this invoice points at nothing on the order.");
      expect(status()).toHaveTextContent("Flagged at stop completion by Dana Driver");
    });

    const cut = { id: "a", name: "Acme Widget B1", qty: 23, deliveredQty: 160, invoicedQty: 23 };
    const render2 = (o: Record<string, unknown>) =>
      render(<OrderStaffFlags order={{ invoicesNeedReview: { flagged: false }, ...o }} />);

    it("W-2142: a delivered order cut below handed-over qty shows the non-blocking line", () => {
      render(
        <OrderStaffFlags
          order={{
            status: "DELIVERED",
            invoicesNeedReview: { flagged: false },
            invoices: [{ id: "d1", status: "DRAFT" }],
            lineItems: [cut],
          }}
          onSplit={() => undefined}
        />,
      );
      expect(screen.getByTestId("order-delivered-not-billed-line")).toHaveTextContent(
        "137 Acme Widget B1 handed over, not billed",
      );
      expect(screen.queryByRole("link", { name: "Update from order" })).toBeNull();
      expect(screen.queryByTestId("order-invoices-review-line")).toBeNull();
    });

    it("W-2142: not DELIVERED, billed below qty, nothing over, or no staff field: no medium line", () => {
      const { container, rerender } = render2({ status: "OUT_FOR_DELIVERY", lineItems: [cut] });
      expect(container).toBeEmptyDOMElement();
      rerender(
        <OrderStaffFlags
          order={{
            status: "DELIVERED",
            invoicesNeedReview: { flagged: false },
            lineItems: [{ ...cut, invoicedQty: 20 }],
          }}
        />,
      );
      expect(container).toBeEmptyDOMElement();
      rerender(
        <OrderStaffFlags
          order={{
            status: "DELIVERED",
            invoicesNeedReview: { flagged: false },
            lineItems: [{ id: "b", name: "x", qty: 10, deliveredQty: 10, invoicedQty: 10 }],
          }}
        />,
      );
      expect(container).toBeEmptyDOMElement();
      rerender(<OrderStaffFlags order={{ status: "DELIVERED", lineItems: [cut] }} />);
      expect(container).toBeEmptyDOMElement();
    });

    it("W-2142: lineShortSentence names only the real short line, not a cut line", () => {
      expect(
        lineShortSentence([
          cut,
          { id: "r", name: "Acme Real Short", qty: 10, deliveredQty: 10, invoicedQty: 7 },
        ]),
      ).toBe("7 of 10 Acme Real Short delivered are on an invoice.");
    });

    it("a flag that is off shows no line", () => {
      render(<OrderStaffFlags order={{ invoicesNeedReview: { flagged: false } }} />);
      expect(screen.queryByTestId("order-invoices-review-line")).toBeNull();
    });
  });
});
