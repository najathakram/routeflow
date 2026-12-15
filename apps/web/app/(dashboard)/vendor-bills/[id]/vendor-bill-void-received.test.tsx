import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import VendorBillDetailPage from "./page";

/** W-2212: a received bill can be voided from its page (the refusal to revert says "void it and enter a new bill"). */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "RECEIVED",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 100,
  totalPaid: 0,
  items: [],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

const mockPost = jest.fn((_url: string, _body?: unknown) =>
  Promise.resolve({ data: { ...bill, status: "VOID" } }),
);
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => Promise.resolve({ data: url === "/vendor-bills/bill-1" ? bill : [] }),
    post: (url: string, body?: unknown) => mockPost(url, body),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

describe("VendorBillDetailPage: void a received bill (W-2212)", () => {
  it("offers Void, explains the stock and credit, and calls the void endpoint", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VendorBillDetailPage />);
    await user.click(await screen.findByRole("button", { name: "Void" }));
    expect(screen.getByText(/stock this bill added comes back out/i)).toBeInTheDocument();
    expect(
      screen.getByText(/supplier credit stays on the supplier's account/i),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Void bill" }));
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith("/vendor-bills/bill-1/void", undefined),
    );
  });
});
