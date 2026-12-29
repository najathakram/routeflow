import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * W-1752: the line "Tax %" field takes a PERCENT (8.25) like every other tax entry in the product and converts to
 * the stored fraction (0.0825) through @routeflow/pricing. It used to read a fraction behind a percent label and
 * clamp silently at max=1, so a typed 8.25 became taxRate 1 (100%, a $24.00 line taxed $24.00).
 */

let mockInvoice: Record<string, unknown> | undefined;
const updateMutate = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const draft = (items: unknown[]) => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items,
});
const widget = (extra: Record<string, unknown> = {}) => ({
  id: "li-1",
  description: "Widget",
  qty: 2,
  unitPrice: 12,
  taxRate: 0,
  discount: 0,
  ...extra,
});
const row = (label: string): HTMLElement => {
  const el = screen.getAllByText(label).find((n) => n.tagName === "DT");
  if (!el) throw new Error(`no summary row "${label}"`);
  return el.parentElement as HTMLElement;
};
const sentRate = () => updateMutate.mock.calls[0][0].items[0].taxRate;

beforeEach(() => {
  jest.clearAllMocks();
});

describe("invoice edit — the line Tax % field takes a percent (W-1752)", () => {
  it("typing 8.25 sends taxRate 0.0825 and a $24.00 line totals 25.98", async () => {
    mockInvoice = draft([widget()]);
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Tax %"));
    await user.type(screen.getByLabelText("Tax %"), "8.25");
    expect(row("Total")).toHaveTextContent("$25.98");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(sentRate()).toBe(0.0825);
  });

  it("typing 825 shows the range sentence and never sends taxRate 1", async () => {
    mockInvoice = draft([widget()]);
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Tax %"));
    await user.type(screen.getByLabelText("Tax %"), "825");
    expect(screen.getByText("Tax can't be more than 100%.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("an untouched 0.070625 line PATCHes 0.070625 (guard)", async () => {
    mockInvoice = draft([widget({ taxRate: 0.070625 })]);
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByLabelText("Tax %")).toHaveValue("7.0625");
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(sentRate()).toBe(0.070625);
  });

  it("the NSF line stays disabled at 0 (guard)", () => {
    mockInvoice = draft([widget({ description: "NSF fee", systemKind: "NSF_FEE" })]);
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByLabelText("Tax rate (this line is never taxed)")).toBeDisabled();
  });

  it("0.0825 shows the under-1% hint and still saves", async () => {
    mockInvoice = draft([widget()]);
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Tax %"));
    await user.type(screen.getByLabelText("Tax %"), "0.0825");
    expect(screen.getByText(/That's 0\.0825%\. For 8\.25%, type 8\.25\./)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(sentRate()).toBe(0.000825);
  });

  it("a refused Review focuses the out-of-range Tax % field", async () => {
    mockInvoice = draft([widget()]);
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Tax %"));
    await user.type(screen.getByLabelText("Tax %"), "825");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByLabelText("Tax %")).toHaveFocus();
  });

  it("a refused Review leaves the caret at the start of the out-of-range Tax % value", async () => {
    mockInvoice = draft([widget()]);
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Tax %"));
    await user.type(screen.getByLabelText("Tax %"), "825");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    const field = screen.getByLabelText("Tax %") as HTMLInputElement;
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 0]);
  });
});
