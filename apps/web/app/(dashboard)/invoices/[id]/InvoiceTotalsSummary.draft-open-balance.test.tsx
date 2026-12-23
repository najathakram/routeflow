import { renderWithProviders, screen } from "@/test-utils/render";
import { InvoiceTotalsSummary } from "./InvoiceTotalsSummary";

/** W-2859: on a draft's page the open balance already counts this invoice, and says so. No amount moves. */
const summary = (isDraft: boolean, kind: "openBalance" | "openBalanceOn", label: string) => (
  <InvoiceTotalsSummary
    subtotal={10}
    discount={0}
    taxAmount={0}
    shippingFee={0}
    amountPaid={0}
    creditApplied={0}
    advanceApplied={0}
    balanceDue={10}
    isDraft={isDraft}
    accountBlock={[{ kind, label, amount: 79 }]}
  />
);

describe("InvoiceTotalsSummary: a draft's open balance (W-2859)", () => {
  it.each([
    ["openBalance", "Open balance"],
    ["openBalanceOn", "Open balance on Oct 2, 2026"],
  ] as const)("%s reads as counting this invoice", (kind, label) => {
    renderWithProviders(summary(true, kind, label));
    expect(screen.getByText("Open balance with this invoice")).toBeInTheDocument();
    expect(screen.queryByText(label)).not.toBeInTheDocument();
    expect(screen.getByText("$79.00")).toBeInTheDocument();
  });

  it("an issued invoice keeps the server's words", () => {
    renderWithProviders(summary(false, "openBalance", "Open balance"));
    expect(screen.getByText("Open balance")).toBeInTheDocument();
  });
});
