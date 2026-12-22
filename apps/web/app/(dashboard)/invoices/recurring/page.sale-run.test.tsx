import * as React from "react";
import { RECURRING_SALE_RUN_KEY_VALUES } from "@routeflow/types";
import { renderWithProviders, screen } from "@/test-utils/render";
import RecurringInvoicesPage from "./page";

/** W-2573: a sale run that saved its order spent the cycle, so its card offers no "Run now". */
let lastError = "";
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useRecurringInvoices: () => ({
    isLoading: false,
    data: [
      {
        id: "ri-1",
        isActive: true,
        frequency: "MONTHLY",
        dayOfMonth: 1,
        nextRunAt: "2026-11-01T00:00:00.000Z",
        lastRunAt: "2026-10-01T00:00:00.000Z",
        lastRunStatus: "FAILED",
        lastError,
        customer: { businessName: "Acme Foods" },
        items: [],
      },
    ],
  }),
  useDeactivateRecurringInvoice: () => ({ mutate: jest.fn() }),
  useActivateRecurringInvoice: () => ({ mutate: jest.fn() }),
  useRunRecurringInvoice: () => ({ mutate: jest.fn(), isPending: false }),
}));

const runNow = () => screen.queryByRole("button", { name: /run now/i });

describe("Recurring invoices: Run now after a sale run", () => {
  it.each(RECURRING_SALE_RUN_KEY_VALUES)("offers none after %s, and shows no raw key", (key) => {
    lastError = key;
    renderWithProviders(<RecurringInvoicesPage />);
    expect(screen.getByText(/Don't run it again\./)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(key))).not.toBeInTheDocument();
    expect(runNow()).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /edit/i })).toBeInTheDocument();
  });

  it("still offers it after a plain failure", () => {
    lastError = "connect ECONNREFUSED";
    renderWithProviders(<RecurringInvoicesPage />);
    expect(runNow()).toBeInTheDocument();
  });
});
