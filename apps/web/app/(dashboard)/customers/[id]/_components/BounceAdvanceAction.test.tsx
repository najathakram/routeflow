import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import type { AdvancePaymentHistoryRow } from "@/lib/api/customers";
import { AdvanceRowActions, BounceAdvanceAction } from "./BounceAdvanceAction";

let mayFinance = true;
const mutate = jest.fn();
let impact: { data?: unknown; isError?: boolean } = {};
const toast = jest.fn();

jest.mock("@/lib/api/refunds", () => ({ useMayRefundMoney: () => mayFinance }));
jest.mock("@/lib/api/customers", () => ({
  useAdvanceBounceImpact: () => ({ ...impact, refetch: jest.fn() }),
  useBounceAdvance: () => ({ mutate, isPending: false }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));

const row = (over: Partial<AdvancePaymentHistoryRow> = {}) =>
  ({
    id: "ap-1",
    customerId: "c-1",
    amount: 500,
    balance: 300,
    method: "CHECK",
    reference: "1234",
    createdAt: "2026-11-20T15:00:00.000Z",
    available: true,
    unavailableReason: null,
    bounceable: true,
    ...over,
  }) as unknown as AdvancePaymentHistoryRow;

const IMPACT = {
  reasonRequired: false,
  useCount: 1,
  invoiceCount: 1,
  uses: [
    { paymentId: "p1", invoiceId: "i1", invoiceNumber: "INV-7", amount: 200, writtenOff: false },
  ],
  credit: 500,
  unspent: 300,
  receiptLegs: [],
  tooWide: false,
  reconciled: true,
  maxUses: 100,
};

beforeEach(() => {
  mayFinance = true;
  impact = { data: IMPACT };
  mutate.mockReset();
  toast.mockReset();
});

describe("BounceAdvanceAction", () => {
  it("shows the button only on a bounceable row for a person who may handle money", () => {
    const { rerender } = renderWithProviders(
      <BounceAdvanceAction customerId="c-1" advance={row()} />,
    );
    expect(screen.getByRole("button", { name: /mark check 1234 bounced/i })).toBeInTheDocument();
    mayFinance = false;
    rerender(<BounceAdvanceAction customerId="c-1" advance={row()} />);
    expect(screen.queryByRole("button", { name: /bounced/i })).not.toBeInTheDocument();
    mayFinance = true;
    rerender(<BounceAdvanceAction customerId="c-1" advance={row({ bounceable: false })} />);
    expect(screen.queryByRole("button", { name: /bounced/i })).not.toBeInTheDocument();
  });

  it("a bounced row says so and offers neither action", () => {
    renderWithProviders(
      <AdvanceRowActions
        customerId="c-1"
        advance={row({ checkBounced: true, bounceable: false, balance: 0 })}
        mayRefund
        onRefund={jest.fn()}
      />,
    );
    expect(screen.getByText("Check bounced · credit removed")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("the dialog names the amount, the invoices that reopen and that it cannot be undone; Cancel writes nothing", () => {
    renderWithProviders(<BounceAdvanceAction customerId="c-1" advance={row()} />);
    fireEvent.click(screen.getByRole("button", { name: /mark check 1234 bounced/i }));
    expect(screen.getByText("Mark this check as bounced?")).toBeInTheDocument();
    expect(screen.getByText(/The \$500\.00 credit from check 1234/)).toBeInTheDocument();
    expect(
      screen.getByText(/\$200\.00 already applied to INV-7 will show as owed again/),
    ).toBeInTheDocument();
    expect(screen.getByText(/This can.t be undone/)).toBeInTheDocument();
    expect(screen.getByText(/add it to an invoice/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mutate).not.toHaveBeenCalled();
  });

  it("a partly refunded advance says the customer owes the refunded amount again", () => {
    impact = { data: { ...IMPACT, paidOut: 200, paidOutBillable: true } };
    renderWithProviders(<BounceAdvanceAction customerId="c-1" advance={row()} />);
    fireEvent.click(screen.getByRole("button", { name: /mark check 1234 bounced/i }));
    expect(screen.getByText(/\$200\.00 of this credit was already paid back/)).toBeInTheDocument();
    expect(screen.getByText(/owe it again, on a new invoice/)).toBeInTheDocument();
    expect(screen.queryByText(/not recovered/)).not.toBeInTheDocument();
  });

  it("a customer who can't be billed: the dialog says no invoice is made", () => {
    impact = { data: { ...IMPACT, paidOut: 200, paidOutBillable: false } };
    renderWithProviders(<BounceAdvanceAction customerId="c-1" advance={row()} />);
    fireEvent.click(screen.getByRole("button", { name: /mark check 1234 bounced/i }));
    expect(screen.getByText(/can't be billed, so no invoice is made/)).toBeInTheDocument();
  });

  it.each([
    [{ id: "i9", invoiceNumber: "INV-9" }, "$200.00 that was paid back is owed again on INV-9."],
    [null, "$200.00 that was paid back is not billed: this customer can't be billed."],
  ])("the toast says where the refunded money is now (%j)", (invoice, description) => {
    renderWithProviders(<BounceAdvanceAction customerId="c-1" advance={row()} />);
    fireEvent.click(screen.getByRole("button", { name: /mark check 1234 bounced/i }));
    fireEvent.click(screen.getByRole("button", { name: "Mark bounced" }));
    mutate.mock.calls[0][1].onSuccess({
      reopenedInvoiceCount: 0,
      paidBack: { amount: 200, invoice },
    });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ description }));
  });

  it("an already-bounced refusal (409 ADVANCE_REVERSED) toasts fixed copy, not the server text", () => {
    renderWithProviders(<BounceAdvanceAction customerId="c-1" advance={row()} />);
    fireEvent.click(screen.getByRole("button", { name: /mark check 1234 bounced/i }));
    fireEvent.click(screen.getByRole("button", { name: "Mark bounced" }));
    mutate.mock.calls[0][1].onError({
      response: {
        status: 409,
        data: { code: "ADVANCE_REVERSED", message: "raw server text" },
      },
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "This check is already marked bounced.",
        variant: "error",
      }),
    );
  });

  it("Mark bounced sends once and the toast names the reopened invoices", async () => {
    renderWithProviders(<BounceAdvanceAction customerId="c-1" advance={row()} />);
    fireEvent.click(screen.getByRole("button", { name: /mark check 1234 bounced/i }));
    fireEvent.click(screen.getByRole("button", { name: "Mark bounced" }));
    fireEvent.click(screen.getByRole("button", { name: "Mark bounced" }));
    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
    expect(mutate.mock.calls[0][0]).toEqual({ advanceId: "ap-1" });
    // The count is the bounce's own result (2), not the earlier impact read (1).
    mutate.mock.calls[0][1].onSuccess({ reopenedInvoiceCount: 2 });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Check marked bounced. 2 invoices reopened." }),
    );
  });
});
