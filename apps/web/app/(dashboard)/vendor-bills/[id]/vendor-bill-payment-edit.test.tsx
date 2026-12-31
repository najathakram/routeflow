import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { CostDisplayContext } from "@/components/cost/CostDisplay";
import VendorBillDetailPage from "./page";

/** W-3629: a supplier payment typed wrong is corrected or removed from the bill page; the API is mocked by URL. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills/bill-1",
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const payment = (over: object) => ({
  method: "CHECK",
  amount: 800,
  supplierCreditId: null,
  paidAt: "2026-11-03T18:00:00.000Z",
  createdAt: "2026-12-01T18:00:00.000Z",
  ...over,
});
const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "PAID",
  billDate: "2026-12-01",
  totalOwed: 800,
  totalPaid: 800,
  items: [],
  payments: [
    payment({ id: "pay-1", reference: "CHK-1", correctable: true }),
    payment({ id: "pay-2", method: "CREDIT_NOTE", supplierCreditId: "c-1", correctable: false }),
    payment({ id: "pay-3", correctable: false }),
  ],
  createdAt: "2026-12-01T10:00:00.000Z",
};
/** Typed 1,000.00 on a bill of 800.00; 150.00 of the 200.00 credit paid BILL-000002. */
let mockNeedsSupplier = false;
let mockTotal = 1000;
const mockImpact = (amount = mockTotal) => ({
  total: mockTotal,
  owes: Math.max(0, 800 - amount),
  toBill: Math.min(amount, 800),
  toCredit: Math.max(0, amount - 800),
  backOn: amount < 950 ? [{ billId: "b2", billNumber: "BILL-000002", amount: 150 }] : [],
  needsSupplier: mockNeedsSupplier && amount > 1000,
});
let mockHistory: object[] = [];
const mockPatch = jest.fn();
const mockDelete = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string, opts?: { params?: { amount?: number } }) => {
      if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
      if (url.endsWith("/impact"))
        return Promise.resolve({ data: mockImpact(opts?.params?.amount) });
      if (url === "/audit/history")
        return Promise.resolve({ data: { entries: mockHistory, nextCursor: null } });
      if (url === "/inventory/suppliers")
        return Promise.resolve({ data: [{ id: "sup-9", name: "Acme Paper" }] });
      return Promise.resolve({ data: [] });
    },
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
  },
}));

const open = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Edit payment" }));
  return screen.findByLabelText("Amount ($)");
};
const save = () => screen.getByRole("button", { name: "Save" });

beforeEach(() => {
  jest.clearAllMocks();
  mockNeedsSupplier = false;
  mockTotal = 1000;
  mockHistory = [];
  mockPatch.mockResolvedValue({ data: { bill } });
  mockDelete.mockResolvedValue({ data: { bill } });
});

describe("Edit a supplier payment (W-3629)", () => {
  it("offers Edit only where the server says so, and lists the day the money left", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    expect(await screen.findAllByRole("button", { name: "Edit payment" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Move to supplier credit" })).toHaveLength(2);
    expect(screen.getAllByText("Nov 3, 2026")).toHaveLength(3);
  });

  it("opens with all the money that left, says what changes, and sends only what was changed", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    const amount = await open();
    expect(amount).toHaveValue(1000);
    expect(await screen.findByText("$200.00 stays as credit with the supplier.")).toBeVisible();
    fireEvent.change(amount, { target: { value: "500" } });
    expect(save()).toBeDisabled(); // not before the person can read what it does
    expect(
      await screen.findByText(
        "$150.00 of this payment's credit paid bill BILL-000002. That bill will owe it again.",
      ),
    ).toBeVisible();
    expect(screen.getByText("This bill will owe $300.00.")).toBeVisible();
    await userEvent.click(save());
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/vendor-bills/bill-1/payments/pay-1", {
        amount: 500,
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Payment changed" }));
  });

  it("an amount a colleague corrected meanwhile is not put back by a save that only changes the method", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    await open();
    await userEvent.selectOptions(screen.getByLabelText("Payment method"), "ACH");
    mockTotal = 50; // corrected by someone else; the first save fails, and the window reads the payment again
    mockPatch.mockRejectedValueOnce(new Error("Network Error"));
    await userEvent.click(save());
    expect(await screen.findByText("This bill will owe $750.00.")).toBeVisible();
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2));
    expect(mockPatch.mock.calls.map(([, body]) => body)).toEqual([
      { method: "ACH" },
      { method: "ACH" },
    ]);
  });

  it("a wrong amount and a missing supplier are said in the window; nothing changed sends nothing", async () => {
    mockNeedsSupplier = true;
    renderWithProviders(<VendorBillDetailPage />);
    const amount = await open();
    fireEvent.change(amount, { target: { value: "" } });
    await userEvent.click(save());
    expect(screen.getByRole("alert")).toHaveTextContent("Enter an amount greater than 0.");
    fireEvent.change(amount, { target: { value: "1100" } });
    const supplier = await screen.findByLabelText("Supplier that holds the credit");
    await userEvent.click(save());
    expect(screen.getByRole("alert")).toHaveTextContent("Choose the supplier.");
    expect(mockPatch).not.toHaveBeenCalled();
    await userEvent.selectOptions(supplier, "sup-9");
    await userEvent.click(save());
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith(expect.any(String), {
        amount: 1100,
        supplierId: "sup-9",
      }),
    );
  });

  it("removes only after one confirm, and a refusal keeps the window with the server's sentence", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const confirm = await screen.findByRole("dialog", { name: "Remove this payment?" });
    expect(await within(confirm).findByText(/bill BILL-000002/)).toBeVisible();
    expect(mockDelete).not.toHaveBeenCalled();
    mockDelete.mockRejectedValueOnce({
      response: { status: 409, data: { code: "BILL_PAYMENT_IN_GROUP" } },
    });
    await userEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Payment not removed",
          description: expect.stringContaining("Move it to supplier credit"),
        }),
      ),
    );
    expect(await screen.findByRole("dialog", { name: "Edit payment" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const again = await screen.findByRole("dialog", { name: "Remove this payment?" });
    const press = within(again).getByRole("button", { name: "Remove" });
    await waitFor(() => expect(press).toBeEnabled());
    await userEvent.click(press);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockDelete).toHaveBeenLastCalledWith("/vendor-bills/bill-1/payments/pay-1");
  });

  it("with costs hidden no figure is in the window or in History", async () => {
    // As the server writes them: the bill's own totals beside the payment, and the bill itself as the first ref
    const own = { type: "VendorBill", id: "bill-1", label: "BILL-000001" };
    const totals = { status: "PAID", total: 800, totalPaid: 800 };
    mockHistory = [
      {
        id: "e2",
        at: "2026-12-03T15:04:00.000Z",
        action: "supplier-bill.payment-removed",
        label: "Supplier bill payment removed",
        area: "SUPPLIER_BILLS",
        actor: { id: "u1", name: "Pat Admin" },
        before: { ...totals, amount: 500, method: "ACH", paidAt: "2026-11-03" },
        after: { ...totals, status: "RECEIVED", totalPaid: 0 },
        refs: [own],
      },
      {
        id: "e1",
        at: "2026-12-02T15:04:00.000Z",
        action: "supplier-bill.payment-edited",
        label: "Supplier bill payment corrected",
        area: "SUPPLIER_BILLS",
        actor: { id: "u1", name: "Pat Admin" },
        before: { ...totals, amount: 1000, method: "CHECK", paidAt: "2026-11-02" },
        after: { ...totals, amount: 500, method: "ACH", paidAt: "2026-11-03" },
        refs: [own, { type: "VendorBill", id: "b2", label: "BILL-000002" }],
      },
    ];
    const page = (shown: boolean) => (
      <CostDisplayContext.Provider value={{ shown, canToggle: true, toggle: () => {} }}>
        <VendorBillDetailPage />
      </CostDisplayContext.Provider>
    );
    const { rerender } = renderWithProviders(page(true));
    expect(await screen.findByText("Amount changed from $1,000.00 to $500.00")).toBeVisible();
    expect(screen.getByText("Payment date changed from Nov 2, 2026 to Nov 3, 2026")).toBeVisible();
    expect(screen.getAllByText(/owes again/).map((el) => el.textContent)).toEqual([
      "Bill BILL-000002 owes again",
    ]);
    expect(screen.getByText("Amount: $500.00")).toBeVisible();
    await act(async () => rerender(page(false)));
    expect(screen.queryByText(/^Amount(:| changed)/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Edit payment" }));
    expect(await screen.findByText("Part of it stays as credit with the supplier.")).toBeVisible();
    expect(screen.getByRole("dialog").textContent).not.toMatch(/\d{3}|\$\d/);
  });
});
