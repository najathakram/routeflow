/**
 * W-1480: continuous PO scanning. Back-to-back scans keep focus in the bar, an unknown code shows an
 * inline panel (no toast), and every scan sounds a cue. Driven through Create purchase order.
 */
import * as React from "react";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { CreatePOModal } from "./PurchaseOrdersCreateModal";

jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast: mockToast }) };
});
const mockToast = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useCreatePurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useStockPositions: () => ({ data: undefined, isLoading: false, isError: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: (params: { search?: string }) => ({
    data: {
      data: params?.search
        ? [{ id: "b", name: "Widget", unitsPerBox: null, kind: "STANDARD", price: 1 }]
        : [],
    },
    isFetching: false,
  }),
}));
const mockResolve = jest.fn();
jest.mock("@/lib/barcode-resolve", () => ({
  ...jest.requireActual("@/lib/barcode-resolve"),
  resolveProductByCode: (...a: unknown[]) => mockResolve(...a),
}));
const mockPlay = jest.fn();
const mockUnlock = jest.fn();
jest.mock("@/lib/scan-cue", () => ({
  playScanCue: (...a: unknown[]) => mockPlay(...a),
  unlockScanCue: (...a: unknown[]) => mockUnlock(...a),
}));
const suppliers = [{ id: "s1", name: "Acme Supply", isActive: true }];
const products = [
  { id: "a", name: "Strawberry", sku: "S-1", unitsPerBox: null, kind: "STANDARD" },
  { id: "b", name: "Widget", sku: "W-1", unitsPerBox: null, kind: "STANDARD" },
];
const hit = (product: object) => ({ product, source: "barcode" as const });
const strawberry = { id: "a", name: "Strawberry", unitsPerBox: null, barcode: "111" };
const widget = { id: "b", name: "Widget", unitsPerBox: null, barcode: "222" };

const bar = () => screen.getByLabelText("Scan or type to add items");
const scan = (code: string) => {
  fireEvent.change(bar(), { target: { value: code } });
  fireEvent.keyDown(bar(), { key: "Enter" });
};
const open = () =>
  render(
    <CreatePOModal
      suppliers={suppliers}
      products={products}
      onClose={jest.fn()}
      defaultSupplierId="s1"
    />,
  );

beforeEach(() => {
  jest.clearAllMocks();
});

describe("T13: the same code three times", () => {
  it("makes one line with quantity 3; focus and an empty bar after each; the status says One more", async () => {
    open();
    mockResolve.mockResolvedValue(hit(strawberry));
    scan("111");
    await waitFor(() => expect(screen.getByLabelText("Quantity, line 1")).toHaveValue(1));
    expect(screen.getByRole("status")).toHaveTextContent("Added Strawberry");
    for (const n of [2, 3]) {
      scan("111");
      await waitFor(() => expect(screen.getByLabelText("Quantity, line 1")).toHaveValue(n));
      expect(bar()).toHaveFocus();
      expect(bar()).toHaveValue("");
      expect(screen.getByRole("status")).toHaveTextContent("One more Strawberry");
    }
    expect(document.querySelectorAll("select")).toHaveLength(2); // supplier + one line
  });
});

describe("T14: an unknown code", () => {
  const unknown = async () => {
    mockResolve.mockResolvedValue({ product: null, notFound: true });
    scan("999");
    return screen.findByRole("alert");
  };

  it("shows a panel, not a toast", async () => {
    open();
    const panel = await unknown();
    expect(panel).toHaveTextContent("No product has the code 999.");
    expect(mockToast).not.toHaveBeenCalled();
    expect(bar()).toHaveFocus();
    expect(bar()).toHaveValue("");
  });

  it("Skip closes it and focuses the bar", async () => {
    open();
    await unknown();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(bar()).toHaveFocus();
  });

  it("Search by name closes it, shows the hint and focuses the bar", async () => {
    open();
    await unknown();
    fireEvent.click(screen.getByRole("button", { name: "Search by name" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Type the product name");
    expect(bar()).toHaveFocus();
  });

  it("a new scan closes it", async () => {
    open();
    await unknown();
    mockResolve.mockResolvedValue(hit(widget));
    scan("222");
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByLabelText("Quantity, line 1")).toHaveValue(1));
  });
});

describe("T15: the cue", () => {
  it("accepted on a hit, rejected on an unknown code; unlocked on focus and key", async () => {
    open();
    fireEvent.focus(bar());
    expect(mockUnlock).toHaveBeenCalled();
    mockResolve.mockResolvedValueOnce(hit(strawberry));
    scan("111");
    await waitFor(() => expect(mockPlay).toHaveBeenCalledWith("accepted"));
    mockResolve.mockResolvedValueOnce({ product: null, notFound: true });
    scan("999");
    await waitFor(() => expect(mockPlay).toHaveBeenLastCalledWith("rejected"));
    expect(mockPlay).toHaveBeenCalledTimes(2);
  });

  it("a name pick from the live list adds the line and plays nothing", async () => {
    open();
    fireEvent.change(bar(), { target: { value: "Widg" } });
    const list = await screen.findByLabelText("Matching items", {}, { timeout: 2000 });
    const row = within(list).getByText("Widget");
    fireEvent.click(row);
    await waitFor(() => expect(screen.getByLabelText("Quantity, line 1")).toHaveValue(1));
    expect(screen.getByRole("status")).toHaveTextContent("Added Widget");
    expect(mockPlay).not.toHaveBeenCalled();
    expect(bar()).toHaveFocus();
  });
});

describe("T16: scans that arrive while a lookup is pending", () => {
  const deferred = () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  };
  const products3 = [
    { id: "a", name: "Strawberry", unitsPerBox: null, kind: "STANDARD" },
    { id: "b", name: "Widget", unitsPerBox: null, kind: "STANDARD" },
    { id: "c", name: "Gadget", unitsPerBox: null, kind: "STANDARD" },
  ];
  const open3 = () =>
    render(
      <CreatePOModal
        suppliers={suppliers}
        products={products3}
        onClose={jest.fn()}
        defaultSupplierId="s1"
      />,
    );
  const productSelects = () =>
    Array.from(document.querySelectorAll("select"))
      .slice(1)
      .map((s) => (s as HTMLSelectElement).value);

  it("(a) three Enters of one new code before the first lookup resolves make one line, qty 3", async () => {
    open3();
    const d = deferred();
    mockResolve.mockReturnValueOnce(d.promise).mockResolvedValue(hit(strawberry));
    scan("111");
    scan("111");
    scan("111");
    expect(await screen.findByText("Looking up 3 codes…")).toBeInTheDocument();
    d.resolve(hit(strawberry));
    await waitFor(() => expect(screen.getByLabelText("Quantity, line 1")).toHaveValue(3));
    expect(productSelects()).toEqual(["a"]);
    expect(screen.queryByText(/Looking up/)).not.toBeInTheDocument();
  });

  it("(b) A, B, C entered fast end as lines in order A, B, C even if C would resolve first", async () => {
    open3();
    const dA = deferred();
    const dB = deferred();
    const dC = deferred();
    mockResolve
      .mockReturnValueOnce(dA.promise)
      .mockReturnValueOnce(dB.promise)
      .mockReturnValueOnce(dC.promise);
    scan("111");
    scan("222");
    scan("333");
    dC.resolve(hit({ id: "c", name: "Gadget", unitsPerBox: null }));
    dB.resolve(hit(widget));
    dA.resolve(hit(strawberry));
    await waitFor(() => expect(productSelects().filter(Boolean)).toEqual(["a", "b", "c"]));
  });

  it("(d) a lookup that lands while the next code is being typed never clears it", async () => {
    open3();
    const d = deferred();
    mockResolve.mockReturnValueOnce(d.promise);
    scan("111");
    // The scanner starts the next code before the first lookup comes back.
    fireEvent.change(bar(), { target: { value: "22" } });
    d.resolve(hit(strawberry));
    await waitFor(() => expect(productSelects()).toEqual(["a"]));
    expect(bar()).toHaveValue("22");
  });

  it("(c) an unknown code in the middle still adds A and B and shows the panel", async () => {
    open3();
    mockResolve
      .mockResolvedValueOnce(hit(strawberry))
      .mockResolvedValueOnce({ product: null, notFound: true })
      .mockResolvedValueOnce(hit(widget));
    scan("111");
    scan("999");
    scan("222");
    await waitFor(() => expect(productSelects().filter(Boolean)).toEqual(["a", "b"]));
    expect(screen.getByRole("alert")).toHaveTextContent("No product has the code 999.");
  });
});
