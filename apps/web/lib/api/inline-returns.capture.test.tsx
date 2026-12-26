import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useCaptureInlineReturn } from "./inline-returns";

/** W-3140: a return recorded from the invoice page shows the new balance without a reload. */
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    post: jest.fn().mockResolvedValue({ data: { id: "r1", orderId: "o1", customerId: "c1" } }),
    get: jest.fn(),
  },
}));

it("a captured return refreshes invoices, as well as orders, the customer, memos and returns", async () => {
  const qc = new QueryClient();
  const spy = jest.spyOn(qc, "invalidateQueries");
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useCaptureInlineReturn(), { wrapper });
  await act(async () => {
    await result.current.mutateAsync({} as never);
  });
  const keys = spy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
  expect(keys).toEqual(
    expect.arrayContaining([
      '["invoices"]',
      '["orders"]',
      '["orders","o1"]',
      '["customers","c1"]',
      '["credit-notes"]',
      '["returns"]',
    ]),
  );
});
