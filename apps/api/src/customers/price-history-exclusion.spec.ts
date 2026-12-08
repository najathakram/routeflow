/**
 * W-1870 PR-1 (A1): the one place an invoice id becomes "what to leave out of the price history". The
 * invoice is read with its tenant, so another tenant's id (or an unknown one) excludes nothing and
 * never says whether it exists. Two tenants approved by assertTestTenant: `test` and `e2e-routeflow`.
 */
import { resolveHistoryExclusion, type HistoryExclusionDb } from "./price-history-exclusion";

const TEST = "tenant-test";
const OTHER = "tenant-e2e-routeflow";
const ID_WITH_ORDER = "11111111-1111-4111-8111-111111111111";
const ID_NO_ORDER = "22222222-2222-4222-8222-222222222222";
const ID_OTHER_TENANT = "33333333-3333-4333-8333-333333333333";
const ORDER = "44444444-4444-4444-8444-444444444444";
const OTHER_ORDER = "55555555-5555-4555-8555-555555555555";
const UNKNOWN = "66666666-6666-4666-8666-666666666666";

const rows = [
  { id: ID_WITH_ORDER, tenantId: TEST, orderId: ORDER },
  { id: ID_NO_ORDER, tenantId: TEST, orderId: null },
  { id: ID_OTHER_TENANT, tenantId: OTHER, orderId: "77777777-7777-4777-8777-777777777777" },
];

function fakeDb() {
  const findFirst = jest.fn(
    async (args: { where: { id: string; tenantId: string }; select: Record<string, true> }) => {
      const row = rows.find((r) => r.id === args.where.id && r.tenantId === args.where.tenantId);
      return row ? { id: row.id, orderId: row.orderId } : null;
    },
  );
  return { db: { invoice: { findFirst } } as unknown as HistoryExclusionDb, findFirst };
}

describe("resolveHistoryExclusion", () => {
  it("resolves an invoice to its id and its order, tenant-scoped", async () => {
    const { db, findFirst } = fakeDb();
    await expect(
      resolveHistoryExclusion(db, TEST, { excludeInvoiceId: ID_WITH_ORDER }),
    ).resolves.toEqual({ invoiceIds: [ID_WITH_ORDER], orderIds: [ORDER] });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: ID_WITH_ORDER, tenantId: TEST },
      select: { id: true, orderId: true },
    });
    // an order-less invoice excludes only itself
    await expect(
      resolveHistoryExclusion(db, TEST, { excludeInvoiceId: ID_NO_ORDER }),
    ).resolves.toEqual({ invoiceIds: [ID_NO_ORDER], orderIds: [] });
  });

  it("gives no extra exclusion for another tenant's id or an unknown id", async () => {
    const { db } = fakeDb();
    const none = { invoiceIds: [], orderIds: [] };
    await expect(
      resolveHistoryExclusion(db, TEST, { excludeInvoiceId: ID_OTHER_TENANT }),
    ).resolves.toEqual(none);
    await expect(resolveHistoryExclusion(db, TEST, { excludeInvoiceId: UNKNOWN })).resolves.toEqual(
      none,
    );
    // the same id under its own tenant resolves, so the empty answer above is the tenant scope
    await expect(
      resolveHistoryExclusion(db, OTHER, { excludeInvoiceId: ID_OTHER_TENANT }),
    ).resolves.toMatchObject({ invoiceIds: [ID_OTHER_TENANT] });
  });

  it("keeps both exclusions when both parameters are given, and reads nothing for neither", async () => {
    const { db, findFirst } = fakeDb();
    await expect(
      resolveHistoryExclusion(db, TEST, {
        excludeOrderId: OTHER_ORDER,
        excludeInvoiceId: ID_WITH_ORDER,
      }),
    ).resolves.toEqual({ invoiceIds: [ID_WITH_ORDER], orderIds: [OTHER_ORDER, ORDER] });
    findFirst.mockClear();
    await expect(resolveHistoryExclusion(db, TEST, {})).resolves.toEqual({
      invoiceIds: [],
      orderIds: [],
    });
    await expect(resolveHistoryExclusion(db, TEST, { excludeOrderId: ORDER })).resolves.toEqual({
      invoiceIds: [],
      orderIds: [ORDER],
    });
    expect(findFirst).not.toHaveBeenCalled();
  });
});
