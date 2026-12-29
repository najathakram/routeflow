import * as React from "react";
import { render, screen } from "@testing-library/react";
import { invoiceUpdateFromOrderHref } from "@/lib/invoice-update-link";
import { InvoicesNeedReviewBadge, newestDraftId } from "./InvoicesNeedReviewBadge";

/**
 * B1116: the office badge on the staff order header. Renders only when the server says the order's
 * invoices need review; the tooltip carries the reason and, when a driver's stop completion flagged
 * it, who and when. Nothing renders otherwise.
 */
const REASON = "This order's invoices don't match its lines.";

describe("InvoicesNeedReviewBadge", () => {
  it("renders the warning badge with the reason as its tooltip when flagged", () => {
    render(<InvoicesNeedReviewBadge review={{ flagged: true, reason: REASON }} />);
    const badge = screen.getByTestId("order-invoices-need-review-badge");
    expect(badge).toHaveTextContent("Invoices need review");
    expect(badge).toHaveAttribute("title", REASON);
    // the design-system warning tone, same Badge as the status pill beside it
    expect(badge.className).toContain("bg-warning-bg");
  });

  it("adds who flagged it at a stop and when to the tooltip", () => {
    render(
      <InvoicesNeedReviewBadge
        review={{
          flagged: true,
          reason: REASON,
          flaggedAtStop: { by: "Dana Driver", at: "2026-10-05T15:30:00.000Z" },
        }}
      />,
    );
    const title = screen.getByTestId("order-invoices-need-review-badge").getAttribute("title");
    expect(title).toContain(REASON);
    expect(title).toContain("Flagged at stop completion by Dana Driver");
  });

  it("still renders (reason-less tooltip falls back to a fixed line) when only flagged is sent", () => {
    render(<InvoicesNeedReviewBadge review={{ flagged: true }} />);
    expect(screen.getByTestId("order-invoices-need-review-badge")).toHaveAttribute(
      "title",
      expect.stringMatching(/review/i),
    );
  });

  it.each([
    ["flagged is false", { flagged: false }],
    ["the field is absent (buyer, driver or an older API)", undefined],
    ["the field is null", null],
  ])("renders nothing when %s", (_name, review) => {
    const { container } = render(<InvoicesNeedReviewBadge review={review as never} />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId("order-invoices-need-review-badge")).toBeNull();
    expect(screen.queryByText(/Invoices need review/i)).toBeNull();
  });
  it("B1659 PR-C2: offers Update from order on the order's single draft, a working link", () => {
    render(
      <InvoicesNeedReviewBadge review={{ flagged: true, reason: REASON }} draftInvoiceId="inv-1" />,
    );
    expect(screen.getByRole("link", { name: "Update from order" })).toHaveAttribute(
      "href",
      "/invoices/inv-1?update=from-order",
    );
  });

  it("B1659 PR-C2: no draft, no action (the badge alone, as before)", () => {
    render(<InvoicesNeedReviewBadge review={{ flagged: true, reason: REASON }} />);
    expect(screen.queryByRole("link", { name: "Update from order" })).not.toBeInTheDocument();
  });
});

/**
 * B1659 PR-C2b (SA chair ruling 12-04): with no live DRAFT, the server's "add the remaining items to the draft" reason
 * is wrong. A SENT or paid invoice gets its own fixed, staff-only words. A credit memo only covers items taken off; a
 * paid invoice is never offered a void (the payment moves first). A live DRAFT keeps today's wording.
 */
const SENT_WORDS =
  "This order's invoice has already been issued, so editing the order can't change it. Void the invoice and issue a new one, or make a credit memo for anything you take off.";
const PAID_WORDS =
  "This order's invoice already has a payment, so editing the order can't change it. Make a credit memo for anything you take off. To bill more, move the payment, then void the invoice and issue a new one.";
const flagged = { flagged: true, reason: REASON };

describe("InvoicesNeedReviewBadge, SENT and PAID invoices (B1659 PR-C2b)", () => {
  const title = () => screen.getByTestId("order-invoices-need-review-badge").getAttribute("title");

  it.each(["SENT", "VIEWED", "OVERDUE"])("%s with no draft: the sent words", (status) => {
    render(<InvoicesNeedReviewBadge review={flagged} invoices={[{ id: "i1", status }]} />);
    expect(title()).toBe(SENT_WORDS);
  });

  it.each(["PAID", "PARTIAL"])(
    "%s with no draft: the paid words, no void offered alone",
    (status) => {
      render(<InvoicesNeedReviewBadge review={flagged} invoices={[{ id: "i1", status }]} />);
      expect(title()).toBe(PAID_WORDS);
    },
  );

  it("any payment on a sent invoice counts as paid", () => {
    render(
      <InvoicesNeedReviewBadge
        review={flagged}
        invoices={[{ id: "i1", status: "SENT", payments: [{ id: "p1" }] }]}
      />,
    );
    expect(title()).toBe(PAID_WORDS);
  });

  it("a sent and a paid invoice together: the paid words win", () => {
    render(
      <InvoicesNeedReviewBadge
        review={flagged}
        invoices={[
          { id: "i1", status: "SENT" },
          { id: "i2", status: "PAID" },
        ]}
      />,
    );
    expect(title()).toBe(PAID_WORDS);
  });

  it("a live draft wins: today's server reason stays, whatever else is on the order", () => {
    render(
      <InvoicesNeedReviewBadge
        review={flagged}
        draftInvoiceId="i3"
        invoices={[
          { id: "i1", status: "PAID" },
          { id: "i3", status: "DRAFT" },
        ]}
      />,
    );
    expect(title()).toBe(REASON);
  });

  it("written off with a payment takes the paid words", () => {
    render(
      <InvoicesNeedReviewBadge
        review={flagged}
        invoices={[{ id: "i1", status: "WRITTEN_OFF", payments: [{ id: "p1" }] }]}
      />,
    );
    expect(title()).toBe(PAID_WORDS);
  });

  it("written off with no payment keeps today's server reason (it is neither sent nor paid)", () => {
    render(
      <InvoicesNeedReviewBadge review={flagged} invoices={[{ id: "i1", status: "WRITTEN_OFF" }]} />,
    );
    expect(title()).toBe(REASON);
  });

  it("a void invoice is ignored: no live invoice keeps today's server reason", () => {
    render(<InvoicesNeedReviewBadge review={flagged} invoices={[{ id: "i1", status: "VOID" }]} />);
    expect(title()).toBe(REASON);
  });

  it("the stop-completion line still follows the fixed words", () => {
    render(
      <InvoicesNeedReviewBadge
        review={{
          ...flagged,
          flaggedAtStop: { by: "Dana Driver", at: "2026-10-05T15:30:00.000Z" },
        }}
        invoices={[{ id: "i1", status: "SENT" }]}
      />,
    );
    expect(title()).toContain(SENT_WORDS);
    expect(title()).toContain("Flagged at stop completion by Dana Driver");
  });

  // R-1544 note 2: with several drafts the link goes to the newest, never to nothing.
  describe("newestDraftId", () => {
    const d = (id: string, invoiceNumber?: string, status = "DRAFT") => ({
      id,
      status,
      invoiceNumber,
    });
    it("is null with no live draft", () => {
      expect(newestDraftId([d("a", "INV-1", "SENT"), d("b", "INV-2", "VOID")])).toBeNull();
      expect(newestDraftId(undefined)).toBeNull();
    });
    it("is the one draft when there is one", () => {
      expect(newestDraftId([d("a", "INV-1", "SENT"), d("b", "INV-2")])).toBe("b");
    });
    it("picks the highest invoice number by number, not by text", () => {
      expect(newestDraftId([d("a", "INV-2026-9"), d("b", "INV-2026-10")])).toBe("b");
      expect(newestDraftId([d("b", "INV-2026-10"), d("a", "INV-2026-9")])).toBe("b");
    });
    it("falls back to the last listed draft when the numbers are missing", () => {
      expect(newestDraftId([d("a"), d("b")])).toBe("b");
    });
  });

  it("the badge's link is built with the shared helper", () => {
    render(
      <InvoicesNeedReviewBadge review={{ flagged: true, reason: REASON }} draftInvoiceId="inv-9" />,
    );
    expect(screen.getByRole("link", { name: "Update from order" })).toHaveAttribute(
      "href",
      invoiceUpdateFromOrderHref("inv-9"),
    );
  });
});
