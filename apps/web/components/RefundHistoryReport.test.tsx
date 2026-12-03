/**
 * W-1503 H-2b: the Refund History report's total is the refunds only. Voided payments and returned checks are listed
 * apart, each with its own total, and never added to "Total Refunds".
 */
import React from "react";
import { render, screen, within } from "@testing-library/react";
import { RefundHistoryReport, type RefundHistoryResponse } from "./RefundHistoryReport";

const mockHook = jest.fn();
jest.mock("@/lib/api/finance", () => ({ useRefundHistory: () => mockHook() }));

const ui = {
  ErrorState: () => <div>error</div>,
  SkeletonRows: () => (
    <tr>
      <td>loading</td>
    </tr>
  ),
  StatusBadge: ({ status }: { status: string }) => <span>{status}</span>,
};

const row = (over: Partial<RefundHistoryResponse["data"][number]>) => ({
  date: "2026-11-20T15:00:00.000Z",
  reference: "R-1",
  customerName: "Acme",
  method: "CASH",
  amount: 0,
  type: "CREDIT_NOTE",
  ...over,
});

const answer = (r: Partial<RefundHistoryResponse>) =>
  mockHook.mockReturnValue({
    data: {
      data: [],
      refundTotal: 0,
      voidedPayments: [],
      voidedTotal: 0,
      returnedChecks: [],
      returnedTotal: 0,
      ...r,
    },
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: jest.fn(),
  });

describe("RefundHistoryReport (H-2b)", () => {
  it("a $1,500 void and a $200 refund: Total Refunds $200; the void is listed apart at $1,500", () => {
    answer({
      data: [row({ reference: "CN-1", amount: 200 })],
      refundTotal: 200,
      voidedPayments: [row({ reference: "PAY-1", amount: 1500, type: "VOID_PAYMENT" })],
      voidedTotal: 1500,
    });
    render(<RefundHistoryReport ui={ui} />);
    expect(screen.getByTestId("refund-total").textContent).toBe("Total Refunds: $200.00");
    const refunds = screen.getByTestId("refund-rows");
    expect(within(refunds).queryByText("PAY-1")).toBeNull();
    expect(within(refunds).getByText("CN-1")).toBeTruthy();
    const voided = screen.getByRole("region", { name: "Voided payments" });
    expect(within(voided).getByText("PAY-1")).toBeTruthy();
    expect(screen.getByTestId("voided-payments-total").textContent).toBe("$1,500.00");
    expect(screen.queryByRole("region", { name: "Returned checks" })).toBeNull();
  });

  it("a bounced check is a returned check, never a refund", () => {
    answer({
      returnedChecks: [
        row({ reference: "PAY-9", amount: 300, method: "CHECK", type: "BOUNCED_CHECK" }),
      ],
      returnedTotal: 300,
    });
    render(<RefundHistoryReport ui={ui} />);
    expect(screen.queryByTestId("refund-total")).toBeNull();
    expect(screen.getByText("No refunds in this period")).toBeTruthy();
    const returned = screen.getByRole("region", { name: "Returned checks" });
    expect(within(returned).getByText("BOUNCED_CHECK")).toBeTruthy();
    expect(screen.getByTestId("returned-checks-total").textContent).toBe("$300.00");
  });

  it("no voids and no bounces: no extra sections", () => {
    answer({ data: [row({ reference: "CN-1", amount: 50 })], refundTotal: 50 });
    render(<RefundHistoryReport ui={ui} />);
    expect(screen.queryByRole("region")).toBeNull();
  });
});
