/**
 * W-1870 F13: the new-sale Undo toasts its own refusal, so the revert mutation opts out of the global
 * MutationCache error toast. Pinned so a refused Undo never shows two toasts.
 */
import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { useRevertInvoiceToDraft } from "./invoices";

jest.mock("@/lib/api-client", () => ({
  apiClient: { post: jest.fn().mockRejectedValue({ response: { status: 409 } }) },
}));

it("the revert mutation carries meta.localErrorToast so the global handler stays silent", async () => {
  const queryClient = new QueryClient();
  const seen: unknown[] = [];
  queryClient.getMutationCache().subscribe((e) => {
    if (e.type === "updated" && e.action.type === "error") seen.push(e.mutation.meta);
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useRevertInvoiceToDraft(), { wrapper });
  await act(async () => {
    await result.current.mutateAsync("inv-1").catch(() => undefined);
  });
  await waitFor(() => expect(seen).toHaveLength(1));
  expect(seen[0]).toEqual({ localErrorToast: true });
});
