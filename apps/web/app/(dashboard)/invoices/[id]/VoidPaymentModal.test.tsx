import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import type { PaymentVoidImpact } from "@routeflow/types";
import { VoidPaymentModal } from "./VoidPaymentModal";

/**
 * W-1503 K2w: a payment whose receipt kept credit (`impact.reasonRequired`) asks why: two choices, the plain one
 * pre-selected, and the confirm hands the choice up. Any other payment is unchanged: no choice, no reason sent. A read
 * that is loading or has failed keeps Confirm off (a failed read offers Try again). "Wrong invoice" is off on a check
 * that has not cleared, because the server refuses it.
 */
let mockRead: Record<string, unknown> = {};
const mockRefetch = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  usePaymentVoidImpact: () => ({
    isFetching: false,
    isError: false,
    refetch: mockRefetch,
    ...mockRead,
  }),
}));

const impact = (over: Partial<PaymentVoidImpact> = {}): PaymentVoidImpact => ({
  reasonRequired: true,
  useCount: 1,
  invoiceCount: 1,
  uses: [],
  credit: 30,
  unspent: 30,
  receiptLegs: [],
  tooWide: false,
  reconciled: true,
  maxUses: 10,
  ...over,
});
const cash = { id: "p1", amount: 50, method: "CASH", checkStatus: null } as const;

function open(payment: React.ComponentProps<typeof VoidPaymentModal>["payment"] = cash) {
  const onConfirm = jest.fn();
  renderWithProviders(
    <VoidPaymentModal
      isOpen
      onClose={jest.fn()}
      onConfirm={onConfirm}
      payment={payment}
      invoiceId="inv-1"
      isPending={false}
    />,
  );
  return onConfirm;
}
const voidButton = () => screen.getByRole("button", { name: "Void payment" });

describe("VoidPaymentModal (W-1503 K2w)", () => {
  beforeEach(() => {
    mockRead = {};
    mockRefetch.mockClear();
  });

  it("a payment with no kept credit shows no choice and confirms with no reason", () => {
    mockRead = { data: impact({ reasonRequired: false }) };
    const onConfirm = open();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    fireEvent.click(voidButton());
    expect(onConfirm).toHaveBeenCalledWith(undefined);
  });

  it("a payment that hasn't counted yet: the balance stays, and no Record again is promised (W-3635)", () => {
    mockRead = { data: impact({ reasonRequired: false }) };
    open({ ...cash, method: "CHECK", checkStatus: "RECORDED", status: "DRAFT" });
    expect(
      screen.getByText(
        "This payment hasn't counted yet, so the balance due doesn't change. It stays on the invoice, struck through.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/goes back up|Record again/)).toBeNull();
  });

  it("a payment that counted: the balance goes back up, as before", () => {
    mockRead = { data: impact({ reasonRequired: false }) };
    open({ ...cash, status: "PAID" });
    expect(screen.getByText(/the balance due goes back up/)).toBeInTheDocument();
  });

  it("a payment that kept credit asks why, with the plain void pre-selected", () => {
    mockRead = { data: impact() };
    const onConfirm = open();
    const staff = screen.getByRole("radio", { name: /never arrived/i }) as HTMLInputElement;
    const wrong = screen.getByRole("radio", { name: /wrong invoice/i }) as HTMLInputElement;
    expect(staff.checked).toBe(true);
    expect(wrong.checked).toBe(false);
    expect(screen.getByText(/left \$30\.00 of credit/i)).toBeInTheDocument();
    fireEvent.click(voidButton());
    expect(onConfirm).toHaveBeenCalledWith("STAFF_VOID");
  });

  it("credit already paid back: says it will be owed again, only when the money never arrived (W-3415)", () => {
    mockRead = { data: impact({ paidOut: 20, paidOutBillable: true }) };
    open();
    const line = /\$20\.00 of this credit was already paid back.*on a new invoice/;
    expect(screen.getByText(line)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/wrong invoice/i));
    expect(screen.queryByText(line)).not.toBeInTheDocument();
  });

  it("sends MISAPPLIED when staff pick the wrong-invoice choice", () => {
    mockRead = { data: impact() };
    const onConfirm = open();
    fireEvent.click(screen.getByRole("radio", { name: /wrong invoice/i }));
    fireEvent.click(voidButton());
    expect(onConfirm).toHaveBeenCalledWith("MISAPPLIED");
  });

  it("waits for the read: no confirm while the impact is loading", () => {
    mockRead = { isFetching: true };
    open();
    expect(voidButton()).toBeDisabled();
  });

  it("a failed read keeps Confirm off, says so, and Try again reads again", () => {
    mockRead = { isError: true };
    open();
    expect(voidButton()).toBeDisabled();
    expect(screen.getByRole("alert").textContent).toMatch(
      /couldn't check whether this payment left credit/i,
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it("a stale answer is never shown while a fresh read is in flight", () => {
    mockRead = { data: impact(), isFetching: true };
    open();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(voidButton()).toBeDisabled();
  });

  it("wrong invoice is off, with its reason, on a check that has not cleared", () => {
    mockRead = { data: impact() };
    open({ id: "p1", amount: 50, method: "CHECK", checkStatus: "DEPOSITED" });
    expect(screen.getByRole("radio", { name: /wrong invoice/i })).toBeDisabled();
    expect(screen.getByText(/hasn't cleared yet/i)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^The money never arrived/ })).toBeEnabled();
  });

  it("wrong invoice stays on for a cleared check", () => {
    mockRead = { data: impact() };
    open({ id: "p1", amount: 50, method: "CHECK", checkStatus: "CLEARED" });
    expect(screen.getByRole("radio", { name: /wrong invoice/i })).toBeEnabled();
  });
});
