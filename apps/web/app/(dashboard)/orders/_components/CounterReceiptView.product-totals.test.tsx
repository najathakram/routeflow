import { render, screen, within } from "@testing-library/react";
import { buildCounterReceipt } from "@/lib/counter-receipt";
import { CounterReceiptView } from "./CounterReceiptView";

const model = (
  productTotals?: Parameters<typeof buildCounterReceipt>[0]["receipt"]["productTotals"],
) =>
  buildCounterReceipt({
    receipt: {
      orderId: "o",
      orderNumber: "ORD-1",
      invoiceId: "i",
      invoiceNumber: "INV-1",
      total: 20,
      paid: 20,
      balanceDue: 0,
      paymentRecorded: true,
      ...(productTotals ? { productTotals } : {}),
    },
    lines: [],
    enteredTender: null,
    profile: null,
    now: new Date("2026-10-07T15:00:00Z"),
  });

describe("CounterReceiptView: Total by product (W-2719)", () => {
  it("prints the server's rows on the paper", () => {
    render(
      <CounterReceiptView
        model={model([
          { key: "f", name: "Acme Pod", lines: 2, headline: "25 pcs", detail: "2 boxes · 5 pcs" },
        ])}
      />,
    );
    const block = screen.getByTestId("receipt-product-totals");
    expect(block).not.toHaveClass("print:hidden");
    expect(within(block).getByRole("heading", { name: "Total by product" })).toBeInTheDocument();
    expect(block).toHaveTextContent("Acme Pod25 pcs2 boxes · 5 pcs");
  });

  it("prints nothing extra when the server sent none", () => {
    render(<CounterReceiptView model={model()} />);
    expect(screen.queryByTestId("receipt-product-totals")).not.toBeInTheDocument();
  });
});
