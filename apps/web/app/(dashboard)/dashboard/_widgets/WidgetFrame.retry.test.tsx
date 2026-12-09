import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { DashboardWidgetSlot } from "./registry";
import type { DashboardWidgetCtx } from "./ctx";

/** W-1497: Retry on a widget that threw must drop its cached (bad) read, not re-throw it. */
const mockFetch = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  useOrders: (p: unknown, o: object) =>
    jest.requireActual("@tanstack/react-query").useQuery({
      queryKey: ["orders", p],
      queryFn: () => mockFetch(),
      ...o,
    }),
}));

it("Try again after the API recovers renders the widget from fresh data", async () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  mockFetch.mockResolvedValue({ data: [null], meta: { total: 1 } }); // a bad row makes the tile throw
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
  });
  renderWithProviders(
    <DashboardWidgetSlot
      id="urgent-orders"
      ctx={{} as DashboardWidgetCtx}
      principal={{ role: "TENANT_ADMIN", deniedGroups: [] }}
    />,
    { queryClient },
  );
  expect(await screen.findByText(/Couldn.t load Urgent orders/)).toBeInTheDocument();
  mockFetch.mockResolvedValue({ data: [], meta: { total: 0 } }); // the API is back
  fireEvent.click(screen.getByRole("button", { name: /try again|retry/i }));
  expect(await screen.findByText("All clear")).toBeInTheDocument();
});
