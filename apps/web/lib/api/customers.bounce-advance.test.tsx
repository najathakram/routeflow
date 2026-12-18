/**
 * W-1649 beta: after a successful bounce the mutation reloads the customer's money reads, but NOT the open dialog's
 * own bounce-impact read (re-reading it after the bounce answers 409 "already bounced").
 */
import * as React from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useAdvanceBounceImpact, useBounceAdvance } from "./customers";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

const get = apiClient.get as jest.Mock;
const post = apiClient.post as jest.Mock;

it("a successful bounce does not re-read the dialog's bounce-impact, but reloads the customer's other reads", async () => {
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith("/bounce-impact") ? { credit: 500, uses: [] } : [],
  }));
  post.mockResolvedValue({
    data: { voidedUseIds: [], skippedUseIds: [], reopenedInvoiceCount: 0 },
  });
  const client = createTestQueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(
    () => ({
      impact: useAdvanceBounceImpact("c-1", "ap-1", true),
      bounce: useBounceAdvance("c-1"),
    }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.impact.data).toBeDefined());
  const impactCalls = () => get.mock.calls.filter(([u]) => String(u).endsWith("/bounce-impact"));
  expect(impactCalls()).toHaveLength(1);

  // A sibling customer read that must still reload.
  const sibling = jest.fn(async () => []);
  const siblingKey = ["customers", "c-1", "advance-payments", "history"];
  await client.fetchQuery({ queryKey: siblingKey, queryFn: sibling });
  const stale = client.getQueryState(siblingKey);
  expect(stale?.isInvalidated).toBe(false);

  await act(async () => {
    await result.current.bounce.mutateAsync({ advanceId: "ap-1" });
  });
  expect(impactCalls()).toHaveLength(1);
  expect(client.getQueryState(siblingKey)?.isInvalidated).toBe(true);
});
