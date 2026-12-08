/**
 * W-1870 F13: the new-sale Undo opts out of the global
 * MutationCache error toast. Pinned so a refused Undo never shows two toasts.
 */
import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { useRevertInvoiceToDraft } from "./invoices";

jest.mock("@/lib/api-client", () => ({
  apiClient: { post: jest.fn().mockRejectedValue({ response: { status: 409 } }) },
}));

async function metaSeen(options?: { localErrorToast?: boolean }) {
  const queryClient = new QueryClient();
  const seen: unknown[] = [];
  queryClient.getMutationCache().subscribe((e) => {
    if (e.type === "updated" && e.action.type === "error") seen.push(e.mutation.meta);
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useRevertInvoiceToDraft(options), { wrapper });
  await act(async () => {
    await result.current.mutateAsync("inv-1").catch(() => undefined);
  });
  await waitFor(() => expect(seen).toHaveLength(1));
  return seen[0];
}

it("with the option the revert carries meta.localErrorToast", async () => {
  expect(await metaSeen({ localErrorToast: true })).toEqual({ localErrorToast: true });
});

it("without the option it carries no localErrorToast meta (the invoice page keeps the global toast)", async () => {
  expect(await metaSeen()).toBeUndefined();
});
