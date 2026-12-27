/** W-3064: Payments received ends on the BUSINESS's today, and a row names the day it was found under. */
import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import FinanceReportsPage from "./page";

let mockReport = "payments-received";
let mockQuery = "";
let mockZone: string | null = null;
const received = jest.fn();
const mockReplace = jest.fn();
const mockOneRow = (row: object) => ({
  data: {
    data: [
      { id: "r1", date: "2026-12-25T01:00:00.000Z", status: "SENT", total: 5, balance: 0, ...row },
    ],
  },
  isLoading: false,
  isFetching: false,
  isError: false,
  refetch: jest.fn(),
});
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(`report=${mockReport}${mockQuery}`),
  useRouter: () => ({ push: jest.fn(), replace: mockReplace }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
jest.mock("@/lib/api/finance", () => ({
  ...jest.requireActual("@/lib/api/finance"),
  useEstimateDetails: () => mockOneRow({}),
  useReceivableSummary: () => mockOneRow({ type: "PAYMENT" }),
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
  mockReport = "payments-received";
  mockQuery = "";
  received.mockClear();
  mockReplace.mockClear();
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

// 7 PM on December 24 in Chicago, 12 PM on December 25 in Sydney
it.each([
  ["estimate-details", "America/Chicago", "Dec 24, 2026"],
  ["estimate-details", "Australia/Sydney", "Dec 25, 2026"],
  ["receivable-summary", "America/Chicago", "Dec 24, 2026"],
  ["receivable-summary", "Australia/Sydney", "Dec 25, 2026"],
])("%s dates a row on the day it is found under, %s", async (report, zone, day) => {
  mockReport = report;
  mockZone = zone;
  renderWithProviders(<FinanceReportsPage />);
  expect(await screen.findByText(day)).toBeInTheDocument();
});

it("a date in the address stays, also when it equals the UTC day", async () => {
  mockZone = "Australia/Sydney";
  mockQuery = "&to=2026-12-24";
  renderWithProviders(<FinanceReportsPage />);
  expect(await screen.findByText("Dec 25, 2026")).toBeInTheDocument(); // the zone is in
  expect(received).toHaveBeenLastCalledWith("2026-12-24");
});

it("a period button puts both its dates in the address; a typed date only its own (W-3103)", async () => {
  const { container } = renderWithProviders(<FinanceReportsPage />);
  fireEvent.click(await screen.findByText("Last Month"));
  expect(mockReplace.mock.calls).toEqual([
    ["/finance/reports?report=payments-received&from=2026-11-01&to=2026-11-30"],
  ]);
  const [from, to] = container.querySelectorAll('input[type="date"]');
  expect([from, to]).toEqual([
    expect.objectContaining({ value: "2026-11-01" }),
    expect.objectContaining({ value: "2026-11-30" }),
  ]);
  fireEvent.change(from, { target: { value: "2026-11-05" } });
  expect(mockReplace).toHaveBeenLastCalledWith(
    "/finance/reports?report=payments-received&from=2026-11-05",
  );
  fireEvent.change(to, { target: { value: "2026-11-20" } });
  expect(mockReplace).toHaveBeenLastCalledWith(
    "/finance/reports?report=payments-received&to=2026-11-20",
  );
});

describe("W-3237: Back and Forward bring the address's dates to the page", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));

  it.each([
    ["both dates", "/finance/reports?from=2026-02-01&to=2026-02-28", "2026-02-01", "2026-02-28"],
    ["no dates: the defaults", "/finance/reports", "2026-01-01", "2026-12-25"],
    ["leaving the page: nothing moves", "/invoices", "2026-11-01", "2026-11-30"],
  ])("%s", async (_name, address, from, to) => {
    mockZone = "Australia/Sydney";
    const { container } = renderWithProviders(<FinanceReportsPage />);
    expect(await screen.findByText("Dec 25, 2026")).toBeInTheDocument(); // the zone is in
    fireEvent.click(screen.getByText("Last Month"));
    window.history.replaceState(null, "", address);
    fireEvent.popState(window);
    const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="date"]')];
    expect(boxes.map((b) => b.value)).toEqual([from, to]);
    expect(received).toHaveBeenLastCalledWith(to);
  });
});
