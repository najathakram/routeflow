import * as React from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useClosePurchaseOrder, useSendPurchaseOrder } from "./inventory";

/**
 * W-1478: Send moves a PO's pieces from "In drafts" to "Incoming", and Close takes them out of Incoming, so
 * both must refresh the PO screens' stock figures (a 30 s staleTime would otherwise show the old split).
 */
const post = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn() },
}));

const KEY = ["inventory", "stock-position", "p1", ""];

describe.each([
  ["send", useSendPurchaseOrder, { id: "po-1" }],
  ["close", useClosePurchaseOrder, "po-1"],
] as const)("W-1478 %s refreshes the stock figures", (_name, useHook, arg) => {
  it("invalidates the stock-position read", async () => {
    post.mockResolvedValue({ data: { ok: true } });
    const qc = new QueryClient();
    qc.setQueryData(KEY, { items: [], reservedComplete: true });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () => (useHook as () => { mutate(a: unknown): void; isSuccess: boolean })(),
      {
        wrapper,
      },
    );
    await act(async () => {
      result.current.mutate(arg);
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(KEY)?.isInvalidated).toBe(true);
  });
});
