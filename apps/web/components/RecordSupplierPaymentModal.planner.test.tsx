import * as React from "react";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { RecordSupplierPaymentModal } from "./RecordSupplierPaymentModal";

/**
 * W-1503 A5b (B1024): the supplier Record payment dialog pre-fills through the ONE payment planner
 * (`@routeflow/pricing` planAllocation, bills through billAllocationTarget), caps every row at what the bill
 * still owes (the shared clampAllocationInput, as the customer dialogs do since B1002), and keeps its sum block.
 *
 * Bills: BILL-U has no bill date (created Nov 20); BILL-E is dated Nov 1; BILL-M is dated Nov 10 and part paid.
 * The planner orders E, M, U (an undated bill sorts by its createdAt, never first). The local sort this replaces
 * put the undated bill FIRST ("" sorts before any date), so $30 went to BILL-U.
 */
const mockMutateAsync = jest.fn();
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZone: () => "America/Chicago",
  tenantTodayIso: () => "2026-12-03",
  useResyncOnZone: () => {},
}));
const bill = (
  id: string,
  billNumber: string,
  billDate: string | null,
  createdAt: string,
  totalOwed: string,
  totalPaid: string,
) => ({ id, billNumber, billDate, createdAt, totalOwed, totalPaid, status: "OPEN" });
jest.mock("@/lib/api/vendor-bills", () => ({
  useVendorBills: () => ({
    data: {
      data: [
        bill("b-u", "BILL-U", null, "2026-11-20T10:00:00.000Z", "40.00", "0.00"),
        bill("b-m", "BILL-M", "2026-11-10", "2026-11-10T09:00:00.000Z", "100.00", "30.00"),
        bill("b-e", "BILL-E", "2026-11-01", "2026-11-01T09:00:00.000Z", "25.00", "0.00"),
      ],
    },
  }),
}));
jest.mock("@/lib/api/supplier-payments", () => ({
  ...jest.requireActual("@/lib/api/supplier-payments"),
  useRecordSupplierPayment: () => ({ mutateAsync: mockMutateAsync, isPending: false }),
}));

const open = () =>
  renderWithProviders(
    <RecordSupplierPaymentModal
      supplierId="sup-1"
      supplierName="Acme Supply"
      onClose={jest.fn()}
    />,
  );
const paid = (v: string) =>
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: v } });
/** The Applied input on the row for this bill number. */
const applied = (billNumber: string) =>
  within(screen.getByText(billNumber).closest("tr") as HTMLElement).getByRole("spinbutton");
const billOrder = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map(
      (r) =>
        within(r)
          .getByText(/^BILL-/)
          .textContent?.match(/^BILL-[A-Z]/)?.[0],
    );

beforeEach(() => {
  jest.clearAllMocks();
  mockMutateAsync.mockResolvedValue({});
});

describe("supplier payment dialog on the one planner (W-1503 A5b, B1024)", () => {
  it("lists bills in the planner's order: an undated bill by its createdAt, never first [local sort: U, E, M]", () => {
    open();
    expect(billOrder()).toEqual(["BILL-E", "BILL-M", "BILL-U"]);
  });

  it("pre-fills $30 as E 25, M 5, U nothing [local sort: U gets all 30]", () => {
    open();
    paid("30");
    expect(applied("BILL-E")).toHaveValue(25);
    expect(applied("BILL-M")).toHaveValue(5);
    expect(applied("BILL-U")).toHaveValue(null);
  });

  it("records what the planner placed: E 25 and M 5 of a $30 payment [local sort: U 30]", async () => {
    open();
    paid("30");
    fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
    await screen.findByText("BILL-E"); // the dialog stays mounted; onClose is a mock
    expect(mockMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        supplierId: "sup-1",
        totalAmount: 30,
        allocations: [
          { vendorBillId: "b-e", amount: 25 },
          { vendorBillId: "b-m", amount: 5 },
        ],
      }),
    );
  });

  it("caps a typed row at what the bill still owes, and a negative at 0 [no clamp: 999 stays]", () => {
    open();
    paid("500");
    fireEvent.change(applied("BILL-M"), { target: { value: "999" } });
    expect(applied("BILL-M")).toHaveValue(70);
    fireEvent.change(applied("BILL-E"), { target: { value: "-4" } });
    expect(applied("BILL-E")).toHaveValue(0);
  });

  it("keeps an in-range value exactly as typed while typing", () => {
    open();
    paid("500");
    fireEvent.change(applied("BILL-M"), { target: { value: "12.5" } });
    expect(applied("BILL-M")).toHaveValue(12.5);
  });

  it("sum block: rows above the amount paid show the warning and Record payment is disabled", () => {
    open();
    paid("30");
    fireEvent.change(applied("BILL-M"), { target: { value: "20" } });
    expect(screen.getByText(/Allocated more than paid/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Record payment" })).toBeDisabled();
  });

  it("a negative amount paid pre-fills nothing and does not throw [the planner refuses a negative total]", () => {
    open();
    paid("-5");
    expect(applied("BILL-E")).toHaveValue(null);
  });
});
