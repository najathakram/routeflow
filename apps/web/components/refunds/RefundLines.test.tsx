import * as React from "react";
import { render, screen } from "@testing-library/react";
import type { RefundHistoryLine } from "@routeflow/types";
import { RefundLines } from "./RefundLines";
import { useMoneyTabRefund } from "@/lib/api/refunds";
import { refundHow } from "@routeflow/types";
import { refundLineText } from "@/lib/refund-line";

// A tenant west of UTC: 03:30Z on Dec 15 is still the evening of Dec 14 for the business.
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZone: () => "America/Chicago",
}));

const line = (o: Partial<RefundHistoryLine> = {}): RefundHistoryLine => ({
  id: "r1",
  status: "PAID",
  amount: 40,
  tender: "CHECK",
  reference: "1042",
  at: "2026-12-15T03:30:00.000Z",
  by: "Pat",
  ...o,
});

describe("SA-1552 PR5: one line per refund", () => {
  it("reads 'Refunded $40.00 by check 1042 · Pat · Dec 14, 2026' (the business's day)", () => {
    render(<RefundLines lines={[line()]} />);
    expect(screen.getByText("Refunded $40.00 by check 1042 · Pat · Dec 14, 2026")).toBeTruthy();
  });

  it("cash reads 'in cash' with no reference; every tender names how it left", () => {
    expect(refundLineText(line({ tender: "CASH", reference: null }), "America/Chicago")).toBe(
      "Refunded $40.00 in cash · Pat · Dec 14, 2026",
    );
    expect(refundHow("ZELLE", "Z-9")).toBe("by Zelle Z-9");
    expect(refundHow("ACH", "T-1")).toBe("by bank transfer T-1");
    expect(refundHow("CREDIT_CARD", "x")).toBe("by card x");
    expect(refundHow("OTHER", null)).toBe("by other payment");
  });

  it("two refunds from one credit are two lines", () => {
    render(
      <RefundLines
        lines={[line(), line({ id: "r2", amount: 10, tender: "CASH", reference: null })]}
      />,
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("a cancelled refund says so and has no 'Refunded' word", () => {
    render(<RefundLines lines={[line({ status: "CANCELLED" })]} />);
    expect(screen.getByText(/^Refund of \$40\.00 cancelled/)).toBeTruthy();
    expect(screen.queryByText(/^Refunded/)).toBeNull();
  });

  it("with no zone yet the day is left off, never shown on the browser's clock", () => {
    expect(refundLineText(line(), undefined)).toBe("Refunded $40.00 by check 1042 · Pat");
  });

  it("no refunds draws nothing, so a credit with none reads as before", () => {
    const { container } = render(<RefundLines lines={[]} />);
    expect(container.innerHTML).toBe("");
    const none = render(<RefundLines lines={undefined} />);
    expect(none.container.innerHTML).toBe("");
  });
});

describe("useMoneyTabRefund (R-3328 / R-3329)", () => {
  const adv = (id: string, balance: number, available = true) =>
    ({ id, balance, available }) as never;
  const run = (advances: unknown[], noteCredit: number, may = true) => {
    const openSheet = jest.fn();
    const toBilling = jest.fn();
    let out: ReturnType<typeof useMoneyTabRefund> | undefined;
    const Probe = () => {
      out = useMoneyTabRefund({
        may,
        advances: advances as never,
        noteCredit,
        openSheet,
        toBilling,
      });
      return null;
    };
    render(<Probe />);
    return { out: out!, openSheet, toBilling };
  };

  it("one advance and no open credit memo opens the sheet on it", () => {
    const r = run([adv("a", 5), adv("b", 0), adv("c", 9, false)], 0);
    expect(r.out.label).toBe("Refund");
    r.out.onClick?.();
    expect(r.openSheet).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
    expect(r.toBilling).not.toHaveBeenCalled();
    expect(r.out.memoNote).toBe(false);
  });

  it("one advance plus an open credit memo goes to Billing, says so, and points at the memos", () => {
    jest.useFakeTimers();
    document.body.innerHTML = "<h3>Advance payments</h3>";
    const r = run([adv("a", 5)], 50);
    expect(r.out.label).toBe("Refund a credit\u2026");
    r.out.onClick?.();
    jest.runAllTimers();
    expect(r.toBilling).toHaveBeenCalledTimes(1);
    expect(r.openSheet).not.toHaveBeenCalled();
    expect(document.activeElement?.textContent).toBe("Advance payments");
    expect(r.out.memoNote).toBe(true);
    jest.useRealTimers();
  });

  it("several advances go to Billing", () => {
    const r = run([adv("a", 5), adv("b", 6)], 0);
    expect(r.out.label).toBe("Refund a credit\u2026");
    r.out.onClick?.();
    expect(r.toBilling).toHaveBeenCalledTimes(1);
  });

  it("memos only: no button, only the pointer; no advance, or no right to refund: nothing", () => {
    const memos = run([], 50);
    expect(memos.out.onClick).toBeUndefined();
    expect(memos.out.memoNote).toBe(true);
    const none = run([adv("a", 5)], 50, false);
    expect(none.out.onClick).toBeUndefined();
    expect(none.out.memoNote).toBe(false);
  });
});
