import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { Badge } from "@routeflow/ui/web";
import { emailedOf, type InvoiceSendStateName } from "@routeflow/types/invoice-send-state";
import { renderInvoiceStatus } from "@/app/(dashboard)/customers/[id]/invoice-status-badge";
import { StatusRibbon } from "@/app/(dashboard)/invoices/[id]/StatusRibbon";
import { OrderInvoiceStatusLine } from "@/app/(dashboard)/orders/[id]/_components/OrderInvoiceStatusLine";
import { historyCsvRows } from "./customer-invoice-history";
import {
  InvoiceStatusBadge,
  InvoiceStatusLegend,
  InvoiceStatusPill,
  InvoiceStatusText,
  invoiceTwoFactInput,
} from "./invoice-status-display";

jest.mock("@/lib/tenant-timezone", () => ({ useTenantToday: () => "2026-12-29" }));

/** W-3600 part C: staff read "Issued" until an email really went out, then "Sent" (rows C1 to C4, C8, C11, C12). */
const DAY = "2026-12-29";
const inv = {
  status: "SENT",
  total: 100,
  balanceDue: 100,
  isOverdue: false,
  dueDate: "2027-01-28",
};
const word = (over: object, emailed?: boolean | null) => {
  const { container, unmount } = render(
    <InvoiceStatusText {...inv} {...over} tenantDay={DAY} emailed={emailed} />,
  );
  const text = container.textContent;
  unmount();
  return text;
};
const late = { isOverdue: true, dueDate: "2026-12-27" };

it.each([
  ["C1 issued, not emailed", {}, false, "Issued · Due in 30 days"],
  ["C2 issued and emailed", {}, true, "Sent · Due in 30 days"],
  ["C3 not emailed, 2 days late", late, false, "Issued · Overdue by 2 days"],
  ["C4 40.00 paid", { status: "PARTIAL", balanceDue: 60 }, false, "Partial · Due in 30 days"],
  ["C4 all paid", { status: "PAID", balanceDue: 0 }, false, "Paid"],
  ["C11 the old server says nothing", {}, undefined, "Issued · Due in 30 days"],
])("%s", (_name, over, emailed, expected) => {
  expect(word(over, emailed)).toBe(expected);
});

it.each<[InvoiceSendStateName, boolean]>([
  ["never", false],
  ["markedSentNotEmailed", false],
  ["unchanged", true],
  ["changedSinceSent", true], // C10
  ["sentBeforeTracking", true],
])("the detail read's %s means emailed: %s", (state, emailed) => {
  expect(emailedOf({ state, lastSentAt: null, lastSentTo: null })).toBe(emailed);
  expect(emailedOf(undefined)).toBeNull();
});

it.each([
  [true, "Sent"],
  [false, "Issued"],
])("C12 emailed %s: every staff screen says %s", (emailed, expected) => {
  const other = emailed ? "Issued" : "Sent";
  const one = { ...inv, emailed };
  const state = emailed ? ("unchanged" as const) : ("markedSentNotEmailed" as const);
  const detail = invoiceTwoFactInput(
    { ...inv, sendState: { state, lastSentAt: null, lastSentTo: null } },
    DAY,
  );
  const screens: Record<string, React.ReactElement> = {
    list: <InvoiceStatusText {...one} tenantDay={DAY} />,
    shipments: <InvoiceStatusText status="SENT" emailed={emailed} />,
    dashboard: <InvoiceStatusBadge status="SENT" staff twoFact={invoiceTwoFactInput(one, DAY)} />,
    "detail and payment page": <InvoiceStatusBadge status="SENT" staff twoFact={detail} />,
    ribbon: <StatusRibbon status="SENT" staff twoFact={detail} />,
    order: <OrderInvoiceStatusLine status="SENT" staff facts={one} />,
    customer: <>{renderInvoiceStatus("SENT", one.dueDate, { emailed, tenantDay: DAY })}</>,
    reports: <InvoiceStatusPill status="SENT" emailed={emailed} />,
  };
  for (const [name, el] of Object.entries(screens)) {
    const { container, unmount } = render(el);
    expect(`${name}: ${container.textContent}`).toContain(expected);
    expect(`${name}: ${container.textContent}`).not.toContain(other);
    unmount();
  }
  const row = historyCsvRows([{ ...one, invoiceNumber: "INV-1" } as never], DAY)[0];
  expect(row[row.length - 1]).toBe(expected);
});

it("C6 the customer's own badge and ribbon keep Sent", () => {
  const { container } = render(
    <>
      <InvoiceStatusBadge status="SENT" staff={false} />
      <StatusRibbon status="SENT" staff={false} />
    </>,
  );
  expect(container.textContent).toBe("SentSent");
});

it("C8 the shared Badge of a purchase order or an estimate keeps Sent", () => {
  render(<Badge status="SENT" />);
  expect(screen.getByText("Sent")).toBeInTheDocument();
});

it("the status key has both words", () => {
  render(<InvoiceStatusLegend />);
  expect(screen.getByText("Issued (Sent once emailed)")).toBeInTheDocument();
});
