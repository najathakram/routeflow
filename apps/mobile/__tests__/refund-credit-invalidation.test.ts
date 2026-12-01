/**
 * W-1575 C (R-509; mobile mirrors web useProcessRefund): a store-credit refund that applied its credit to the return's own
 * source invoice changed that invoice's balance, so `useRefundReturn` invalidates `["invoices"]` (the prefix covers the
 * invoice's own key). Before, the invoice screens showed the old balance until a refetch. A refund that applied nothing
 * leaves the invoice keys alone.
 *
 * Runs the REAL `onSuccess` handler `useMutation` was configured with against a fake QueryClient (the
 * cache-invalidation.test.ts idiom): pure logic, no renderer.
 */

beforeEach(() => {
  jest.resetModules();
});

function loadRefundMutation() {
  const invalidateQueries = jest.fn();
  let config: any;
  jest.doMock("@tanstack/react-query", () => ({
    useMutation: (c: any) => {
      config = c;
      return {};
    },
    useQuery: () => ({}),
    useQueryClient: () => ({ invalidateQueries }),
  }));
  jest.doMock("../lib/api-client", () => ({
    apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
  }));
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- fresh module under the mock, isolated per test
  const returns = require("../lib/api/returns");
  returns.useRefundReturn();
  const keysAfter = (res: unknown) => {
    config.onSuccess(res, { id: "ret-1", method: "CREDIT_NOTE" });
    return invalidateQueries.mock.calls.map(([f]: any[]) => JSON.stringify(f?.queryKey));
  };
  return { keysAfter };
}

describe("useRefundReturn refreshes the invoice it applied credit to (W-1575 C)", () => {
  it("REG-W1575-C credit applied to the source invoice: the invoices key is invalidated", () => {
    const keys = loadRefundMutation().keysAfter({
      id: "ret-1",
      creditApplied: { invoiceNumber: "INV-1", applied: 40, balanceDue: 60, kept: 0 },
    });
    // Same keys as useApplyCreditNote (#4700 R-563): the operator invoice and order screens read the admin keys.
    expect(keys).toEqual(
      expect.arrayContaining(['["invoices"]', '["admin","invoices"]', '["admin","orders"]']),
    );
  });

  it("nothing applied: the invoice keys are left alone, the return and credit keys still refresh", () => {
    const keys = loadRefundMutation().keysAfter({ id: "ret-1", creditApplied: null });
    expect(keys.filter((k: string) => /invoices|orders/.test(k))).toEqual([]);
    expect(keys).toEqual(expect.arrayContaining(['["returns"]', '["credit-notes"]']));
  });
});
