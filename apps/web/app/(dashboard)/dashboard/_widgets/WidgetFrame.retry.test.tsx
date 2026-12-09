import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { DashboardWidgetSlot } from "./registry";
import type { DashboardWidgetCtx } from "./ctx";

/** W-1497: Retry on a widget that threw must drop its cached (bad) read, not re-throw it. */
const mockFetch = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ordersKey: (p: unknown) => ["orders", p],
  useOrders: (p: unknown, o: object) =>
    jest.requireActual("@tanstack/react-query").useQuery({
      queryKey: ["orders", p],
      queryFn: () => mockFetch(),
      ...o,
    }),
}));

async function renderFailedTile(id = "urgent-orders", title = "Urgent orders") {
  jest.spyOn(console, "error").mockImplementation(() => {});
  mockFetch.mockResolvedValue({ data: [null], meta: { total: 1 } }); // a bad row makes the tile throw
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
  });
  renderWithProviders(
    <DashboardWidgetSlot
      id={id}
      ctx={{} as DashboardWidgetCtx}
      principal={{ role: "TENANT_ADMIN", deniedGroups: [] }}
    />,
    { queryClient },
  );
  expect(await screen.findByText(new RegExp(`Couldn.t load ${title}`))).toBeInTheDocument();
  return screen.getByRole("button", { name: /try again|retry/i });
}

it("Try again after the API recovers renders the widget from fresh data", async () => {
  const retry = await renderFailedTile();
  mockFetch.mockResolvedValue({ data: [], meta: { total: 0 } }); // the API is back
  fireEvent.click(retry);
  expect(await screen.findByText("All clear")).toBeInTheDocument();
});

it("Try again is busy and disabled while the reads reload", async () => {
  const retry = await renderFailedTile();
  mockFetch.mockReturnValue(new Promise(() => {})); // the reload has not answered
  fireEvent.click(retry);
  await waitFor(() => expect(retry).toHaveAttribute("aria-busy", "true"));
  expect(retry).toBeDisabled();
});

it("Recent orders: Try again after the API recovers renders the widget from fresh data", async () => {
  const retry = await renderFailedTile("recent-orders", "Recent orders");
  mockFetch.mockResolvedValue({ data: [], meta: { total: 0 } }); // the API is back
  fireEvent.click(retry);
  expect(await screen.findByText("No orders yet")).toBeInTheDocument();
});
