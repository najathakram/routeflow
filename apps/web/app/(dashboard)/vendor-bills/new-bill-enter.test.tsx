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

/**
 * jsdom has no implicit submission. A browser presses the form's first submit button on Enter (one
 * outside the form counts, by `form=`); with several boxes and no such button it submits nothing.
 */
function enter(box: HTMLElement) {
  const form = (box as HTMLInputElement).form;
  if (!fireEvent.keyDown(box, { key: "Enter" })) return;
  Array.from(document.querySelectorAll("button"))
    .find((b) => b.form === form && b.type === "submit")
    ?.click();
}

describe("New supplier bill: Enter in a box (W-3208)", () => {
  it.each([
    ["cost", /Unit Cost/],
    ["count", /^Qty/],
    ["pieces per case", /Pcs\/case/],
    ["supplier's number", /Supplier's invoice no\./],
    ["bill date", "Bill date"],
  ])("saves nothing from %s", async (_name, label) => {
    enter(within(await fill()).getByLabelText(label));
    await tick();
    expect(saves()).toHaveLength(0);
  });

  it("saves once on two presses of the button with no wait", async () => {
    const button = within(await fill()).getByRole("button", { name: "Create bill" });
    // A real button: the browser turns Enter and Space on it into this click.
    expect(button).toHaveAttribute("type", "button");
    fireEvent.click(button);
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
});
