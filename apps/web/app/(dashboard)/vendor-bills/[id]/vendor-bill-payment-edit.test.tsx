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
let mockMethod = "CHECK";
/** Set: the payment can't be read; 404 is a payment that is not there any more. */
let mockReadFails: number | null = null;
/** The server's answer: what is left of the credit after the save, not what the payment put in it. */
const mockImpact = (amount = mockTotal) => ({
  total: mockTotal,
  owes: Math.max(0, 800 - amount),
  toCredit: Math.max(0, amount - 800),
  creditLeft: Math.max(0, amount - 950),
  backOn:
    amount < 950
      ? [{ billId: "b2", billNumber: "BILL-000002", amount: Math.min(150, 950 - amount) }]
      : [],
  needsSupplier: mockNeedsSupplier && amount > 1000,
  payment: {
    method: mockMethod,
    paidAt: "2026-11-03T18:00:00.000Z",
    reference: "CHK-1",
    notes: null,
  },
});
let mockHistory: object[] = [];
const mockPatch = jest.fn();
const mockDelete = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string, opts?: { params?: { amount?: number } }) => {
      if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
      if (url.endsWith("/impact"))
        return mockReadFails
          ? Promise.reject({ response: { status: mockReadFails, data: {} } })
          : Promise.resolve({ data: mockImpact(opts?.params?.amount) });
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
  mockMethod = "CHECK";
  mockReadFails = null;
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
    expect(await screen.findByText("$50.00 stays as credit with the supplier.")).toBeVisible();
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
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Payment saved" }));
  });

  /** The save fails in the browser; `stored` is what the server holds when the window reads the payment again. */
  const failedSave = async (stored: number) => {
    mockPatch.mockImplementationOnce(() => {
      mockTotal = stored;
      return Promise.reject(new Error("Network Error"));
    });
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
  };
  const bodies = () => mockPatch.mock.calls.map(([, body]) => body);

  it("a colleague's amount shows in the untouched box, and a save of the method sends no amount", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    const amount = await open();
    await userEvent.selectOptions(screen.getByLabelText("Payment method"), "ACH");
    await failedSave(50);
    await waitFor(() => expect(amount).toHaveValue(50));
    expect(await screen.findByText("This bill will owe $750.00.")).toBeVisible();
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2));
    expect(bodies()).toEqual([{ method: "ACH" }, { method: "ACH" }]);
  });

  it("typed back after a save whose answer was lost: what was typed is sent, also when it is what the page knew", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    const amount = await open();
    const [method, reference, day] = ["Payment method", /^Reference/, "Payment date"].map((name) =>
      screen.getByLabelText(name),
    );
    const type = (of: string[]) =>
      [amount, method, reference, day].forEach((box, i) =>
        fireEvent.change(box as Element, { target: { value: of[i] } }),
      );
    type(["500", "ACH", "CHK-2", "2026-11-04"]);
    await failedSave(500); // it was saved, the answer was lost
    type(["1000", "CHECK", "CHK-1", "2026-11-03"]);
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2));
    expect(bodies()[1]).toEqual({
      amount: 1000,
      method: "CHECK",
      reference: "CHK-1",
      paidAt: "2026-11-03",
    });
  });

  it("a typed amount stays when the stored one moves", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    const amount = await open();
    fireEvent.change(amount, { target: { value: "700" } });
    await failedSave(50);
    expect(await screen.findByText("This bill will owe $100.00.")).toBeVisible();
    expect(amount).toHaveValue(700);
    fireEvent.change(amount, { target: { value: "" } });
    await userEvent.click(save());
    expect(screen.getByRole("alert")).toHaveTextContent("Enter an amount greater than 0.");
    expect(amount).toHaveValue(null);
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["1100", "$150.00 stays as credit with the supplier.", 0],
    ["900", null, 1],
  ])("typed %s: the credit named is what the save leaves", async (typed, credit, back) => {
    renderWithProviders(<VendorBillDetailPage />);
    fireEvent.change(await open(), { target: { value: typed } });
    await waitFor(() => expect(save()).toBeEnabled());
    expect(screen.queryByText(/stays as credit/)?.textContent ?? null).toBe(credit);
    expect(screen.queryAllByText(/^\$50\.00 of this payment's credit paid bill/)).toHaveLength(
      back,
    );
  });

  const CHANGED = /^This payment or its bill changed while this window was open\./;
  it("changed in another window: Save first shows the new figures and says so, the next Save saves", async () => {
    mockTotal = 500;
    renderWithProviders(<VendorBillDetailPage />);
    const amount = await open();
    expect(await screen.findByText("This bill will owe $300.00.")).toBeVisible();
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/^Notes/), "paid twice");
    [mockTotal, mockMethod] = [700, "ACH"];
    await userEvent.click(save());
    expect(await screen.findByText(CHANGED)).toBeVisible();
    expect(screen.getByText("This bill will owe $100.00.")).toBeVisible();
    expect(amount).toHaveValue(700);
    expect(screen.getByLabelText("Payment method")).toHaveValue("ACH");
    expect(screen.getByLabelText(/^Notes/)).toHaveValue("paid twice");
    expect(mockPatch).not.toHaveBeenCalled();
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() => expect(bodies()).toEqual([{ notes: "paid twice" }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("changed while the removal is asked: it says so before it removes; closing it stops the removal", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const confirm = await screen.findByRole("dialog", { name: "Remove this payment?" });
    const press = within(confirm).getByRole("button", { name: "Remove" });
    await waitFor(() => expect(press).toBeEnabled());
    mockTotal = 700;
    await userEvent.click(press);
    expect(await within(confirm).findByText(CHANGED)).toBeVisible();
    expect(mockDelete).not.toHaveBeenCalled();
    await waitFor(() => expect(press).toBeEnabled());
    fireEvent.click(press);
    fireEvent.keyDown(confirm, { key: "Escape" }); // before the re-read has answered
    await waitFor(() => expect(confirm).not.toBeInTheDocument());
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(mockDelete).not.toHaveBeenCalled();
  });

  const gone = async () => {
    const window_ = await screen.findByRole("dialog", { name: "Payment removed" });
    expect(window_).toHaveTextContent("This payment was removed from the bill");
    expect(window_).not.toHaveTextContent(/will owe|Couldn't/);
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    await userEvent.click(within(window_).getAllByRole("button", { name: "Close" }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  };
  it("removed in another window: an amount is typed", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    const amount = await open();
    mockReadFails = 404;
    fireEvent.change(amount, { target: { value: "600" } });
    await gone();
  });
  it("removed in another window: only the method is changed, then Save", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    await open();
    await userEvent.selectOptions(screen.getByLabelText("Payment method"), "ACH");
    mockReadFails = 404;
    await userEvent.click(save());
    await gone();
    expect(mockPatch).not.toHaveBeenCalled();
  });
  it("removed in another window: this one is opened, or removes it too", async () => {
    mockReadFails = 404;
    renderWithProviders(<VendorBillDetailPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit payment" }));
    await gone();
    mockReadFails = null;
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const confirm = await screen.findByRole("dialog", { name: "Remove this payment?" });
    const press = within(confirm).getByRole("button", { name: "Remove" });
    await waitFor(() => expect(press).toBeEnabled());
    mockReadFails = 404;
    await userEvent.click(press);
    await gone();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("the figures can't be read: no old figure stays, nothing is sent, and Retry brings them back", async () => {
    renderWithProviders(<VendorBillDetailPage />);
    await open();
    await userEvent.selectOptions(screen.getByLabelText("Payment method"), "ACH");
    mockReadFails = 500;
    await userEvent.click(save());
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText(/will owe|stays as credit/)).not.toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
    mockReadFails = null;
    await userEvent.click(retry);
    expect(await screen.findByText(/stays as credit/)).toBeVisible();
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() => expect(bodies()).toEqual([{ method: "ACH" }]));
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
