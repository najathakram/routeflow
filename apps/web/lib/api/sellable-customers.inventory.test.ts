import { readFileSync } from "fs";
import { join } from "path";

// Closed list: every picker that STARTS a sale. A sixth one is added here in the PR that creates it (W-1908).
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
      /import\s*\{[^}]*\buseSellableCustomers\b[^}]*\}\s*from\s*"@\/lib\/api\/sellable-customers"/,
    );
    expect(src).not.toMatch(/\buseCustomers\(/);
  });
});
