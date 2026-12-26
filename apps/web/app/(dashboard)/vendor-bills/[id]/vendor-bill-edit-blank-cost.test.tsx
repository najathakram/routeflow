import * as React from "react";
import { fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/**
 * W-2135 PR-A2: the bill edit screen never saves a blank cost as 0. Saving with a cleared cost is refused on the
 * screen and nothing is sent, the same rule as New bill. `apiClient` is mocked at the module boundary.
 */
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

const mockPatch = jest.fn();
const mockGet = jest.fn((url: string) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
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

describe("VendorBillDetailPage edit: blank cost (W-2135 PR-A2)", () => {
  it("refuses Save with a blank cost and sends nothing; a typed cost saves", async () => {
    mockPatch.mockResolvedValue({ data: bill });
    renderWithProviders(<VendorBillDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    const cost = (await screen.findAllByRole("spinbutton")).find(
      (el) => (el as HTMLInputElement).value === "40",
    ) as HTMLInputElement;
    fireEvent.change(cost, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    expect(await screen.findByText("Cost is required.")).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();

    fireEvent.change(cost, { target: { value: "41" } });
    expect(screen.queryByText("Cost is required.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  });
});

describe("VendorBillDetailPage edit: case hint (W-2347)", () => {
  it("a saved line with no Pcs/case offers the case size; the tap is saved", async () => {
    mockGet.mockImplementation((url: string) => {
      if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
      if (url === "/products/p1")
        return Promise.resolve({ data: { unitsPerBox: 30, pricePerUnit: "36" } as never });
      return Promise.resolve({ data: [] });
    });
    mockPatch.mockClear();
    mockPatch.mockResolvedValue({ data: bill });
    renderWithProviders(<VendorBillDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Use cases of 30" }));
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(mockPatch.mock.calls[0])).toContain('"packSize":30');
  });
});
