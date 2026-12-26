import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/** W-3265: a code scanned into a line of a saved bill lands on that line with its own case size and cost. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 40,
  totalPaid: 0,
  items: [{ id: "i1", description: "Acme Cola", qty: 1, unitCost: 40, productId: "p1" }],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};
const OTHER = { id: "p-other", name: "Acme Apple", isActive: true };
const SCANNED = {
  id: "p-scan",
  name: "Acme Crate",
  isActive: true,
  unitsPerBox: 24,
  averageCost: "0.50",
  pricePerUnit: "20",
};

const mockPatch = jest.fn();
const mockGet = jest.fn((url: string) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
  if (url === "/products/barcode/012345678905") return Promise.resolve({ data: SCANNED });
  if (url === "/products") return Promise.resolve({ data: { data: [OTHER] } });
  return Promise.resolve({ data: [] });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));

it("scan + Enter on an added line saves the scanned product with its case size and cost", async () => {
  mockPatch.mockResolvedValue({ data: bill });
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
  fireEvent.click(screen.getByRole("button", { name: /add item/i }));
  const input = screen.getAllByPlaceholderText(/Search products/)[0] as HTMLInputElement;
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Acme Apple/ });
  fireEvent.change(input, { target: { value: "012345678905" } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await waitFor(() => expect(input.value).toBe("Acme Crate"));
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  expect(mockPatch.mock.calls[0][1].items[1]).toMatchObject({
    productId: "p-scan",
    packSize: 24,
    unitCost: 12,
  });
});
