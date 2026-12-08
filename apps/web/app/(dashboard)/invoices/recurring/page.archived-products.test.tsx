import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import RecurringInvoicesPage from "./page";

/** B351: staff see the template's archived products beside the last run, worded true at read time. */
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));

const row = (id: string, archivedProducts?: { id: string; name: string }[]) => ({
  id,
  name: `Template ${id}`,
  isActive: true,
  frequency: "MONTHLY",
  dayOfMonth: 1,
  nextRunAt: "2026-11-01T00:00:00.000Z",
  lastRunAt: "2026-10-01T10:00:00.000Z",
  lastRunStatus: "SUCCESS",
  customer: { businessName: "Acme Foods" },
  items: [],
  archivedProducts,
});
let rows: any[] = [];
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useRecurringInvoices: () => ({ isLoading: false, data: rows }),
  useDeactivateRecurringInvoice: () => ({ mutate: jest.fn() }),
  useActivateRecurringInvoice: () => ({ mutate: jest.fn() }),
  useRunRecurringInvoice: () => ({ mutate: jest.fn(), isPending: false }),
}));

describe("recurring template card: archived products", () => {
  it("names the products archived now, never what a run billed", () => {
    rows = [
      row("a", [
        { id: "p1", name: "Widget" },
        { id: "p2", name: "Gadget" },
      ]),
    ];
    renderWithProviders(<RecurringInvoicesPage />);
    expect(screen.getByText(/Archived products on this template: Widget, Gadget/)).toBeTruthy();
    expect(screen.queryByText(/billed/i)).toBeNull();
  });

  it("shows nothing when none are archived", () => {
    rows = [row("b", []), row("c")];
    renderWithProviders(<RecurringInvoicesPage />);
    expect(screen.queryByText(/Archived products/)).toBeNull();
  });
});
