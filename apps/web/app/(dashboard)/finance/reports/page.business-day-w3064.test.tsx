/** W-3064: Payments received ends on the BUSINESS's today, and a row names the day it was found under. */
import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import FinanceReportsPage from "./page";

let mockQuery = "";
let mockZone: string | null = null;
const received = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(`report=payments-received${mockQuery}`),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
jest.mock("@/lib/api/finance", () => ({
  ...jest.requireActual("@/lib/api/finance"),
  usePaymentsReceivedReport: (from: string, to: string) => {
    received(to);
    return {
      data: {
        data: [{ id: "p1", createdAt: "2026-12-24T22:30:00.000Z", amount: 5, method: "CASH" }],
        total: 5,
      },
      isLoading: false,
      isFetching: false,
      isError: false,
      refetch: jest.fn(),
    };
  },
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: jest.fn(async (url: string) => ({
      data: url === "/settings" ? { timezone: mockZone } : [],
    })),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

// 9:30 AM on December 25 in Sydney, 4:30 PM on December 24 in Chicago
beforeEach(() => {
  mockQuery = "";
  received.mockClear();
  jest.useFakeTimers({ now: new Date("2026-12-24T22:30:00.000Z"), advanceTimers: true });
});
afterEach(() => jest.useRealTimers());

it.each([
  ["Australia/Sydney", "2026-12-25", "Dec 25, 2026"],
  ["America/Chicago", "2026-12-24", "Dec 24, 2026"],
  [null, "2026-12-24", "Dec 24, 2026"],
])("a business in %s", async (zone, to, day) => {
  mockZone = zone;
  renderWithProviders(<FinanceReportsPage />);
  expect(await screen.findByText(day)).toBeInTheDocument();
  await waitFor(() => expect(received).toHaveBeenLastCalledWith(to));
});

it("a date in the address stays, also when it equals the UTC day", async () => {
  mockZone = "Australia/Sydney";
  mockQuery = "&to=2026-12-24";
  renderWithProviders(<FinanceReportsPage />);
  expect(await screen.findByText("Dec 25, 2026")).toBeInTheDocument(); // the zone is in
  expect(received).toHaveBeenLastCalledWith("2026-12-24");
});
