import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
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

describe("W-1870 r2 F16: a minus in Qty never lands", () => {
  beforeEach(() => jest.clearAllMocks());

  it("typing -3 shows the note, and the quantity never becomes 3", async () => {
    const user = await openOtherCharge();
    const qty = screen.getByLabelText("Qty") as HTMLInputElement;
    await user.clear(qty);
    await user.type(qty, "-3");
    expect(screen.getByText(/quantity can't be negative/i)).toBeInTheDocument();
    expect(screen.getByText(/use a return or credit note/i)).toBeInTheDocument();
    expect(qty.value).not.toMatch(/3/);
  });

  it("after Backspace a deliberate positive number is accepted and the note goes", async () => {
    const user = await openOtherCharge();
    const qty = screen.getByLabelText("Qty") as HTMLInputElement;
    await user.clear(qty);
    await user.type(qty, "-3");
    await user.keyboard("{Backspace}");
    await user.type(qty, "4");
    expect(qty.value).toMatch(/^4/);
    expect(screen.queryByText(/quantity can't be negative/i)).not.toBeInTheDocument();
  });
});

describe("W-1870 PR-10: the negative-qty note is one short line, the rest on hover and for screen readers", () => {
  it("shows one short sentence; the full guidance is the title and stays in the alert's text", async () => {
    const user = await openOtherCharge();
    await user.type(screen.getByLabelText("Qty") as HTMLInputElement, "-");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("title", expect.stringContaining("credit note"));
    const visible = alert.querySelector("span:not(.sr-only)")!;
    expect(visible.textContent).toBe("Quantity can't be negative.");
    expect(alert.querySelector(".sr-only")!.textContent).toContain("Press Backspace");
  });
});

describe("W-1870 r2 F16 round 2: the lock releases on blur and the note says how to fix it", () => {
  beforeEach(() => jest.clearAllMocks());

  it("the note names Backspace and the return or credit note route", async () => {
    const user = await openOtherCharge();
    const qty = screen.getByLabelText("Qty") as HTMLInputElement;
    await user.type(qty, "-");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Quantity can't be negative. Press Backspace to change it. To take items back, use a return or credit note.",
    );
  });

  it("a mouse round-trip (click away, click back) leaves the field editable and the note gone", async () => {
    const user = await openOtherCharge();
    const qty = screen.getByLabelText("Qty") as HTMLInputElement;
    await user.clear(qty);
    await user.type(qty, "-");
    expect(qty).toHaveAttribute("readonly");
    await user.click(screen.getByLabelText("Unit price"));
    expect(qty).not.toHaveAttribute("readonly");
    expect(screen.queryByText(/quantity can't be negative/i)).not.toBeInTheDocument();
    await user.click(qty);
    await user.keyboard("4");
    expect(qty.value).toMatch(/4/);
  });
});
