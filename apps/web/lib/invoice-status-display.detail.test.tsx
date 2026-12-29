import * as React from "react";
import { render, screen } from "@testing-library/react";
import {
  INVOICE_STATUS_LABEL,
  INVOICE_STATUS_TONES,
  INVOICE_STATUS_VALUES,
} from "@routeflow/types";
import {
  INVOICE_STATUS_RIBBON_CLASS,
  InvoiceStatusBadge,
  customerDetailRibbon,
  customerListStatusView,
} from "./invoice-status-display";
import { calendarDaysUntil } from "@/lib/formatting";

/**
 * W-1470 PR-2: the invoice detail ribbon and header badge read the shared tone for staff, and a CUSTOMER keeps exactly
 * what master showed (lead ruling 7210882888). The two oracles below are master's own code, copied here verbatim so a
 * change to a frozen customer view goes red.
 */

// ── Oracle 1: master's ribbon map, `invoices/[id]/page.tsx` StatusRibbon at 4bea37a64a (:245-253). ──
const MASTER_RIBBON: Record<string, { bg: string; text: string; label: string }> = {
  SENT: { bg: "bg-teal-500", text: "text-white", label: "Sent" },
  VIEWED: { bg: "bg-purple-500", text: "text-white", label: "Viewed" },
  PARTIAL: { bg: "bg-yellow-500", text: "text-white", label: "Partial" },
  PAID: { bg: "bg-green-500", text: "text-white", label: "Paid" },
  VOID: { bg: "bg-red-500", text: "text-white", label: "Void" },
  OVERDUE: { bg: "bg-red-500", text: "text-white", label: "Overdue" },
  WRITTEN_OFF: { bg: "bg-stone-500", text: "text-white", label: "Written off" },
};

// ── Oracle 2: master's `renderStatus`, `invoices/page.tsx` at 69eb2e934b (:140-220), as {label, className}. ──
function masterRenderStatus(
  status: string,
  dueDate?: string | null,
): { label: string; className: string } {
  if (status === "PAID") return { label: "Paid", className: "text-success" };
  if (status === "VOID") return { label: "Void", className: "text-navy/40" };
  if (status === "WRITTEN_OFF") return { label: "Written off", className: "text-navy/50" };
  if (status === "DRAFT") return { label: "Draft", className: "text-navy/50" };
  if (status === "SENT") return { label: "Sent", className: "text-brand-600" };
  if (status === "VIEWED") return { label: "Viewed", className: "text-brand-700" };
  const diffDays = calendarDaysUntil(dueDate);
  if (diffDays !== null) {
    if (status === "OVERDUE" || diffDays < 0) {
      const overdueDays = Math.abs(diffDays);
      const by = overdueDays > 0 ? ` by ${overdueDays} day${overdueDays !== 1 ? "s" : ""}` : "";
      if (status === "PARTIAL")
        return { label: `Partial · Overdue${by}`, className: "text-danger" };
      return { label: `Overdue${by}`, className: "text-danger" };
    }
    if (diffDays === 0) {
      if (status === "PARTIAL") return { label: "Partial · Due today", className: "text-warning" };
      return { label: "Due today", className: "text-warning" };
    }
    if (status === "PARTIAL") {
      return {
        label: `Partial · Due in ${diffDays} day${diffDays !== 1 ? "s" : ""}`,
        className: "text-warning",
      };
    }
    return {
      label: `Due in ${diffDays} day${diffDays !== 1 ? "s" : ""}`,
      className: "text-brand-600",
    };
  }
  const labels: Record<string, string> = {
    SENT: "Sent",
    VIEWED: "Viewed",
    PARTIAL: "Partial",
    OVERDUE: "Overdue",
  };
  const colors: Record<string, string> = {
    SENT: "text-brand-600",
    VIEWED: "text-brand-700",
    PARTIAL: "text-warning",
    OVERDUE: "text-danger",
  };
  return { label: labels[status] ?? status, className: colors[status] ?? "text-navy/50" };
}

describe("INVOICE_STATUS_RIBBON_CLASS (S-9)", () => {
  it("every tone has a solid background with white text", () => {
    for (const tone of INVOICE_STATUS_TONES) {
      expect({ tone, cls: INVOICE_STATUS_RIBBON_CLASS[tone] }).toEqual({
        tone,
        cls: expect.stringMatching(/^bg-[a-z]+-\d{3} text-white$/),
      });
    }
  });

  it("info, warning, danger and success are four different colours", () => {
    const four = ["info", "warning", "danger", "success"] as const;
    expect(new Set(four.map((t) => INVOICE_STATUS_RIBBON_CLASS[t])).size).toBe(4);
  });
});

describe("InvoiceStatusBadge (S-9, F4)", () => {
  const variantOf = (el: HTMLElement) =>
    /bg-info-bg/.test(el.className)
      ? "info"
      : /bg-warning-bg/.test(el.className)
        ? "warning"
        : /bg-danger-bg/.test(el.className)
          ? "danger"
          : /bg-success-bg/.test(el.className)
            ? "success"
            : /bg-sunken/.test(el.className)
              ? "neutral"
              : "?";

  const staffCases: [string, string, string][] = [
    ["SENT", "info", "Issued"],
    ["VIEWED", "info", "Viewed"],
    ["PARTIAL", "warning", "Partial"],
    ["OVERDUE", "danger", "Overdue"],
    ["PAID", "success", "Paid"],
    ["VOID", "neutral", "Void"],
    ["WRITTEN_OFF", "neutral", "Written off"],
    ["DRAFT", "neutral", "Draft"],
  ];

  it.each(staffCases)(
    "staff %s reads the shared tone (%s) and the staff word",
    (status, variant, word) => {
      render(<InvoiceStatusBadge status={status} staff />);
      const el = screen.getByTestId("invoice-status-badge");
      expect({ variant: variantOf(el), word: el.textContent }).toEqual({ variant, word });
      expect(el).toHaveAttribute("data-invoice-status", status);
    },
  );

  it("a staff badge's word is the shared staff word for every status", () => {
    for (const status of INVOICE_STATUS_VALUES) {
      const { unmount } = render(<InvoiceStatusBadge status={status} staff />);
      expect(screen.getByTestId("invoice-status-badge").textContent).toBe(
        INVOICE_STATUS_LABEL[status],
      );
      unmount();
    }
  });

  // A customer keeps master's `<Badge status>` (STATUS_MAP): Sent is amber there.
  it.each([
    ["SENT", "warning", "Sent"],
    ["VOID", "neutral", "Void"],
    ["VIEWED", "info", "Viewed"],
  ])("a customer's %s badge is master's Badge (%s)", (status, variant, word) => {
    render(<InvoiceStatusBadge status={status} staff={false} />);
    const el = screen.getByTestId("invoice-status-badge");
    expect({ variant: variantOf(el), word: el.textContent }).toEqual({ variant, word });
  });
});

describe("customerDetailRibbon: master's ribbon, frozen for customers (ruling 7210882888)", () => {
  it("equals master's map for every status; Draft and an unknown status get none", () => {
    for (const status of [...INVOICE_STATUS_VALUES, "SOMETHING_NEW"]) {
      const m = MASTER_RIBBON[status];
      expect({ status, ribbon: customerDetailRibbon(status) }).toEqual({
        status,
        ribbon: m ? { className: `${m.bg} ${m.text}`, label: m.label } : null,
      });
    }
  });
});

describe("customerListStatusView equals master's renderStatus (N1, R-356d)", () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date("2026-11-27T12:00:00") }));
  afterEach(() => jest.useRealTimers());

  // Local calendar days around the fake clock's day (the customer list reads the browser's day, as master did).
  const DUES: [string, string | null][] = [
    ["none", null],
    ["past", "2026-11-17"],
    ["yesterday", "2026-11-26"],
    ["today", "2026-11-27"],
    ["tomorrow", "2026-11-28"],
    ["future", "2026-12-09"],
  ];

  it("8 statuses × 6 due days give master's word and class", () => {
    const diffs: string[] = [];
    for (const status of INVOICE_STATUS_VALUES) {
      for (const [name, due] of DUES) {
        const got = customerListStatusView(status, due);
        const want = masterRenderStatus(status, due);
        if (got.label !== want.label || got.className !== want.className) {
          diffs.push(`${status}/${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
        }
      }
    }
    expect(diffs).toEqual([]);
  });

  it("the oracle itself reads the fake day (the table is not vacuous)", () => {
    expect(masterRenderStatus("PARTIAL", "2026-11-27").label).toBe("Partial · Due today");
    expect(masterRenderStatus("SENT", "2026-11-17").label).toBe("Sent");
    expect(masterRenderStatus("OVERDUE", "2026-11-26").label).toBe("Overdue by 1 day");
  });
});
