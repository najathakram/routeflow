import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { apiClient } from "@/lib/api-client";
import { ProductCombobox, type ProductComboboxValue } from "./ProductCombobox";

/**
 * W-758 (review MUSTs on #3690): the vendor-bill line picker is built on the shared useListboxNav.
 * Only an arrow key arms Enter (never hover), a handled/IME Enter never picks, the combobox/listbox/option ARIA is valid
 * (options live only inside the listbox), and an open popup takes the dialog's first Escape.
 */

let mockProducts: unknown[] | null = null;
let mockScan: (code: string) => Promise<void>;
const PRODUCTS = [
  { id: "p1", name: "Mint Pod", sku: "MP-1", unit: "box", averageCost: "2.5" },
  { id: "p2", name: "Mango Pod", sku: "MG-1", unit: "box", averageCost: "3" },
];

jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: mockProducts ?? PRODUCTS } }),
}));
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: ({ onScan }: { onScan: typeof mockScan }) => {
    mockScan = onScan;
    return null;
  },
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn() } }));

const VALUE: ProductComboboxValue = { productId: "", description: "", unit: "", unitCost: "" };

function setup(extra?: { escapeRef?: React.MutableRefObject<(() => boolean) | null> }) {
  const onChange = jest.fn();
  const utils = render(
    <ProductCombobox
      value={VALUE}
      onChange={onChange}
      onCreateNew={jest.fn()}
      escapeCloseRef={extra?.escapeRef}
    />,
  );
  const input = screen.getByRole("combobox");
  fireEvent.focus(input); // opens the popup
  return { onChange, input, ...utils };
}

describe("vendor-bills ProductCombobox keyboard + ARIA (W-758)", () => {
  it("MUST 5: combobox input points at a listbox that holds ONLY the options; activedescendant follows the arrow", () => {
    const { input } = setup();
    expect(input).toHaveAttribute("aria-expanded", "true");
    const listbox = screen.getByRole("listbox");
    expect(input).toHaveAttribute("aria-controls", listbox.id);
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    options.forEach((o) => expect(listbox).toContainElement(o));
    // the "Create ..." action is not an option and lives outside the listbox
    expect(listbox).not.toContainElement(screen.getByText(/Create/));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input).toHaveAttribute("aria-activedescendant", options[0].id);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(options[1]).toHaveAttribute("aria-selected", "false");
  });

  it("ArrowDown then Enter picks the highlighted product", () => {
    const { input, onChange } = setup();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ productId: "p2" }));
  });

  it("MUST 4: hovering a row does not arm Enter (a scanner Enter after a stray mouse move picks nothing)", () => {
    const { input, onChange } = setup();
    const opt = screen.getByRole("option", { name: /Mango Pod/ });
    fireEvent.mouseEnter(opt);
    fireEvent.mouseOver(opt);
    fireEvent.mouseMove(opt);
    expect(opt).toHaveAttribute("aria-selected", "false");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("MUST 3: an Enter another handler already consumed (defaultPrevented) never picks a row", () => {
    const onChange = jest.fn();
    render(
      <div onKeyDownCapture={(e) => e.key === "Enter" && e.preventDefault()}>
        <ProductCombobox value={VALUE} onChange={onChange} onCreateNew={jest.fn()} />
      </div>,
    );
    const input = screen.getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("IME: arrows and Enter during composition do nothing", () => {
    const { input, onChange } = setup();
    fireEvent.keyDown(input, { key: "ArrowDown", isComposing: true });
    expect(input).not.toHaveAttribute("aria-activedescendant");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("dialog Escape: the open popup registers a closer the dialog calls first; closed popup leaves it empty", () => {
    const escapeRef: React.MutableRefObject<(() => boolean) | null> = { current: null };
    setup({ escapeRef });
    expect(escapeRef.current).toEqual(expect.any(Function));
    let handled = false;
    React.act(() => {
      handled = escapeRef.current?.() ?? false;
    });
    expect(handled).toBe(true);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(escapeRef.current).toBeNull();
  });

  it("Enter after typed text (a scanner) leaves the list open", () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: "MP" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("Enter on the arrowed row in an empty box picks it and submits nothing", () => {
    const { input, onChange } = setup();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false); // default prevented
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ productId: "p1" }));
  });

  it("typing over a picked product keeps what is typed, also when the line re-renders", () => {
    const value = { ...VALUE, productId: "p1", description: "Mint Pod" };
    const props = { onChange: jest.fn(), onCreateNew: jest.fn() };
    const { rerender } = render(<ProductCombobox value={value} {...props} />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Man" } });
    rerender(<ProductCombobox value={{ ...value, unitCost: "3" }} {...props} />);
    expect(input).toHaveValue("Man");
  });

  it("Tab still closes the popup (shared useDismissOnLeave)", () => {
    const { input } = setup();
    fireEvent.keyDown(input, { key: "Tab" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });
});

describe("vendor-bills ProductCombobox scan (W-2561)", () => {
  const get = apiClient.get as jest.Mock;
  /** The barcode lookup answers `hit` (404 without one); the product search answers `rows`. */
  const answer = (hit: unknown, rows: unknown[] = []) =>
    get.mockImplementation((url: string) => {
      if (!url.startsWith("/products/barcode/")) return Promise.resolve({ data: { data: rows } });
      return hit ? Promise.resolve({ data: hit }) : Promise.reject({ response: { status: 404 } });
    });
  afterEach(() => {
    mockProducts = null;
  });

  it("an unknown code never picks the one similar product: it is offered in the list", async () => {
    mockProducts = [PRODUCTS[0]];
    answer(null, mockProducts);
    const { input, onChange } = setup();
    await act(() => mockScan("MP"));
    expect(onChange).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith({ title: "Item not found: MP", variant: "error" });
    expect(input).toHaveValue("MP");
    expect(screen.getByRole("option", { name: /Mint Pod/ })).toBeInTheDocument();
  });

  it("an exact SKU picks its product, whatever the list was showing", async () => {
    answer(null, PRODUCTS);
    const { onChange } = setup();
    await act(() => mockScan("mg-1"));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ productId: "p2" }));
  });

  it("a family's own code picks nothing", async () => {
    answer({ ...PRODUCTS[0], kind: "FAMILY" });
    const { onChange } = setup();
    await act(() => mockScan("FAM"));
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an archived product",
      () => answer({ ...PRODUCTS[0], isActive: false }),
      /Mint Pod is archived/,
    ],
    ["a failed lookup", () => get.mockRejectedValue(new Error("offline")), /Scan lookup failed/],
  ])(
    "%s picks nothing, says why, and does not offer to create it",
    async (_name, arrange, title) => {
      arrange();
      const { input, onChange } = setup();
      await act(() => mockScan("X-9"));
      expect(onChange).not.toHaveBeenCalled();
      expect(mockToast).toHaveBeenCalledWith({
        title: expect.stringMatching(title),
        variant: "error",
      });
      expect(input).not.toHaveValue("X-9");
    },
  );
});
