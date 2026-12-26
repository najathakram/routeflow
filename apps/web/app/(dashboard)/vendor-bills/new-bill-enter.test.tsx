import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/** W-3208: Enter in a box of New supplier bill saves nothing; the button saves. */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (url: string) => ({
      data: url.startsWith("/products/barcode/")
        ? { id: "p1", name: "Acme Bag", unit: "piece", unitsPerBox: 1, isActive: true }
        : {},
    })),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: {
      data: [{ id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 }],
    },
  }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

const saves = () => mockPost.mock.calls.filter((c) => c[0] === "/vendor-bills");
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  jest.clearAllMocks();
  mockPost.mockImplementation(async (url: string) => ({
    data: url === "/vendor-bills" ? { id: "b1" } : { duplicate: null },
  }));
});

async function open() {
  renderWithProviders(<VendorBillsPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  return screen.findByRole("dialog", { name: /New supplier bill/ });
}

async function fill() {
  const dialog = await open();
  fireEvent.change(within(dialog).getAllByRole("combobox")[0], { target: { value: "s1" } });
  fireEvent.change(within(dialog).getByLabelText("Due date"), { target: { value: "2026-12-30" } });
  fireEvent.focus(within(dialog).getByPlaceholderText(/Search product/));
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
  return dialog;
}

/** jsdom has no implicit submission: the browser submits the form unless Enter's keydown is prevented. */
function enter(box: HTMLElement) {
  box.focus();
  if (fireEvent.keyDown(box, { key: "Enter" })) fireEvent.submit(box.closest("form")!);
}

describe("New supplier bill: Enter in a box (W-3208)", () => {
  it.each([
    ["cost", /Unit Cost/, true],
    ["count", /^Qty/, true],
    ["pieces per case", /Pcs\/case/, true],
    ["supplier's number", /Supplier's invoice no\./, false],
    ["bill date", "Bill date", false],
  ])("saves nothing from %s", async (_name, label, leaves) => {
    const box = within(await fill()).getByLabelText(label);
    enter(box);
    await tick();
    expect(saves()).toHaveLength(0);
    // Number boxes are left, as on New invoice; the others keep the cursor.
    expect(document.activeElement === box).toBe(!leaves);
  });

  it("leaves Enter alone on the button, which saves once on two quick presses", async () => {
    const button = within(await fill()).getByRole("button", { name: "Create bill" });
    expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
    fireEvent.click(button);
    await tick();
    fireEvent.click(button);
    await tick();
    expect(saves()).toHaveLength(1);
  });

  it("still adds the scanned item on Enter", async () => {
    const dialog = await open();
    const scan = within(dialog).getByPlaceholderText(/Scan barcode or enter SKU/);
    fireEvent.change(scan, { target: { value: "ACME-1" } });
    fireEvent.keyDown(scan, { key: "Enter" });
    await waitFor(() =>
      expect(within(dialog).getByPlaceholderText(/Search product/)).toHaveValue("Acme Bag"),
    );
    expect(saves()).toHaveLength(0);
  });

  it("still picks the highlighted product on Enter in the product search", async () => {
    const dialog = await open();
    const search = within(dialog).getByPlaceholderText(/Search product/);
    fireEvent.focus(search);
    await screen.findByRole("option", { name: /Acme Bag/ });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    enter(search);
    await waitFor(() => expect(search).toHaveValue("Acme Bag"));
    expect(saves()).toHaveLength(0);
  });

  it("leaves Enter alone in the new-supplier window opened from the form", async () => {
    const dialog = await open();
    fireEvent.click(within(dialog).getByTitle("Create a new supplier"));
    const name = await screen.findByPlaceholderText("e.g. Sysco Foods");
    expect(fireEvent.keyDown(name, { key: "Enter" })).toBe(true);
  });
});
