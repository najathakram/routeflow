import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, act } from "@testing-library/react";

// mm-ux retake: a quote that fails shows ONE message, the dialog's own. The mutation says so (`meta.localErrorToast`),
// so the app's global mutation error toast ("That conflicts with something...", "Something went wrong on our side")
// does not stack a second one on top of it.
const post = jest.fn();
const patch = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: {
    post: (...a: unknown[]) => post(...a),
    patch: (...a: unknown[]) => patch(...a),
  },
}));

import { useInlineReturnQuote } from "./inline-returns";

it("the quote mutation owns its error: no global toast", async () => {
  post.mockRejectedValue({ response: { status: 500, data: { message: "boom" } } });
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useInlineReturnQuote(), { wrapper });
  await act(async () => {
    await result.current
      .mutateAsync({ customerId: "c1", items: [] } as never)
      .catch(() => undefined);
  });
  const mutation = qc.getMutationCache().getAll()[0]!;
  expect(mutation.options.meta).toEqual({ localErrorToast: true });
});

it("W-3747: with the order's unsaved change the credit is asked of that save, not of the plain quote", async () => {
  post.mockClear();
  patch.mockResolvedValue({ data: { total: 90 } });
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useInlineReturnQuote(), { wrapper });
  const items = [{ productId: "p1", qty: 1, boxes: 0, pieces: 2 }];
  const edit = {
    id: "o1",
    items: [{ id: "li-1", unitPrice: 45 }],
    replaceAll: false,
    expectedRevisionNumber: 3, // the save alone asks about a stale copy
  };
  await act(async () => {
    const quote = await result.current.mutateAsync({ customerId: "c1", items, edit });
    expect(quote.total).toBe(90);
  });
  expect(post).not.toHaveBeenCalled();
  expect(patch).toHaveBeenCalledWith("/orders/o1/items", {
    items: edit.items,
    replaceAll: false,
    ackSentRevert: true,
    inlineReturn: { items, returnKey: "preview" },
    previewReturn: true,
  });
});
