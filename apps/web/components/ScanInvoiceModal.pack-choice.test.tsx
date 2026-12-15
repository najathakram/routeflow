import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

let mockProducts: { data: any[]; isLoading: boolean; isError: boolean };
const mockScan = jest.fn();

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OWNER" } }) }));
jest.mock("@/lib/api/invoice-scan", () => ({
  ...jest.requireActual("@/lib/api/invoice-scan"),
  scanInvoice: (...a: unknown[]) => mockScan(...a),
}));
jest.mock("@/lib/api/inventory", () => ({ useSuppliers: () => ({ data: undefined }) }));
jest.mock("@/lib/api/finance", () => ({
  useExpenseCategories: () => ({ data: [] }),
  useCreateExpense: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useCreateVendorBill: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useReceiveVendorBill: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useSaveProductMapping: () => ({ mutate: jest.fn() }),
  useCheckVendorBillDuplicate: () => ({ mutateAsync: jest.fn(async () => ({})), isPending: false }),
}));
jest.mock("@/lib/api/products", () => ({ useProductsByIds: () => mockProducts }));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (url: string) => ({
      data:
        url === "/products/p1"
          ? {
              id: "p1",
              name: "Acme Cola",
              variants: [{ id: "p2", name: "Acme Lime", variantName: "Lime" }],
            }
          : {},
    })),
  },
}));
jest.mock("@/lib/scan-invoice-tenant-dates", () => ({ useFillTenantDates: () => undefined }));
jest.mock("./SupplierSelect", () => ({ SupplierSelect: () => null }));
jest.mock("./SearchableProductPicker", () => ({ SearchableProductPicker: () => null }));
jest.mock("./ProductCreateModal", () => ({ ProductCreateModal: () => null }));
jest.mock("@/components/PdfPreview", () => ({
  PDF_PREVIEW_UNAVAILABLE: "x",
  PdfPreview: () => null,
}));

import { ScanInvoiceModal } from "./ScanInvoiceModal";

const boxed = [
  { id: "p1", unitsPerBox: 24 },
  { id: "p2", unitsPerBox: 24 },
];

async function openReview() {
  mockScan.mockResolvedValue({
    supplier: null,
    invoiceNumber: "A-1",
    invoiceDate: null,
    expenseDescription: null,
    expenseCategory: null,
    subtotal: null,
    tax: null,
    total: null,
    notes: null,
    items: [
      {
        extractedName: "Acme Cola 24pk",
        qty: 5,
        unitCost: 3.1,
        lineTotal: 15.5,
        matchedProductId: "p1",
        matchedProductName: "Acme Cola",
        confidence: "high",
      },
    ],
  });
  const { container } = render(<ScanInvoiceModal open onClose={jest.fn()} />);
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, {
    target: { files: [new File(["x"], "inv.png", { type: "image/png" })] },
  });
  await screen.findByText(/Acme Cola 24pk/);
}

const createButton = () =>
  screen.getAllByRole("button").find((b) => /^\s*Create/.test(b.textContent ?? "")) as HTMLElement;

beforeAll(() => {
  (URL as any).createObjectURL = jest.fn(() => "blob:x");
  (URL as any).revokeObjectURL = jest.fn();
});

describe("ScanInvoiceModal pack choice (W-2149)", () => {
  it("Create is disabled with 'N lines need Boxes or Pieces' until tapped; a tap leaves the typed cost", async () => {
    mockProducts = { data: boxed, isLoading: false, isError: false };
    await openReview();
    expect(createButton()).toBeDisabled();
    expect(screen.getByText(/1 line needs Boxes or\s+Pieces/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Boxes" }));
    expect(createButton()).not.toBeDisabled();
    expect(screen.queryByText(/line needs Boxes/)).toBeNull();
    expect(screen.getByDisplayValue("3.1")).toBeTruthy();
    expect(screen.getByDisplayValue("5")).toBeTruthy();
  });

  it("a case size of 1 is refused with a visible message", async () => {
    mockProducts = { data: boxed, isLoading: false, isError: false };
    await openReview();
    fireEvent.change(screen.getByDisplayValue("24"), { target: { value: "1" } });
    expect(screen.getByText("Units per case must be 2 or more")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Boxes" }));
    expect(createButton()).toBeDisabled();
  });

  it("while the products load, a linked line is undecided and Create is off", async () => {
    mockProducts = { data: [], isLoading: true, isError: false };
    await openReview();
    expect(createButton()).toBeDisabled();
    expect(screen.getByText(/1 line needs Boxes or\s+Pieces/)).toBeTruthy();
  });

  it("when the products fail to load, Create is off and the footer says why", async () => {
    mockProducts = { data: [], isLoading: false, isError: true };
    await openReview();
    expect(createButton()).toBeDisabled();
    expect(screen.getByText("Could not load product details, try again")).toBeTruthy();
  });

  it("a split row counts as undecided and takes the same toggle", async () => {
    mockProducts = { data: boxed, isLoading: false, isError: false };
    await openReview();
    fireEvent.click(await screen.findByText(/Split by variety/));
    await screen.findByText(/Split across 2 varieties/);
    expect(createButton()).toBeDisabled();
    expect(screen.getByText(/1 line needs Boxes or\s+Pieces/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pieces" }));
    await waitFor(() => expect(createButton()).not.toBeDisabled());
  });
});
