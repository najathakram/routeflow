import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import type { DashboardWidgetCtx } from "./ctx";
import { UrgentOrdersSlot } from "./UrgentOrders";
import { DriverStatusSlot } from "./DriverStatus";
import { RouteRunsSlot } from "./RouteRuns";

/** W-1497: a widget whose own query failed shows its failed line, never its empty (all-good) state. */
const mockFetch = jest.fn();
const mockQ = (key: string, p: unknown, o: object) =>
  jest.requireActual("@tanstack/react-query").useQuery({
    queryKey: [key, p],
    queryFn: () => mockFetch(),
    ...o,
  });
jest.mock("@/lib/api/orders", () => ({
  useOrders: (p: unknown, o: object) => mockQ("orders", p, o),
}));
jest.mock("@/lib/api/drivers", () => ({
  useDrivers: (p: unknown, o: object) => mockQ("drivers", p, o),
}));
jest.mock("@/lib/api/routes", () => ({
  useRouteRuns: (p: unknown, o: object) => mockQ("runs", p, o),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ zone: "UTC", loaded: true, isError: false }),
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));

const ctx = { routesAccess: true } as DashboardWidgetCtx;
const down = () => mockFetch.mockRejectedValue(new Error("API down"));
const renderSlot = (el: React.ReactElement) =>
  renderWithProviders(el, {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  });

it("Urgent orders shows its failed line, not All clear, and keeps it after Retry", async () => {
  down();
  renderSlot(<UrgentOrdersSlot ctx={ctx} ready />);
  expect(await screen.findByText(/Couldn.t load urgent orders/)).toBeInTheDocument();
  expect(screen.queryByText("All clear")).not.toBeInTheDocument();
  const calls = mockFetch.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: /retry/i }));
  await waitFor(() => {
    expect(mockFetch.mock.calls.length).toBeGreaterThan(calls);
    expect(screen.getByRole("button", { name: /retry/i })).toHaveAttribute("aria-busy", "false");
  });
  expect(screen.getByText(/Couldn.t load urgent orders/)).toBeInTheDocument();
  expect(screen.queryByText("All clear")).not.toBeInTheDocument();
});

it("Driver status shows its failed line, not No drivers found", async () => {
  down();
  renderSlot(<DriverStatusSlot ctx={ctx} ready />);
  expect(await screen.findByText(/Couldn.t load driver status/)).toBeInTheDocument();
  expect(screen.queryByText("No drivers found")).not.toBeInTheDocument();
});

it("Route runs shows its failed line, not No runs scheduled", async () => {
  down();
  renderSlot(<RouteRunsSlot ctx={ctx} ready />);
  expect(await screen.findByText(/Couldn.t load scheduled route runs/)).toBeInTheDocument();
  expect(screen.queryByText("No runs scheduled")).not.toBeInTheDocument();
});

it("Driver status draws its failed line outside the list", async () => {
  down();
  const { container } = renderSlot(<DriverStatusSlot ctx={ctx} ready />);
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(screen.getByRole("alert").closest("ul")).toBeNull();
  expect(container.querySelector("ul > div")).toBeNull();
});

it.each([
  ["Urgent orders", <UrgentOrdersSlot key="u" ctx={ctx} ready />],
  ["Driver status", <DriverStatusSlot key="d" ctx={ctx} ready />],
  ["Route runs", <RouteRunsSlot key="r" ctx={ctx} ready />],
])("%s Retry shows busy while it refetches", async (_name, el) => {
  down();
  renderSlot(el);
  const retry = await screen.findByRole("button", { name: /retry/i });
  mockFetch.mockReturnValue(new Promise(() => {}));
  fireEvent.click(retry);
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /retry/i })).toHaveAttribute("aria-busy", "true"),
  );
});
