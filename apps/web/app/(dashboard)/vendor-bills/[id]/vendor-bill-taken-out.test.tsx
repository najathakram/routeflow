import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import VendorBillDetailPage from "./page";
import { BillsList } from "../_components/BillsList";

/** W-3320: a bill put back to draft says its goods are out until it is received again. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const line = { id: "i1", productId: "p1", description: "Acme Bag", qty: 50, unitCost: 2 };
const base = {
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
  items: [line],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};
let bill: Record<string, unknown> = base;
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => Promise.resolve({ data: url === "/vendor-bills/bill-1" ? bill : [] }),
    post: () => Promise.resolve({ data: bill }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const NOTE =
  "This bill went back to draft, so its goods are not counted in stock. Stock goes up when you mark it received.";
const PO = { purchaseOrderId: "po-1", purchaseOrder: { id: "po-1", poNumber: "PO-1" } };

beforeEach(() => {
  bill = base;
});

describe("W-3320", () => {
  it.each([
    [
      "goods",
      {},
      "Its goods are not counted in stock now. Stock goes up when you mark it received.",
    ],
    ["a purchase order", PO, "Its purchase order moves the stock, not this bill."],
    [
      "no product line",
      { items: [{ ...line, productId: null }] },
      "Bill BILL-000001 is now a draft.",
    ],
  ])("V-1 the message after the step, with %s", async (_, change, said) => {
    bill = { ...base, ...change };
    const user = userEvent.setup();
    renderWithProviders(<VendorBillDetailPage />);
    await user.click(await screen.findByRole("button", { name: "Revert to draft" }));
    expect(
      screen.getByText(/Only the stock that receiving this bill added is taken back out\./),
    ).toBeInTheDocument();
    const confirm = screen.getAllByRole("button", { name: "Revert to draft" });
    await user.click(confirm[confirm.length - 1]);
    expect(await screen.findByText(said)).toBeInTheDocument();
  });

  const draft = { ...base, status: "DRAFT", receivedDate: null };

  it("V-2 the bill page says it beside Mark received, also while editing", async () => {
    bill = { ...draft, takenOutOfStock: true };
    const user = userEvent.setup();
    renderWithProviders(<VendorBillDetailPage />);
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Mark received/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByText(NOTE)).toBeInTheDocument();
  });

  it("V-2 nothing without the field", async () => {
    bill = draft;
    renderWithProviders(<VendorBillDetailPage />);
    await screen.findByRole("button", { name: /Mark received/i });
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it.each([
    [true, 2],
    [undefined, 0],
  ])("V-3 the list marks it in the table and on the phone card (%s)", (takenOutOfStock, marks) => {
    const row = { ...draft, takenOutOfStock } as never;
    renderWithProviders(
      <BillsList
        show={() => true}
        bills={[row]}
        sortedBills={[row]}
        isLoading={false}
        isError={false}
        today="2026-12-27"
        selectedBills={new Map()}
        allOnPageSelected={false}
        toggleSelect={jest.fn()}
        toggleSelectAll={jest.fn()}
        sortCol=""
        sortDir="asc"
        toggleSort={jest.fn()}
        hasFilters={false}
        onClearFilters={jest.fn()}
        onNewBill={jest.fn()}
      />,
    );
    expect(screen.queryAllByText("receive again")).toHaveLength(marks);
  });
});
