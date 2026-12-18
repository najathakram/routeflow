import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import AnalyticsPage from "../page";

/** Without cost permission the Analytics page asks for no margin figure and shows none. */
let mockDenied: string[] = [];
let mockPending = false;
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: false, loading: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  useDeniedGroups: () => mockDenied,
  useDeniedGroupsState: () => ({ denied: mockDenied, pending: mockPending }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn(), post: jest.fn() },
}));

const get = apiClient.get as jest.Mock;
const asked = () => get.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  mockDenied = [];
  mockPending = false;
  get.mockReset();
  const bodies: Record<string, unknown> = {
    "/analytics/dso": { dso: 3 },
    "/analytics/aov": { aov: 10 },
    "/analytics/gross-margin": { revenue: 9, cogs: 4, grossProfit: 5, grossMarginPct: 55 },
  };
  get.mockImplementation((url: string) => Promise.resolve({ data: bodies[url] ?? [] }));
});

describe("Analytics without cost permission", () => {
  it("PRICING-off: no gross-margin or margin-alerts request; cards absent; no 'healthy margin' text", async () => {
    mockDenied = ["PRICING"];
    renderWithProviders(<AnalyticsPage />);
    await waitFor(() => expect(asked()).toContain("/analytics/revenue"));
    expect(screen.queryByText("Gross margin")).not.toBeInTheDocument();
    expect(screen.queryByText("Gross margin breakdown")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /products & inventory/i }));
    await waitFor(() => expect(asked()).toContain("/analytics/inventory/turnover"));
    expect(screen.queryByText("Margin alerts")).not.toBeInTheDocument();
    expect(screen.queryByText(/healthy margin/i)).not.toBeInTheDocument();
    expect(asked().some((u) => u.includes("gross-margin") || u.includes("margin-alerts"))).toBe(
      false,
    );
  });

  it("waits for the permission read before asking", async () => {
    mockPending = true;
    renderWithProviders(<AnalyticsPage />);
    await waitFor(() => expect(asked()).toContain("/analytics/revenue"));
    expect(asked()).not.toContain("/analytics/gross-margin");
  });

  it("with cost permission both are asked for and shown", async () => {
    renderWithProviders(<AnalyticsPage />);
    await waitFor(() => expect(asked()).toContain("/analytics/gross-margin"));
    expect(screen.getByText("Gross margin breakdown")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /products & inventory/i }));
    await waitFor(() => expect(asked()).toContain("/analytics/inventory/margin-alerts"));
    expect(screen.getByText("Margin alerts")).toBeInTheDocument();
  });
});
