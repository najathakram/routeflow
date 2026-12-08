import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, within } from "@/test-utils/render";
import NewInvoicePage from "./page";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? { id: "prod-1", name: "Gum", pricePerUnit: "5" }
          : url === "/settings"
            ? { taxRate: 0 }
            : {},
      }),
    ),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
const mockRevert = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
  useRevertInvoiceToDraft: () => ({ mutateAsync: mockRevert }),
}));
const mockSaleMutate = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockSaleMutate, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

async function openOtherCharge() {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(
    screen.getByRole("button", { name: /other charge \(a fee or correction with no order\)/i }),
  );
  return user;
}

function lineRow(): HTMLElement {
  let el: HTMLElement | null = screen.getByLabelText("Unit price");
  while (el && !el.className.toString().includes("grid-cols")) el = el.parentElement;
  if (!el) throw new Error("no grid row found above the Unit price input");
  return el;
}
const cls = (el: Element) => el.className.toString().split(/\s+/);

async function lineAfterScan(basis: RegExp) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(screen.getByRole("button", { name: basis }));
  if (/new sale/i.test(basis.source)) {
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
  }
  await act(async () => {
    capturedOnScan!("012345678905");
  });
  await screen.findByDisplayValue("Gum");
}

describe("W-1870 r2 row layout: Amount column, qty cell, trash", () => {
  beforeEach(() => jest.clearAllMocks());

  it("the header has an Amount column and the line total sits in the row's Amount cell, right-aligned at 14 px", async () => {
    await lineAfterScan(/other charge/i);
    expect(screen.getByText("Item details").parentElement).toHaveTextContent("Amount");
    const amount = within(lineRow()).getByTestId("line-total-amount");
    expect(amount.textContent).toBe("$5.00");
    expect(cls(amount)).toEqual(expect.arrayContaining(["text-right", "text-sm"]));
    expect(within(lineRow()).queryByText(/^= \$/)).toBeNull();
  });

  it("the Qty cell is a block at md, not md:contents, so later cells keep their columns", async () => {
    await lineAfterScan(/other charge/i);
    const cell = lineRow().querySelector("[data-qty-cell]")!;
    expect(cls(cell)).not.toContain("md:contents");
    expect(cls(cell)).toContain("md:block");
  });

  it("the trash is the last cell of the row, navy/60, and the row aligns to the top at md", async () => {
    await lineAfterScan(/other charge/i);
    const row = lineRow();
    const trash = within(row).getByTitle("Remove item");
    expect(cls(trash)).toContain("text-navy/60");
    expect(row.querySelector("[data-testid=line-total-amount]")!.nextElementSibling).toBe(trash);
    expect(cls(row)).toContain("md:items-start");
    expect(cls(row)).not.toContain("md:items-center");
  });

  it("Rate is at least 160 px wide on Other charge and on a sale", async () => {
    await lineAfterScan(/other charge/i);
    expect(cls(lineRow()).join(" ")).toMatch(/md:grid-cols-\[1fr_70px_160px_/);
  });

  it("a sale row carries no empty C-7 slots: item, qty, rate, amount, trash", async () => {
    await lineAfterScan(/new sale/i);
    expect(cls(lineRow())).toContain("md:grid-cols-[1fr_70px_160px_100px_32px]");
    const header = screen.getByText("Item details").parentElement!;
    expect(cls(header)).toContain("md:grid-cols-[1fr_70px_160px_100px_32px]");
    expect(header.children).toHaveLength(5);
    expect(screen.queryByLabelText("Line discount")).toBeNull();
  });
});
