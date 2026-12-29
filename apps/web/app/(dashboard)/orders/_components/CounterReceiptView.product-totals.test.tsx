import { render, screen, within } from "@testing-library/react";
import { buildCounterReceipt, receiptModelFromOrder } from "@/lib/counter-receipt";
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
    expect(block).toHaveTextContent("Acme Pod25 pcs2 boxes · 5 pcs", { normalizeWhitespace: true });
  });

  it("lets a long list of units wrap between units, so the name keeps its width", () => {
    const headline = "2 boxes · 12 display cases · 12.5 kg · 5 pcs";
    render(
      <CounterReceiptView
        model={model([{ key: "f", name: "Acme Pod", lines: 4, headline, detail: null }])}
      />,
    );
    const units = within(screen.getByTestId("receipt-product-totals")).getByText(/display/);
    expect(units).toHaveClass("max-w-[65%]");
    expect(units).not.toHaveClass("whitespace-nowrap");
    expect(units.textContent).toBe(
      "2\u00a0boxes · 12\u00a0display\u00a0cases · 12.5\u00a0kg · 5\u00a0pcs",
    );
  });

  it("a reprint adds up a confirmed line, and prints no list when a row has no total or the place is off", () => {
    const flavor = (name: string, qty: number) => ({
      id: name,
      productId: name,
      product: { id: name, name, parentProductId: null, unit: "each", unitsPerBox: null },
      qty,
      unitPrice: 1,
    });
    const pods = [flavor("ACME POD 30K 5-CT - MINT", 10), flavor("ACME POD 30K 5-CT - MANGO", 15)];
    const products = pods.map((p) => p.product.name);
    const line = [{ name: "Acme Pod 30K", products }];
    const reprint = (lineItems: typeof pods, picked: typeof line | null = line) =>
      receiptModelFromOrder({
        order: { orderNumber: "ORD-1", total: 25, lineItems },
        sale: {
          invoiceId: "i",
          invoiceNumber: "INV-1",
          paid: 25,
          balanceDue: 0,
          methods: [],
          createdAt: "2026-10-07T15:00:00Z",
        },
        profile: null,
        picked,
      });
    render(<CounterReceiptView model={reprint(pods)} />);
    expect(screen.getByTestId("receipt-product-totals")).toHaveTextContent("Acme Pod 30K25 pcs");
    expect(reprint(pods, null).productTotals ?? []).toEqual([]);
    const bare = { ...flavor("ACME BAR", 3), unitsPerBox: 10 };
    expect(reprint([...pods, bare]).productTotals ?? []).toEqual([]);
  });

  it("prints nothing extra when the server sent none", () => {
    render(<CounterReceiptView model={model()} />);
    expect(screen.queryByTestId("receipt-product-totals")).not.toBeInTheDocument();
  });
});
