import * as React from "react";
import { fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/**
 * W-2214 PR A: the bill page shows the supplier's invoice no.; a DRAFT edit saves it, a posted bill
 * takes it on its own, and a duplicate 409 shows the banner with "View existing bill" and "Save anyway".
 */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

let bill: Record<string, unknown>;
const baseBill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 40,
  totalPaid: 0,
  supplierInvoiceNumber: "INV1001",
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

const DUPLICATE = {
  billId: "b9",
  billNumber: "BILL-2026-0042",
  status: "RECEIVED",
  resumable: false,
  totalOwed: 100,
  billDate: "2026-12-01",
  receivedDate: "2026-12-02",
  supplierName: "Acme Supply",
  itemCount: 2,
  matchedBy: "number",
  totalMatches: true,
};
const duplicate409 = () =>
  Object.assign(new Error("409"), {
    response: { status: 409, data: { code: "DUPLICATE_VENDOR_BILL", duplicate: DUPLICATE } },
  });

beforeEach(() => {
  jest.clearAllMocks();
  bill = { ...baseBill };
});

describe("VendorBillDetailPage: supplier's invoice no. (W-2214 PR A)", () => {
  it("bill detail shows the supplier's invoice no., edit saves it and shows the duplicate banner on 409", async () => {
    mockPatch.mockRejectedValueOnce(duplicate409()).mockResolvedValue({ data: bill });
    renderWithProviders(<VendorBillDetailPage />);
    expect(await screen.findByText("INV1001")).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    const field = await screen.findByLabelText(/Supplier's invoice no\./);
    expect(field).toHaveValue("INV1001");
    fireEvent.change(field, { target: { value: "INV-9" } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch.mock.calls[0][1]).toMatchObject({ supplierInvoiceNumber: "INV-9" });
    const banner = await screen.findByTestId("duplicate-banner");
    expect(banner).toHaveTextContent("INV-9 is already recorded as BILL-2026-0042");
    expect(screen.getByRole("link", { name: /View existing bill/ })).toHaveAttribute(
      "href",
      "/vendor-bills/b9",
    );

    fireEvent.click(screen.getByRole("button", { name: "Save anyway" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2));
    expect(mockPatch.mock.calls[1][1]).toMatchObject({
      supplierInvoiceNumber: "INV-9",
      allowDuplicate: true,
    });
  });

  it("a received bill edits only the number, with nothing else in the patch", async () => {
    bill = { ...baseBill, status: "RECEIVED", supplierInvoiceNumber: null };
    mockPatch.mockResolvedValue({ data: bill });
    renderWithProviders(<VendorBillDetailPage />);
    expect(await screen.findByText(/Supplier's invoice no\.:/)).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(await screen.findByLabelText(/Supplier's invoice no\./), {
      target: { value: "INV-77" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch.mock.calls[0][0]).toBe("/vendor-bills/bill-1");
    expect(mockPatch.mock.calls[0][1]).toEqual({ supplierInvoiceNumber: "INV-77" });
  });
});
