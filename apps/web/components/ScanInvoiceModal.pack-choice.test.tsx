import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

let mockProducts: { data: any[]; isLoading: boolean; isError: boolean };
const mockScan = jest.fn();
const mockCreate = jest.fn(async () => ({ id: "new" }));
let mockDuplicate: unknown = null;
const mockToast = jest.fn();

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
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
  useCreateVendorBill: () => ({ mutateAsync: mockCreate, isPending: false }),
  useReceiveVendorBill: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useSaveProductMapping: () => ({ mutate: jest.fn() }),
  useCheckVendorBillDuplicate: () => ({
    // Answers on a later tick, as the network does.
    mutateAsync: jest.fn(
      () => new Promise((done) => setTimeout(() => done({ duplicate: mockDuplicate }), 100)),
    ),
    isPending: false,
  }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => mockProducts,
  useProducts: () => ({ data: { data: [] }, isLoading: false }),
}));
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
let mockPick: (...a: unknown[]) => void;
let mockRealPicker = false;
jest.mock("./SearchableProductPicker", () => {
  const real = jest.requireActual("./SearchableProductPicker");
  return {
    SearchableProductPicker: (p: { onChange: typeof mockPick }) => {
      mockPick = p.onChange;
      return mockRealPicker ? <real.SearchableProductPicker {...p} /> : null;
    },
  };
});
jest.mock("./ProductCreateModal", () => ({ ProductCreateModal: () => null }));
jest.mock("@/components/PdfPreview", () => ({
  PDF_PREVIEW_UNAVAILABLE: "x",
  PdfPreview: () => null,
}));

import { apiClient } from "@/lib/api-client";
import { ScanInvoiceModal } from "./ScanInvoiceModal";

const boxed = [
  { id: "p1", unitsPerBox: 24 },
  { id: "p2", unitsPerBox: 24 },
];

async function openReview(line: object = {}, bill: object = {}) {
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
        ...line,
      },
    ],
    ...bill,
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

  const pickProduct = (id: string, unitsPerBox: number) =>
    act(() => mockPick(id, { id, name: `Acme ${id}`, unitsPerBox }));

  it("a second product picked over a first one offers its own case size", async () => {
    mockProducts = { data: boxed, isLoading: false, isError: false };
    await openReview();
    pickProduct("p1", 24);
    pickProduct("p2", 12);
    expect(screen.getByDisplayValue("12")).toBeTruthy();
  });

  it("a typed case size stays through another pick", async () => {
    mockProducts = { data: boxed, isLoading: false, isError: false };
    await openReview();
    pickProduct("p1", 24);
    fireEvent.change(screen.getByDisplayValue("24"), { target: { value: "30" } });
    pickProduct("p2", 12);
    expect(screen.getByDisplayValue("30")).toBeTruthy();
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

describe("ScanInvoiceModal same items as an earlier bill (W-3070)", () => {
  const bill = {
    billId: "b1",
    number: "BILL-2026-0001",
    date: "2026-01-10",
    total: 130,
    supplierId: "s1",
  };
  const paper = (extra: Record<string, unknown>) => ({
    supplier: "Acme",
    supplierId: "s1",
    invoiceNumber: null,
    invoiceDate: "2026-02-10",
    items: [
      {
        extractedName: "Acme Widget",
        qty: 13,
        unitCost: 10,
        matchedProductId: "p9",
        matchedProductName: "Acme Widget",
        confidence: "high",
      },
    ],
    ...extra,
  });
  const banner = () => screen.queryByTestId("same-lines-banner");

  async function open(
    extra: Record<string, unknown>,
    files = ["inv.png"],
    products: any[] = [{ id: "p9" }],
  ) {
    mockProducts = { data: products, isLoading: false, isError: false };
    mockScan.mockResolvedValue(paper(extra));
    const { container } = render(<ScanInvoiceModal open onClose={jest.fn()} />);
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: {
        files: files.map(
          (name) =>
            new File(["x"], name, {
              type: name.endsWith("pdf") ? "application/pdf" : "image/png",
            }),
        ),
      },
    });
    await screen.findByDisplayValue("13");
  }

  beforeEach(() => {
    mockCreate.mockClear();
    mockDuplicate = null;
    window.confirm = jest.fn(() => true);
  });

  it("names the bill and saves on the same single click, now worded Create anyway", async () => {
    await open({ sameLinesBills: [bill] });
    expect(banner()?.textContent).toContain(
      "Same quantities, prices and total as BILL-2026-0001 (Jan 10, 2026, $130.00). It may be the same bill, or a repeat delivery.",
    );
    expect(screen.getByRole("link", { name: /View existing bill/ })).toHaveAttribute(
      "href",
      "/vendor-bills/b1",
    );
    expect(createButton()).toHaveTextContent("Create anyway");
    fireEvent.click(createButton());
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ["an older server sends nothing", {}],
    ["the bill is another supplier's", { sameLinesBills: [{ ...bill, supplierId: "s2" }] }],
    ["no supplier is picked", { sameLinesBills: [bill], supplierId: null, supplier: null }],
  ])("no warning when %s", async (_name, extra) => {
    await open(extra);
    expect(banner()).toBeNull();
    expect(createButton()).not.toHaveTextContent("anyway");
  });

  it("the stronger duplicate warning wins and keeps today's clicks", async () => {
    mockDuplicate = { billId: "b9", billNumber: "BILL-9", resumable: false };
    await open({ sameLinesBills: [bill] });
    await screen.findByTestId("duplicate-banner");
    expect(banner()).toBeNull();
    // The only "Create anyway" is that banner's own; the footer keeps its words.
    expect(screen.getAllByRole("button", { name: /Create anyway/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Create supplier bill/ })).toBeInTheDocument();
  });

  /** Clicks to save, per row of the Step 0 table: the warning never adds one to master's. */
  const footer = () => screen.getByRole("button", { name: /Create supplier bill|Create anyway$/ });

  it.each([
    ["number misread or no number (3b, 4b): warned", { sameLinesBills: [bill] }],
    ["nothing found (1, 5f)", { sameLinesBills: [] }],
  ])("saves on one click: %s", async (_name, extra) => {
    await open(extra);
    fireEvent.click(footer());
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it("flagged as a duplicate (5e and the other red rows): two clicks, as before", async () => {
    mockDuplicate = { billId: "b9", billNumber: "BILL-9", resumable: false };
    await open({ sameLinesBills: [bill] });
    await screen.findByTestId("duplicate-banner");
    fireEvent.click(screen.getByRole("button", { name: "Create anyway" }));
    expect(mockCreate).not.toHaveBeenCalled();
    fireEvent.click(footer());
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
  });

  it("the same file again stays left out of Create, with no second warning", async () => {
    window.confirm = jest.fn(() => false);
    const priorScan = { status: "POSTED", vendorBillId: "b1", billNumber: "BILL-1" };
    await open({ sameLinesBills: [bill], priorScan });
    expect(banner()).toBeNull();
    fireEvent.click(footer());
    expect(window.confirm).toHaveBeenCalledWith(
      "This invoice is already recorded. Skip it and close?",
    );
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("changing a line takes the warning away; putting it back returns it", async () => {
    await open({ sameLinesBills: [bill] });
    fireEvent.change(screen.getByDisplayValue("13"), { target: { value: "12" } });
    expect(banner()).toBeNull();
    fireEvent.change(screen.getByDisplayValue("12"), { target: { value: "13" } });
    expect(banner()).not.toBeNull();
  });

  it("with several invoices the button keeps its words and Skip leaves out just that one", async () => {
    await open({ sameLinesBills: [bill] }, ["a.pdf", "b.pdf"]);
    expect(createButton()).not.toHaveTextContent("anyway");
    fireEvent.click(screen.getByRole("button", { name: "Skip this invoice" }));
    expect(screen.queryByText(/Skipped — already recorded/)).toBeNull();
    fireEvent.click(createButton());
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
  });

  it("skipping one of two different papers from this warning never says it is recorded", async () => {
    mockProducts = { data: [{ id: "p9" }], isLoading: false, isError: false };
    const second = paper({}).items.map((item) => ({ ...item, qty: 7 }));
    mockScan.mockImplementation(async (files: File[]) =>
      files[0].name === "a.pdf" ? paper({ sameLinesBills: [bill] }) : paper({ items: second }),
    );
    const { container } = render(<ScanInvoiceModal open onClose={jest.fn()} />);
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: {
        files: ["a.pdf", "b.pdf"].map((n) => new File(["x"], n, { type: "application/pdf" })),
      },
    });
    await screen.findByDisplayValue("13");
    mockToast.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Skip this invoice" }));
    expect(screen.getByTitle("Invoice 1: Skipped")).toBeInTheDocument();
    // The duplicate probe's own "Checking whether…" line passes first.
    await waitFor(() => expect(document.body.textContent).not.toMatch(/already recorded/i));
    await waitFor(() => expect(createButton()).not.toBeDisabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    const said = JSON.stringify(mockToast.mock.calls);
    expect(said).toContain("1 skipped");
    expect(said).not.toMatch(/already.recorded/i);
  });

  it("an added line nobody filled in keeps the warning", async () => {
    await open({ sameLinesBills: [bill] });
    fireEvent.click(screen.getByRole("button", { name: /Add line item/ }));
    expect(banner()).not.toBeNull();
  });

  it("Boxes, then Pieces, on a line with no printed pack keeps the warning", async () => {
    await open({ sameLinesBills: [bill] }, ["inv.png"], [{ id: "p9", unitsPerBox: 12 }]);
    fireEvent.click(screen.getByRole("button", { name: "Boxes" }));
    expect(banner()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Pieces" }));
    expect(screen.getByDisplayValue("156")).toBeInTheDocument();
    expect(banner()).not.toBeNull();
  });

  it("only the one-bill button becomes Create anyway", async () => {
    await open({ sameLinesBills: [bill] });
    fireEvent.click(screen.getByRole("button", { name: /^Both/ }));
    expect(banner()).not.toBeNull();
    expect(createButton()).toHaveTextContent("Create bill and expense");
  });
});

describe("ScanInvoiceModal swap to the scanned product (W-3265)", () => {
  const tubes = { id: "a", name: "Acme Tubes", unitsPerBox: 12 };
  const carton = { id: "b", name: "Acme Carton", unitsPerBox: 24 };
  const pickByName = async (line?: object) => {
    mockProducts = { data: [tubes, carton], isLoading: false, isError: false };
    await openReview(line);
    act(() => mockPick("a", tubes));
  };

  it("Boxes offers the swapped product's case size, not the first pick's", async () => {
    await pickByName();
    act(() => mockPick("b", carton, tubes));
    fireEvent.click(screen.getByRole("button", { name: "Boxes" }));
    expect(screen.getByDisplayValue("24")).toBeTruthy();
    expect(screen.queryByDisplayValue("12")).toBeNull();
  });

  it("a case size typed before the swap stays", async () => {
    await pickByName();
    fireEvent.change(screen.getByDisplayValue("12"), { target: { value: "6" } });
    act(() => mockPick("b", carton, tubes));
    expect(screen.getByDisplayValue("6")).toBeTruthy();
  });

  it("a case size typed to the first product's own figure stays", async () => {
    await pickByName();
    const box = screen.getByDisplayValue("12");
    fireEvent.change(box, { target: { value: "1" } });
    fireEvent.change(box, { target: { value: "12" } });
    act(() => mockPick("b", carton, tubes));
    expect(screen.getByDisplayValue("12")).toBeTruthy();
  });

  it("a case size read from the invoice stays", async () => {
    await pickByName({ packSize: 12 });
    act(() => mockPick("b", carton, tubes));
    expect(screen.getByDisplayValue("12")).toBeTruthy();
  });

  it("Boxes tapped before the swap takes the second size and keeps qty and cost", async () => {
    await pickByName();
    fireEvent.click(screen.getByRole("button", { name: "Boxes" }));
    act(() => mockPick("b", carton, tubes));
    expect(screen.getByDisplayValue("24")).toBeTruthy();
    expect(screen.getByDisplayValue("5")).toBeTruthy();
    expect(screen.getByDisplayValue("3.1")).toBeTruthy();
    expect(screen.getByText(/per case of 24/)).toBeTruthy();
  });

  it("a second product with no case size leaves the box blank", async () => {
    await pickByName();
    act(() => mockPick("b", { id: "b", name: "Acme Loose" }, tubes));
    expect(screen.queryByDisplayValue("12")).toBeNull();
  });
});

describe("ScanInvoiceModal another product picked by hand (W-3266)", () => {
  const pick = (id: string, unitsPerBox: number, from?: unknown) =>
    act(() => mockPick(id, { id, name: `Acme ${id}`, unitsPerBox }, from));
  beforeEach(async () => {
    mockProducts = { data: boxed, isLoading: false, isError: false };
    await openReview();
    pick("p1", 24);
  });

  it("offers its own case size", () => {
    pick("p2", 12);
    expect(screen.getByDisplayValue("12")).toBeTruthy();
  });

  it("a typed case size stays", () => {
    fireEvent.change(screen.getByDisplayValue("24"), { target: { value: "30" } });
    pick("p2", 12);
    expect(screen.getByDisplayValue("30")).toBeTruthy();
  });

  it("PIN: a line already on Boxes keeps its case size, as on master", () => {
    fireEvent.click(screen.getByRole("button", { name: "Boxes" }));
    pick("p2", 12);
    expect(screen.getByDisplayValue("24")).toBeTruthy();
    expect(screen.getByText(/per case of 24/)).toBeTruthy();
  });

  it("a product found by its own code (`true`) is a pick, not a swap", () => {
    fireEvent.click(screen.getByRole("button", { name: "Boxes" }));
    pick("p2", 12, true);
    expect(screen.getByText(/per case of 24/)).toBeTruthy();
  });
});

describe("ScanInvoiceModal with the real product field (W-3266)", () => {
  const LIME = { id: "p2", name: "Acme Lime", unitsPerBox: 12, isActive: true };
  const get = apiClient.get as jest.Mock;
  const usual = get.getMockImplementation();
  beforeEach(() => {
    mockRealPicker = true;
    mockDuplicate = null;
    mockProducts = { data: boxed, isLoading: false, isError: false };
    get.mockImplementation(async (url: string) => ({
      data: url.startsWith("/products/barcode/") ? LIME : { data: [] },
    }));
  });
  afterEach(() => {
    mockRealPicker = false;
    get.mockImplementation(usual);
  });

  it("another product's code scanned into a line replaces it and sends its own case size", async () => {
    await openReview({}, { supplier: "Acme", supplierId: "s1", invoiceDate: "2026-02-10" });
    const field = screen.getByDisplayValue("Acme Cola");
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "012345678905" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(await screen.findByDisplayValue("12")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Boxes" }));
    mockCreate.mockClear();
    fireEvent.click(createButton());
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [expect.objectContaining({ productId: "p2", qty: 5, packSize: 12, unitCost: 3.1 })],
      }),
    );
  });
});
