import * as React from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CreateOrderModal } from "./CreateOrderModal";

// W-2719: "Total by product" on New order. Harness from CreateOrderModal.add-line.test.tsx.

window.HTMLElement.prototype.scrollIntoView = jest.fn();

const PLAIN = {
  id: "p-plain",
  name: "Sample Cola",
  parentProductId: "fam",
  parent: { name: "Acme Pod" },
  sku: "100200300",
  unit: "each",
  pricePerUnit: "2.50",
  isActive: true,
};
const BOXED = {
  id: "p-boxed",
  name: "Sample Chips",
  parentProductId: "fam",
  parent: { name: "Acme Pod" },
  sku: "400500600",
  unit: "case",
  pricePerUnit: "30.00",
  unitsPerBox: 12,
  isActive: true,
};

jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [] } }),
  useCustomerPrices: () => ({ data: [] }),
  useCustomer: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [PLAIN, BOXED] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/orders", () => ({
  useCreateOrder: () => ({ mutate: jest.fn(), isPending: false, error: null, reset: jest.fn() }),
  useActiveOrderForCustomer: () => ({ data: undefined }),
  useCustomerPriceHistory: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/drafts", () => ({
  useCreateDraft: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateDraft: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useDeleteDraft: () => ({ mutate: jest.fn() }),
  useDraft: () => ({ data: undefined, isFetching: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => false }));
// order_ui_v2 is the gate for every behaviour under test (dark by default); scan_v2 stays off.
let mockOrderUiV2 = true;
let mockScanV2 = false;
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useOrderUiV2: () => ({ enabled: mockOrderUiV2, resolved: true }),
  useScanV2: () => mockScanV2,
}));
let mockSettings: Record<string, unknown> = {};
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(() => Promise.resolve({ data: { taxRate: 0, ...mockSettings } })),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

let capturedOnScan: ((code: string) => void) | undefined;
let capturedOpenContinuous: (() => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: {
    onScan: (code: string) => void;
    onOpenContinuous?: () => void;
    title?: string;
  }) => {
    capturedOnScan = props.onScan;
    capturedOpenContinuous = props.onOpenContinuous;
    return (
      <button type="button" title={props.title}>
        scan
      </button>
    );
  },
}));

// The continuous scan screen is mounted whenever scan_v2 is on; only its resolveCode prop matters here.
type ScanScreenResolve = (
  code: string,
  opts?: { quiet?: boolean; background?: boolean },
) => Promise<unknown>;
let capturedScanScreenResolve: ScanScreenResolve | undefined;
jest.mock("./scan/ScanOrderScreen", () => ({
  ScanOrderScreen: (props: { resolveCode: ScanScreenResolve }) => {
    capturedScanScreenResolve = props.resolveCode;
    return null;
  },
}));

const mockResolveProductByCode = jest.fn();
jest.mock("@/lib/barcode-resolve", () => ({
  resolveProductByCode: (code: string) => mockResolveProductByCode(code),
}));

const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const block = () => screen.queryByRole("region", { name: "Total by product" });
async function pick(name: string) {
  fireEvent.change(screen.getByPlaceholderText(/search by name, sku or scan barcode/i), {
    target: { value: name.split(" ")[1].toLowerCase() },
  });
  fireEvent.click(await screen.findByRole("option", { name: new RegExp(name, "i") }));
}
const open = () => renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);

describe("New order: Total by product (W-2719)", () => {
  beforeEach(() => {
    mockSettings = {};
    window.localStorage.clear();
  });

  it("two flavors added are one row", async () => {
    open();
    await pick("Sample Cola");
    expect(block()).toBeNull();
    await pick("Sample Chips");
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod"));
    expect(block()!.querySelectorAll("li")).toHaveLength(1);
    expect(block()).not.toHaveTextContent("$");
  });

  it("orders unticked: no block", async () => {
    mockSettings = { productTotalsPlaces: ["invoices", "counter"] };
    open();
    await pick("Sample Cola");
    await pick("Sample Chips");
    expect(block()).toBeNull();
  });
});
