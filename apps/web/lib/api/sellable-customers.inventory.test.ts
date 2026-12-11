import { readFileSync } from "fs";
import { join } from "path";

// Closed list: every picker that STARTS a sale. A sixth one is added here in the PR that creates it (W-1908).
// One exception: invoices/new/_components/ExistingOrderInvoiceFlow.tsx bills delivered orders that already exist, starts no
// sale, and passes scope="all" so an inactive customer's delivered order stays billable.
const D = join(__dirname, "..", "..", "app", "(dashboard)");
const PICKERS = [
  "orders/_components/CreateOrderModal.tsx",
  "orders/_components/CounterSaleScreen.tsx",
  "invoices/new/_components/CustomerSearch.tsx",
  "invoices/recurring/_components/RecurringInvoiceForm.tsx",
  "estimates/EstimateFormModal.tsx",
];

describe("W-1908: every sale-starting picker uses useSellableCustomers", () => {
  it.each(PICKERS)("%s", (file) => {
    const src = readFileSync(join(D, file), "utf8");
    expect(src).toMatch(
      /^import\s*\{[^}]*\buseSellableCustomers\b[^}]*\}\s*from\s*"@\/lib\/api\/sellable-customers"/m,
    );
    expect(src).not.toMatch(/\buseCustomers\(/);
  });

  it("the existing-orders billing flow lists every customer", () => {
    const src = readFileSync(
      join(D, "invoices/new/_components/ExistingOrderInvoiceFlow.tsx"),
      "utf8",
    );
    expect(src).toMatch(/<CustomerSearch[^>]*scope="all"/);
  });

  // W-1909: the change-customer dialog picks a customer to bill an existing invoice to; an inactive one cannot be billed.
  it("components/invoices/ChangeCustomerDialog.tsx", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "components", "invoices", "ChangeCustomerDialog.tsx"),
      "utf8",
    );
    expect(src).toMatch(
      /^import\s*\{[^}]*\buseSellableCustomers\b[^}]*\}\s*from\s*"@\/lib\/api\/sellable-customers"/m,
    );
    expect(src).not.toMatch(/\buseCustomers\(/);
  });
});
