import * as React from "react";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider, MutationCache } from "@tanstack/react-query";
import { useSetCollector } from "./follow-up";
import { handleMutationError } from "../mutation-error-toast";

/** W-1985: a lost race (409) reloads both lists and the app-wide conflict toast stays silent (the picker owns the sentence). */
const put = jest.fn();
jest.mock("../api-client", () => ({ apiClient: { put: (...a: unknown[]) => put(...a) } }));

it("a 409 reloads the worklist and the invoice list and shows no global toast", async () => {
  put.mockRejectedValue(Object.assign(new Error("x"), { response: { status: 409, data: {} } }));
  const toast = jest.fn();
  const qc = new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _v, _c, mutation) =>
        handleMutationError(error, mutation as any, toast, { push: jest.fn() }),
    }),
    defaultOptions: { mutations: { retry: false } },
  });
  const spy = jest.spyOn(qc, "invalidateQueries");
  const { result } = renderHook(() => useSetCollector(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });
  await expect(
    result.current.mutateAsync({ customerId: "c1", collectorUserId: "s1" }),
  ).rejects.toBeDefined();
  expect(toast).not.toHaveBeenCalled();
  expect(spy.mock.calls.map((c) => (c[0] as { queryKey: string[] }).queryKey[0])).toEqual([
    "collections",
    "invoices",
  ]);
});
