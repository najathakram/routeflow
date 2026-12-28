/** W-3435: "Bill an order" lists an order only while the server would bill something on it. The HTTP client is mocked. */
import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useUninvoicedOrders } from "./orders";

jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn() } }));

it("an order whose lines all have toBill 0 isn't listed; without toBill, ordered less billed decides", async () => {
  const order = (id: string, ...lineItems: object[]) => ({
    id,
    customerId: "c1",
    status: "DELIVERED",
    lineItems,
  });
  const data = [
    order(
      "nothing-came",
      { qty: 10, invoicedQty: 8, toBill: 0 },
      { qty: 4, invoicedQty: 4, toBill: 0 },
    ),
    order("two-open", { qty: 12, invoicedQty: 8, toBill: 2 }),
    order("no-toBill", { qty: 10, invoicedQty: 8 }),
    order("billed", { qty: 10, invoicedQty: 10 }),
  ];
  (apiClient.get as jest.Mock).mockResolvedValue({ data: { data, meta: {} } });
  const client = createTestQueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useUninvoicedOrders("c1"), { wrapper });
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.orders.map((o) => o.id)).toEqual(["two-open", "no-toBill"]);
});
