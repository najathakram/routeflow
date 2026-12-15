import { from, lastValueFrom } from "rxjs";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { CreditWatchInterceptor } from "./credit-watch-response";
import { assertIssuedRaiseCredit } from "../invoices/invoice-credit-gate";
import { judgeCreditPoint, recordCreditWatch, type CreditWatchHit } from "./credit-sites";

/**
 * W-1963 C2: Watch, visibly. An over-limit write at a take site is saved, answers a `credit` block to office staff only
 * (`creditFiguresVisible`, the one rule) and writes ONE `CREDIT_LIMIT_WATCH` row per entity per site (lock, findFirst, create), so
 * a retried write leaves one. The pipeline here is the create path's: the gate (with its sink), then the record once the
 * order exists, all inside the interceptor that merges the block into the response.
 */
const TENANT = "t-1";
const OPERATOR = { role: "OPERATOR" };
const BUYER = { type: "BUYER" };
const DRIVER = { role: "DRIVER" };

function build() {
  const audits: Record<string, any>[] = [];
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    auditLog: {
      findFirst: jest.fn(async ({ where }: any) => {
        return (
          audits.find(
            (a) =>
              a.entityId === where.entityId &&
              a.action === where.action &&
              (a.meta as any).key === where.meta.equals,
          ) ?? null
        );
      }),
      create: jest.fn(async ({ data }: any) => (audits.push(data), data)),
    },
  };
  const db = {
    customer: { findFirst: jest.fn().mockResolvedValue({ creditLimit: 100 }) },
    invoice: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { total: 60, status: "SENT", orderId: null, order: null, payments: [] },
        ]),
    },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
  };
  const deps = {
    prisma: {
      getTenantId: () => TENANT,
      forTenant: () => db,
      tenantTransaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
    },
    entitlements: { hasFlag: jest.fn().mockResolvedValue(true) },
    logger: { error: jest.fn(), warn: jest.fn() },
    policies: { resolve: jest.fn().mockResolvedValue("watch") },
  };
  return { audits, deps, db };
}

/** What create() does: judge before the write (sink), then record against the new order, inside the interceptor. */
function createPipeline(d: ReturnType<typeof build>, principal: unknown, orderId = "ord-1") {
  const run = async () => {
    let hit: CreditWatchHit | undefined;
    await judgeCreditPoint(
      "order.create",
      d.deps as never,
      {
        customerId: "cust-1",
        projectedTotal: 50,
        principal,
        tenantId: TENANT,
        onWatch: (h: CreditWatchHit) => (hit = h),
      } as never,
    );
    await recordCreditWatch(d.deps.prisma as never, hit, { type: "Order", id: orderId });
    return { id: orderId, status: "PENDING" };
  };
  return lastValueFrom(
    new CreditWatchInterceptor().intercept({} as never, { handle: () => from(run()) } as never),
  );
}

describe("credit watch response (W-1963 C2)", () => {
  it("watch: an over-limit create returns credit state over with limit and counted to an operator and writes one CREDIT_LIMIT_WATCH row", async () => {
    const d = build();
    const body: any = await createPipeline(d, OPERATOR);
    expect(body.credit).toEqual({ state: "over", limit: 100, counted: 110 });
    expect(body.id).toBe("ord-1");
    expect(d.audits).toHaveLength(1);
    expect(d.audits[0]).toMatchObject({
      action: AUDIT_ACTIONS.CREDIT_LIMIT_WATCH,
      entityType: "Order",
      entityId: "ord-1",
      meta: { site: "order.create", customerId: "cust-1", limit: 100, counted: 110 },
    });
  });

  it("a retried write leaves one row per order per site", async () => {
    const d = build();
    await createPipeline(d, OPERATOR, "ord-1");
    await createPipeline(d, OPERATOR, "ord-1");
    expect(d.audits).toHaveLength(1);
    await createPipeline(d, OPERATOR, "ord-2"); // another order: its own row
    expect(d.audits).toHaveLength(2);
  });

  it("a buyer and a driver receive no credit figures", async () => {
    for (const principal of [BUYER, DRIVER, null]) {
      const d = build();
      const body: any = await createPipeline(d, principal);
      expect(body).toEqual({ id: "ord-1", status: "PENDING" }); // no block at all
      expect(JSON.stringify(body)).not.toMatch(/110|limit|counted/);
      expect(d.audits).toHaveLength(1); // the record is the office's; it is written whoever saved
    }
  });

  it("unset: no credit block, no audit row, and today's behaviour at every site", async () => {
    const d = build();
    d.deps.policies.resolve.mockResolvedValue(null);
    const body: any = await createPipeline(d, OPERATOR);
    expect(body).toEqual({ id: "ord-1", status: "PENDING" });
    expect(d.audits).toHaveLength(0);
    expect(d.db.customer.findFirst).not.toHaveBeenCalled(); // nothing derived
    for (const site of ["order.dispatch", "counter.handover", "order.rehome", "customer.merge"]) {
      const hits: CreditWatchHit[] = [];
      await judgeCreditPoint(
        site as never,
        d.deps as never,
        {
          customerId: "cust-1",
          projectedTotal: 50,
          tenantId: TENANT,
          onWatch: (h: CreditWatchHit) => hits.push(h),
        } as never,
      );
      expect(hits).toHaveLength(0);
    }
    expect(d.audits).toHaveLength(0);
  });

  it("the What-changes preview under watch writes no credit record", async () => {
    const d = build();
    const body: any = await lastValueFrom(
      new CreditWatchInterceptor().intercept(
        {} as never,
        {
          handle: () =>
            from(
              (async () => {
                // the preview's call: the raise judged on the plain client, record left off
                await assertIssuedRaiseCredit(
                  d.db,
                  { id: "inv-1", customerId: "cust-1", total: 10 },
                  { stored: "watch", applied: true, mode: "watch" },
                  80,
                );
                return { ok: true };
              })(),
            ),
        } as never,
      ),
    );
    expect(body).toEqual({ ok: true }); // no block either
    expect(d.audits).toHaveLength(0);
    expect(d.deps.prisma.tenantTransaction).not.toHaveBeenCalled();
  });
});
