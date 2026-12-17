import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import VendorBillDetailPage from "./page";

/** W-2212: a received bill can be voided from its page (the refusal to revert says "void it and enter a new bill"). */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

let bill: Record<string, unknown> = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "RECEIVED",
  receivedDate: "2026-12-02",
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

const base = bill;

describe("VendorBillDetailPage: void a received bill (W-2212)", () => {
  afterEach(() => {
    bill = base;
  });

  it("a PO-linked received bill shows Void but not the stock line (the API reverses no stock for it)", async () => {
    bill = { ...base, purchaseOrderId: "po-1", purchaseOrder: { id: "po-1", poNumber: "PO-1" } };
    const user = userEvent.setup();
    renderWithProviders(<VendorBillDetailPage />);
    await user.click(await screen.findByRole("button", { name: "Void" }));
    expect(screen.getByRole("button", { name: "Void bill" })).toBeInTheDocument();
    expect(screen.queryByText(/stock this bill added comes back out/i)).not.toBeInTheDocument();
  });

  it("offers Void, explains the stock and credit, and calls the void endpoint", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VendorBillDetailPage />);
    await user.click(await screen.findByRole("button", { name: "Void" }));
    expect(screen.getByText(/stock this bill added comes back out/i)).toBeInTheDocument();
    expect(
      screen.getByText(/supplier credit stays on the supplier's account/i),
    ).toBeInTheDocument();
    // W-1504 Flip: Void bill stays off, and says why, until a reason is typed
    expect(screen.getByRole("button", { name: "Void bill" })).toBeDisabled();
    expect(screen.getByText("Add a reason to continue.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Void bill" }));
    expect(mockPost).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Why are you voiding this bill?"), "Entered twice");
    await user.click(screen.getByRole("button", { name: "Void bill" }));
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith("/vendor-bills/bill-1/void", {
        reason: "Entered twice",
      }),
    );
  });

  it("W-1504 PR-8a: asks why, sends the typed reason trimmed, and forgets it when the dialog is cancelled", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VendorBillDetailPage />);
    await user.click(await screen.findByRole("button", { name: "Void" }));
    const why = () => screen.getByRole("textbox", { name: /why are you voiding this bill/i });
    await user.type(why(), "Typed then cancelled");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Void" }));
    expect(why()).toHaveValue("");
    await user.type(why(), "  Entered twice  ");
    await user.click(screen.getByRole("button", { name: "Void bill" }));
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith("/vendor-bills/bill-1/void", {
        reason: "Entered twice",
      }),
    );
  });
});
