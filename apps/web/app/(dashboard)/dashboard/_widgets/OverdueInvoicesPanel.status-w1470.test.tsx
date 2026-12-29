import * as React from "react";
import { invoiceStatusTone } from "@routeflow/types";
import { renderWithProviders, screen } from "@/test-utils/render";
import { OverdueInvoicesPanel } from "./OverdueInvoicesPanel";

/**
 * W-1470: the dashboard Overdue panel reads the ONE two-fact status rule. Overdue only when the server says so; a part
 * payment keeps its Partial word; the tenant's day gives the count; an unknown day claims no count.
 */
let mockTenantDay: string | undefined;
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => mockTenantDay,
}));

const inv = (o: Record<string, unknown> = {}) =>
  ({
    id: "i1",
    invoiceNumber: "INV-1",
    status: "OVERDUE",
    total: 100,
    balanceDue: 100,
    isOverdue: true,
    dueDate: "2026-12-01T00:00:00.000Z",
    customer: { businessName: "Acme Foods" },
    ...o,
  }) as never;

const render = (invoices: unknown[], extra: Record<string, unknown> = {}) =>
  renderWithProviders(
    <OverdueInvoicesPanel
      invoices={invoices as never[]}
      totalCount={invoices.length}
      isLoading={false}
      {...extra}
    />,
  );

beforeEach(() => {
  mockTenantDay = "2026-12-11";
});

describe("OverdueInvoicesPanel: the shared status rule (W-1470)", () => {
  it("a part-paid stored OVERDUE the server calls overdue reads Partial and the count", () => {
    render([inv({ balanceDue: 40 })]);
    expect(screen.getByText("Partial · Overdue by 10 days")).toBeInTheDocument();
  });

  it("stored OVERDUE but the server says not overdue: no Overdue time fact", () => {
    render([inv({ isOverdue: false })]);
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent(/^Issued$/);
  });

  it("the tenant day unknown: the word with no day count, no crash", () => {
    mockTenantDay = undefined;
    render([inv()]);
    expect(screen.getByText("Issued · Overdue")).toBeInTheDocument();
  });

  it("a read without the server's two figures keeps the stored word", () => {
    render([inv({ balanceDue: undefined, isOverdue: undefined })]);
    expect(screen.getByText("Overdue")).toBeInTheDocument();
  });

  it("the badge tone is the shared Overdue tone", () => {
    render([inv()]);
    expect(screen.getByTestId("invoice-status-badge")).toHaveAttribute(
      "data-tone",
      invoiceStatusTone("OVERDUE"),
    );
  });

  it("empty, loading and failed states still render", () => {
    const { unmount } = render([]);
    expect(screen.getByText("No overdue invoices")).toBeInTheDocument();
    unmount();
    const l = render([], { isLoading: true });
    expect(screen.getByTestId("list-skeleton")).toBeInTheDocument();
    l.unmount();
    render([], { failed: true });
    expect(screen.getByText("Couldn't load overdue invoices")).toBeInTheDocument();
  });
});

describe("OverdueInvoicesPanel: narrow screens (W-1470 F1)", () => {
  it("a row wraps and the name column keeps a minimum width, so the name and View stay visible", () => {
    render([inv()]);
    const row = screen.getByRole("listitem");
    expect(row.className).toContain("flex-wrap");
    const name = screen.getByText("Acme Foods").parentElement as HTMLElement;
    expect(name.className).toMatch(/min-w-\[10rem\]/);
    expect(name.className).not.toContain("min-w-0");
    expect(screen.getByRole("link", { name: "View" })).toBeInTheDocument();
  });
});
