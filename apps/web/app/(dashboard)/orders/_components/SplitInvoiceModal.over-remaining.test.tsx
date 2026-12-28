import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { toSplitInvoiceLine } from "@/lib/split-invoice-line";
import { SplitInvoiceModal } from "./SplitInvoiceModal";

// SA-1066 F04: typing more than is left snapped the box back to the remaining quantity without a word.
// The clamp stays; the box now says how much is left.
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreatePartialInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
}));

function openModal(item: Record<string, unknown>) {
  renderWithProviders(
    <SplitInvoiceModal
      isOpen
      onClose={jest.fn()}
      orderId="ord-1"
      orderNumber="ORD-1"
      items={[
        toSplitInvoiceLine(
          { id: "li-1", invoicedQty: 0, product: { unit: "case" }, ...item } as any,
          "Chips",
        ),
      ]}
    />,
  );
}
function renderModal(item: Record<string, unknown>) {
  openModal(item);
  return screen.getByRole("spinbutton") as HTMLInputElement;
}

describe("SplitInvoiceModal: a quantity above what is left (F04)", () => {
  it("typing 5 with 1 left keeps the clamp at 1 and says 'Only 1 case left to invoice'", () => {
    const box = renderModal({ qty: 1, unitPrice: 18, subtotal: 18 });
    fireEvent.change(box, { target: { value: "5" } });
    expect(box.value).toBe("1");
    expect(screen.getByText("Only 1 case left to invoice")).toBeInTheDocument();
  });

  it("names the plural unit when more than one is left", () => {
    const box = renderModal({ qty: 3, unitPrice: 18, subtotal: 54 });
    fireEvent.change(box, { target: { value: "9" } });
    expect(box.value).toBe("3");
    expect(screen.getByText("Only 3 cases left to invoice")).toBeInTheDocument();
  });

  // W-3435: 4 are on the order and on no invoice, but 2 of them never arrived
  it("offers only what the server would bill", () => {
    const box = renderModal({ qty: 12, invoicedQty: 8, toBill: 2, unitPrice: 10, subtotal: 120 });
    expect(box.value).toBe("2");
    fireEvent.change(box, { target: { value: "9" } });
    expect(box.value).toBe("2");
    expect(screen.getByText("Only 2 cases left to invoice")).toBeInTheDocument();
  });

  it("nothing the server would bill: the window says so", () => {
    openModal({ qty: 10, invoicedQty: 8, toBill: 0, unitPrice: 10, subtotal: 100 });
    expect(screen.queryByRole("spinbutton")).toBeNull();
    expect(
      screen.getByText("All items on this order have already been invoiced."),
    ).toBeInTheDocument();
  });

  it("a quantity within what is left shows no message, and a valid one after an over clears it", () => {
    const box = renderModal({ qty: 3, unitPrice: 18, subtotal: 54 });
    fireEvent.change(box, { target: { value: "2" } });
    expect(screen.queryByText(/left to invoice/)).toBeNull();
    fireEvent.change(box, { target: { value: "9" } });
    expect(screen.getByText(/left to invoice/)).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "2" } });
    expect(screen.queryByText(/left to invoice/)).toBeNull();
  });

  it("the message is tied to its box", () => {
    const box = renderModal({ qty: 1, unitPrice: 18, subtotal: 18 });
    fireEvent.change(box, { target: { value: "5" } });
    const id = box.getAttribute("aria-describedby");
    expect(id).toBeTruthy();
    expect(document.getElementById(id!)).toHaveTextContent("Only 1 case left to invoice");
  });

  // jsdom has no layout: iOS zooms a field under 16px, so the class is the contract (16px below sm, 14px from sm up)
  it("the quantity box is 16px on a phone and 14px from sm up", () => {
    const box = renderModal({ qty: 1, unitPrice: 18, subtotal: 18 });
    expect(box.className).toMatch(/(^|\s)text-base(\s|$)/);
    expect(box.className).toMatch(/sm:text-sm/);
    expect(box.className).not.toMatch(/(^|\s)text-sm(\s|$)/);
  });
});
