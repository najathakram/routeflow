import { render, screen } from "@testing-library/react";
import type { InvoiceAccountRow } from "@routeflow/types";
import { InvoiceAccountRows } from "./InvoiceAccountRows";

// IF-4b: the server's account-mode rows print as given. The screen never adds, nets or relabels (L-119).
const ROWS: InvoiceAccountRow[] = [
  {
    kind: "heading",
    label: "Customer account balance as of Nov 21, 2026, 4:46 PM CST",
    amount: null,
  },
  { kind: "others", label: "Other unpaid invoices", amount: 85 },
  { kind: "thisInvoice", label: "This invoice", amount: 50 },
  { kind: "openBalance", label: "Open balance", amount: 135 },
  { kind: "creditAvailable", label: "Credit available", amount: 20 },
  { kind: "afterCredit", label: "Balance after credit", amount: 115 },
];

describe("InvoiceAccountRows: account mode rows", () => {
  it("prints each row's label and the server's figure, in the server's order", () => {
    render(<InvoiceAccountRows rows={ROWS} />);
    const block = screen.getByTestId("invoice-account-block");
    expect(block.textContent).toContain("Credit available");
    expect(block.textContent).toContain("$20.00");
    expect(block.textContent).toContain("Balance after credit");
    expect(block.textContent).toContain("$115.00");
    const labels = Array.from(block.querySelectorAll("span:first-child, p")).map(
      (n) => n.textContent,
    );
    expect(labels.indexOf("Credit available")).toBeGreaterThan(labels.indexOf("Open balance"));
    expect(block.textContent).not.toMatch(/previous balance/i);
  });
});
