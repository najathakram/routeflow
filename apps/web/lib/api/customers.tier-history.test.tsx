import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useUpdateCustomer } from "./customers";

/** W-3030: saving a customer reloads its History, and the save never waits for that reload. */
jest.mock("../api-client", () => ({
  apiClient: { patch: jest.fn().mockResolvedValue({ data: {} }) },
}));

it("refreshes the customer's History without waiting for it", async () => {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  // a reload that never finishes
  const spy = jest.spyOn(qc, "invalidateQueries").mockReturnValue(new Promise(() => {}));
  const { result } = renderHook(() => useUpdateCustomer(), {
    wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
  });
  await act(async () => {
    await result.current.mutateAsync({ id: "c1", pricingTier: 3 });
  });
  expect(spy).toHaveBeenCalledWith({ queryKey: ["audit-history", "Customer", "c1"] });
  // W-3745: an open invoice shows the corrected email address
  expect(spy).toHaveBeenCalledWith({ queryKey: ["invoices"] });
});
