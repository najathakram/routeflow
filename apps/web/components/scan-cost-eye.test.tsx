import * as React from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders as render } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import { ScanInvoiceModal } from "./ScanInvoiceModal";
import { SameLinesBanner } from "./ScanInvoiceSameLines";

/** W-3786: the scan window covers the page, so it carries the page's eye; every price and total read from the paper follows it. */
const mockScan = jest.fn();
const mockBill = jest.fn(async (_bill: any) => ({ id: "b1" }));
let mockDuplicate: unknown = null;
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OWNER" } }),
}));
jest.mock("@/lib/api/invoice-scan", () => ({
  ...jest.requireActual("@/lib/api/invoice-scan"),
  scanInvoice: (...a: unknown[]) => mockScan(...a),
}));
jest.mock("@/lib/api/inventory", () => ({
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
}));
jest.mock("@/lib/api/finance", () => ({
  useExpenseCategories: () => ({ data: [] }),
  useCreateExpense: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useCreateVendorBill: () => ({ mutateAsync: mockBill, isPending: false }),
  useReceiveVendorBill: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useSaveProductMapping: () => ({ mutate: jest.fn() }),
  useCheckVendorBillDuplicate: () => ({
    // On a later tick, as the network answers
    mutateAsync: () =>
      new Promise((done) => setTimeout(() => done({ duplicate: mockDuplicate }), 50)),
    isPending: false,
  }),
}));
const mockProducts = { data: [], isLoading: false, isError: false };
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => mockProducts,
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutateAsync: jest.fn(), isPending: false }),
  uploadProductImages: jest.fn(),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
  useRegulatedTemplates: () => ({ data: [] }),
}));
jest.mock("./CategoryCombobox", () => ({ CategoryCombobox: () => null }));
jest.mock("./SubcategoryCombobox", () => ({ SubcategoryCombobox: () => null }));
jest.mock("./BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(async () => ({ data: {} })) } }));
jest.mock("@/lib/scan-invoice-tenant-dates", () => ({ useFillTenantDates: () => undefined }));
jest.mock("./SupplierSelect", () => ({ SupplierSelect: () => null }));
jest.mock("./SearchableProductPicker", () => ({ SearchableProductPicker: () => null }));
jest.mock("@/components/PdfPreview", () => ({
  PDF_PREVIEW_UNAVAILABLE: "x",
  PdfPreview: () => null,
}));

beforeAll(() => {
  (URL as any).createObjectURL = jest.fn(() => "blob:x");
  (URL as any).revokeObjectURL = jest.fn();
});
beforeEach(() => {
  mockDuplicate = null;
  mockScan.mockResolvedValue({
    ...{ supplier: "Acme Supply", invoiceNumber: "A-1", invoiceDate: "2026-12-01" },
    ...{ subtotal: 91.09, tax: 7.03, total: 98.12 },
    items: [
      // 3 x 17.38 = 52.14, as printed; 2 x 19.41 = 38.82, printed 38.95; 1 case of 12 from pieces
      { extractedName: "Acme Cola", qty: 3, unitCost: 17.38, lineTotal: 52.14, confidence: "high" },
      { extractedName: "Acme Lime", qty: 2, unitCost: 19.41, lineTotal: 38.95, confidence: "high" },
    ],
  });
});

const COSTS = ["17.38", "$52.14", "19.41", "$38.95", "$38.82", "$90.96", "$7.03", "$98.12"];
const seen = (all = COSTS) => all.filter((c) => document.body.innerHTML.includes(c));
const eyes = () => screen.queryAllByRole("button", { name: /^(show|hide) cost$/i });
const open = async (page: { start?: "hidden" | "shown"; mayShow?: boolean } = {}) => {
  const { container } = render(
    <CostPage {...page}>
      <ScanInvoiceModal open onClose={jest.fn()} />
    </CostPage>,
  );
  fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
    target: { files: [new File(["x"], "inv.png", { type: "image/png" })] },
  });
  await screen.findByDisplayValue("Acme Cola");
};

it("hidden: no price or total, quantities stay, a line that does not add up still warns", async () => {
  await open();
  expect(seen()).toEqual([]);
  expect(screen.getByDisplayValue("3")).toBeInTheDocument();
  expect(screen.getAllByText("Doesn't add up")).toHaveLength(1);
  expect(eyes()).toHaveLength(1);
  fireEvent.click(eyes()[0]!);
  expect(seen()).toEqual(COSTS);
  expect(screen.queryByText("Doesn't add up")).toBeNull();
});

it.each([
  ["starts shown", { start: "shown" as const }, COSTS],
  // What the paper says was in reach of this person before the eye, so it still is, one press away
  ["no eye on the page: the window has its own", { mayShow: false }, []],
])("%s", async (_, page, expected) => {
  await open(page);
  expect(seen()).toEqual(expected);
  expect(eyes()).toHaveLength(1);
  fireEvent.click(eyes()[0]!);
  expect(seen()).toEqual(expected.length ? [] : COSTS);
});

it.each([null, 0])("a price the scan did not read (%s) is not covered", async (unitCost) => {
  mockScan.mockResolvedValue({
    ...{ supplier: "Acme Supply", invoiceNumber: "A-1", invoiceDate: "2026-12-01" },
    items: [
      { extractedName: "Acme Cola", qty: 3, unitCost, lineTotal: null, confidence: "high" },
      { extractedName: "Acme Lime", qty: 2, unitCost, lineTotal: 38.95, confidence: "high" },
      { extractedName: "Acme Tea", qty: 2, unitCost, lineTotal: 0, confidence: "high" },
    ],
  });
  await open();
  expect(screen.queryByRole("button", { name: /^Unit price, line/ })).toBeNull();
  expect(screen.getAllByDisplayValue("0")).toHaveLength(3);
  expect(
    within(screen.getByDisplayValue("Acme Tea").closest("tr")!).getByText("$0.00"),
  ).toBeVisible();
  expect(document.body.innerHTML).not.toContain("38.95");
});

it("Add as new product: the cost it carries is hidden until the eye", async () => {
  await open();
  fireEvent.click(screen.getAllByTitle("Add as new product")[0]!);
  const form = screen.getByRole("dialog");
  fireEvent.change(within(form).getByDisplayValue(/average/i), { target: { value: "STANDARD" } });
  expect(form.innerHTML).not.toMatch(/17\.38|30%/);
  expect(within(form).getByText(/Suggested from the invoice/)).toBeInTheDocument();
  fireEvent.click(within(form).getByRole("button", { name: /^Standard cost: hidden/ }));
  expect(form.innerHTML).toContain("$17.38");
});

it("a hidden price can be opened and corrected", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: /^Unit price, line 1: hidden/ }));
  fireEvent.change(screen.getByDisplayValue("17.38"), { target: { value: "17.5" } });
  expect(screen.getByDisplayValue("17.5")).toBeInTheDocument();
  expect(document.body.innerHTML).toContain("AI: $");
  fireEvent.click(eyes()[0]!);
  expect(screen.getByDisplayValue("17.5")).toBeInTheDocument();
  expect(document.body.innerHTML).not.toMatch(/19\.41|AI: \$/);
});

it("a save with prices hidden sends every price as the paper says it", async () => {
  // "2 lines aren't linked to a product": create anyway
  const ask = jest.spyOn(window, "confirm").mockReturnValue(true);
  await open();
  expect(seen()).toEqual([]);
  const create = screen.getByRole("button", { name: "Create supplier bill" });
  await waitFor(() => expect(create).toBeEnabled());
  fireEvent.click(create);
  await waitFor(() => expect(mockBill).toHaveBeenCalled());
  expect(mockBill.mock.calls[0]![0].items).toMatchObject([
    { qty: 3, unitCost: 17.38 },
    { qty: 2, unitCost: 19.41 },
  ]);
  ask.mockRestore();
});

it("the bill warnings name the bill, not its amount", async () => {
  mockDuplicate = { billId: "b1", billNumber: "BILL-7", totalOwed: 61.27, resumable: true };
  await open();
  expect(await screen.findByText(/already exists — BILL-7/)).toBeInTheDocument();
  expect(seen(["$61.27"])).toEqual([]);
  fireEvent.click(eyes()[0]!);
  expect(seen(["$61.27"])).toEqual(["$61.27"]);
});

it.each([
  ["hidden", "Same quantities, prices and total as BILL-8 (Dec 1, 2026)."],
  ["shown", "Same quantities, prices and total as BILL-8 (Dec 1, 2026, $63.31)."],
] as const)("same-lines warning, costs %s", (start, words) => {
  const bill = { billId: "b1", number: "BILL-8", date: "2026-12-01", total: 63.31 };
  render(
    <CostPage start={start}>
      <SameLinesBanner bill={{ ...bill, supplierId: "s1" } as never} onSkip={jest.fn()} />
    </CostPage>,
  );
  expect(screen.getByText(words)).toBeInTheDocument();
});
