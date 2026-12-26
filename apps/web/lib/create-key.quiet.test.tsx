import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { handleMutationError } from "./mutation-error-toast";
import { useCreateExpense } from "./api/finance";
import { useCreateVendorBill } from "./api/vendor-bills";
import { newCreateKeys } from "./create-key";

/** W-3004: the page says "your first try was saved" itself, so the app-wide toast stays quiet. */

const mockPost = jest.fn();
jest.mock("./api-client", () => ({ apiClient: { post: (...a: unknown[]) => mockPost(...a) } }));

const globalToast = jest.fn();
beforeEach(() => jest.clearAllMocks());
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider
    client={
      new QueryClient({
        mutationCache: new MutationCache({
          onError: (error, _v, _c, mutation) =>
            handleMutationError(error, mutation, globalToast, { push: jest.fn() }),
        }),
      })
    }
  >
    {children}
  </QueryClientProvider>
);

it.each([
  ["bill", useCreateVendorBill, "VENDOR_BILL_KEY_CONFLICT"],
  ["expense", useCreateExpense, "EXPENSE_KEY_CONFLICT"],
])("%s: no global toast for a saved first try", async (_n, useHook, code) => {
  mockPost.mockRejectedValue(
    Object.assign(new Error("x"), { response: { status: 409, data: { code } } }),
  );
  const { result } = renderHook(() => useHook(), { wrapper });
  await act(async () => {
    await (result.current.mutateAsync as (v: unknown) => Promise<unknown>)({
      keys: newCreateKeys(),
    }).catch(() => undefined);
  });
  expect(mockPost).toHaveBeenCalledTimes(1);
  expect(globalToast).not.toHaveBeenCalled();
});
