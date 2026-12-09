import * as React from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { QuickRestockModal } from "./QuickRestockModal";
import { SupplierSelect } from "@/components/SupplierSelect";

/** OB-1 (F088): the inline "New supplier" form must never submit the form it sits in. */

const mockRecord = jest.fn();
const mockCreate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useRecordPurchase: () => ({ mutate: mockRecord, isPending: false }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({ useVendorBills: () => ({ data: { data: [] } }) }));
jest.mock("@/lib/api/suppliers", () => ({
  useCreateSupplier: () => ({ mutate: mockCreate, isPending: false }),
}));
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: ({ onScan }: { onScan: (code: string) => void }) => (
    <button type="button" onClick={() => onScan("123")}>
      Scan barcode
    </button>
  ),
}));
const PRODUCT = { id: "p-1", name: "Acme Cola", sku: "AC-1", unit: "each", currentStock: 7 };
jest.mock("@/lib/barcode-resolve", () => ({
  resolveProductByCode: async () => ({ product: PRODUCT, source: "barcode", matches: [PRODUCT] }),
  archivedMessage: () => "archived",
}));

const NEW_SUPPLIER = { id: "s-new", name: "Acme Foods" };

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockImplementation((_payload, opts) => opts?.onSuccess?.(NEW_SUPPLIER));
});

function innerForm() {
  const dialogInput = screen.getByPlaceholderText(/sysco foods/i);
  fireEvent.change(dialogInput, { target: { value: "Acme Foods" } });
  return dialogInput.closest("form") as HTMLFormElement;
}

describe("inline new-supplier form inside a host form (OB-1)", () => {
  it("QuickRestock: creates the supplier once, never restocks, event is prevented", async () => {
    renderWithProviders(
      <QuickRestockModal suppliers={[]} products={[PRODUCT]} onClose={jest.fn()} />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /scan barcode/i }));
    });
    await waitFor(() => expect(screen.queryByText(/current stock/i)).not.toBeNull());
    const numbers = document.querySelectorAll<HTMLInputElement>("input[type=number]");
    fireEvent.change(numbers[0], { target: { value: "3" } }); // quantity
    fireEvent.change(numbers[1], { target: { value: "3" } }); // unit cost
    fireEvent.click(screen.getByTitle(/create a new supplier/i));
    const form = innerForm();
    // fireEvent returns false when preventDefault ran (no native navigation)
    const notPrevented = fireEvent.submit(form);
    expect(notPrevented).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockRecord).not.toHaveBeenCalled();
    expect(screen.queryByText(/pick a product first/i)).toBeNull();
    // auto-selected in the host dropdown
    await waitFor(() => expect(screen.queryByPlaceholderText(/sysco foods/i)).toBeNull());
  });

  it("generic host form: host onSubmit is called 0 times; supplier auto-selected", () => {
    const hostSubmit = jest.fn((e: React.FormEvent) => e.preventDefault());
    function Host() {
      const [v, setV] = React.useState("");
      return (
        <form onSubmit={hostSubmit}>
          <SupplierSelect
            value={v}
            onChange={setV}
            suppliers={[{ id: "s-new", name: "Acme Foods" }]}
          />
          <output data-testid="picked">{v}</output>
        </form>
      );
    }
    renderWithProviders(<Host />);
    fireEvent.click(screen.getByTitle(/create a new supplier/i));
    const form = innerForm();
    expect(fireEvent.submit(form)).toBe(false);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(hostSubmit).not.toHaveBeenCalled();
    expect(within(document.body).getByTestId("picked")).toHaveTextContent("s-new");
  });

  it("the inline form is not a DOM descendant of the host form", () => {
    const { container } = renderWithProviders(
      <form data-testid="host">
        <SupplierSelect value="" onChange={() => {}} suppliers={[]} />
      </form>,
    );
    fireEvent.click(screen.getByTitle(/create a new supplier/i));
    const host = container.querySelector("form[data-testid=host]") as HTMLFormElement;
    expect(host.querySelector("form")).toBeNull();
  });
});
