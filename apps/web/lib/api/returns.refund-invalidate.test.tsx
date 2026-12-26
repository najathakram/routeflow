/**
 * W-1575 C (R-509): a store-credit refund that applied its credit to the return's own source invoice changed that
 * invoice's balance, so `useProcessRefund` refreshes the invoice money keys through `invalidateInvoiceMoney` (B76:
 * `["invoices"]` and `["orders"]`). Before, the invoice list and the order badge showed the old balance until a reload.
 * A refund that applied nothing leaves the invoice keys alone.
 *
 * Behavioural: the real hook runs against a real QueryClient and the test reads what its `onSuccess` invalidated.
 */
import * as React from "react";
import { renderHook, act } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useProcessRefund } from "./returns";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

beforeEach(() => jest.clearAllMocks());

/** Runs one refund whose response carries `creditApplied`; returns every key `onSuccess` invalidated. */
async function invalidatedAfterRefund(creditApplied: unknown): Promise<string[]> {
  const qc = createTestQueryClient();
  const spy = jest.spyOn(qc, "invalidateQueries");
  (apiClient.post as jest.Mock).mockResolvedValue({
    data: { id: "ret-1", creditNoteId: "cn-1", creditApplied },
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useProcessRefund(), { wrapper });
  await act(async () => {
    await result.current.mutateAsync({ id: "ret-1", method: "CREDIT_NOTE" });
  });
  return spy.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey));
}

it.each([
  ["refused: already settled in a second tab", { response: { status: 400, data: {} } }],
  ["the answer was lost", Object.assign(new Error("Network Error"), { request: {} })],
])("useProcessRefund reads the return again when it fails, %s", async (_name, error) => {
  const qc = createTestQueryClient();
  const spy = jest.spyOn(qc, "invalidateQueries");
  (apiClient.post as jest.Mock).mockRejectedValue(error);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useProcessRefund(), { wrapper });
  await act(async () => {
    await result.current.mutateAsync({ id: "ret-1", method: "CREDIT_NOTE" }).catch(() => undefined);
  });
  expect(spy.mock.calls.map(([f]) => f?.queryKey)).toEqual([["returns"]]);
  // the page words every refusal itself: the general toast never covers it
  expect(qc.getMutationCache().getAll()[0].meta).toEqual({ localErrorToast: true });
});

describe("useProcessRefund refreshes the invoice it applied credit to (W-1575 C)", () => {
  it("REG-W1575-C credit applied to the source invoice: the invoices and orders keys are refreshed", async () => {
    const keys = await invalidatedAfterRefund({
      invoiceNumber: "INV-1",
      applied: 40,
      balanceDue: 60,
      kept: 0,
    });
    expect(keys).toEqual(expect.arrayContaining(['["invoices"]', '["orders"]']));
  });

  it("nothing applied: the invoice keys are left alone, the return and credit keys still refresh", async () => {
    const keys = await invalidatedAfterRefund(null);
    expect(keys).not.toContain('["invoices"]');
    expect(keys).toEqual(expect.arrayContaining(['["returns"]', '["credit-notes"]']));
  });
});
