/**
 * W-1963 C3: the customer credit limit under concurrent writes, real Postgres, through the real OrdersService doors
 * (create, draft promotion, edit). Under `block`, two writes for one customer that each pass the limit alone must not both
 * land: the second waits on the `customer-credit` lock, then judges what the first committed.
 *
 * Every race is forced, never timed. A write is held at a rendezvous (a barrier of two parties) until the other has arrived
 * OR Postgres reports a backend blocked on a lock, which is how the second write shows it is queued behind the first.
 * Collected only by jest.db.config.js; one throwaway `qa-w1963c3-<run>` tenant, test data only.
 */
jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbOrdersService } from "../common/testing/orders-service-db-harness";
import { blockedBackends, waitUntilBlockedBy } from "../common/testing/blocked-wait";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Outcome = { ok: true; value: any } | { ok: false; status: number; body: any };

async function outcome(p: Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: true, value: await p };
  } catch (e: any) {
    if (typeof e?.getStatus !== "function") throw e;
    return { ok: false, status: e.getStatus(), body: e.getResponse() };
  }
}

describeDb("W-1963 C3: the customer-credit lock, real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let policies: PolicyService;
  let tenantCtx: TenantContextService;
  let orders: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w1963c3-${run}`, "orders.credit-race.db.spec.ts");
  let tenantId = "";
  let userId = "";
  const productIds: string[] = []; // one per racer: a shared product row lock would serialise the writers and hide the race
  let hold: () => Promise<void> = async () => undefined; // the rendezvous the edit's invoice stub waits at

  const staff = (): JwtPayload =>
    ({
      sub: userId,
      username: `op-${run}`,
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;

  /** A barrier of `parties`: released when all arrived, or when Postgres shows a backend queued on a lock. */
  const rendezvous = (parties = 2) => {
    let arrived = 0;
    let open: () => void = () => undefined;
    const all = new Promise<void>((resolve) => (open = resolve));
    return async () => {
      arrived += 1;
      if (arrived >= parties) open();
      let stop = false;
      const queued = (async () => {
        while (!stop) {
          if ((await blockedBackends(pool)).length > 0) return;
          await new Promise((r) => setTimeout(r, 25));
        }
      })();
      await Promise.race([all, queued]);
      stop = true;
    };
  };
  /** Holds the named stock transactions at `gate` before they open (every pre-transaction gate has run by then). */
  const holdTxAt = (labels: string[], gate: () => Promise<void>) => {
    const real = orders.stockTx.bind(orders);
    orders.stockTx = (label: string, fn: any, opts?: any) =>
      labels.includes(label) ? gate().then(() => real(label, fn, opts)) : real(label, fn, opts);
  };
  const releaseTx = () => delete orders.stockTx;

  async function customer(tag: string, creditLimit?: number) {
    const u = await raw.user.create({
      data: {
        email: `${tag}-${run}@example.test`,
        username: `${tag}-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const c = await raw.customer.create({
      data: {
        userId: u.id,
        businessName: `${tag} co`,
        contactName: "C3 Tester",
        tenantId,
        ...(creditLimit != null ? { creditLimit: creditLimit.toFixed(2) } : {}),
      },
    });
    return c.id;
  }
  const create = (customerId: string, qty: number, product = 0) =>
    tenantCtx.run(tenantId, () =>
      orders.create({ customerId, items: [{ productId: productIds[product], qty }] }, staff(), {
        skipAutoMerge: true,
      }),
    );
  const edit = (orderId: string, lineId: string, qty: number) =>
    tenantCtx.run(tenantId, () =>
      orders.updateOrderItems(
        orderId,
        { replaceAll: false, items: [{ id: lineId, qty }] },
        staff(),
      ),
    );
  const promote = (orderId: string) =>
    tenantCtx.run(tenantId, () => orders.changeStatus(orderId, { status: "PENDING" }, staff()));
  async function draft(customerId: string, qty: number, product = 1) {
    const o = await raw.order.create({
      data: {
        customerId,
        status: "DRAFT",
        subtotal: (qty * 10).toFixed(2),
        total: (qty * 10).toFixed(2),
        tenantId,
        lineItems: {
          create: [
            {
              tenantId,
              productId: productIds[product],
              qty,
              unitPrice: "10.00",
              subtotal: (qty * 10).toFixed(2),
            },
          ],
        },
      },
    });
    return o.id;
  }
  const lineOf = async (orderId: string) =>
    (await raw.orderItem.findFirstOrThrow({ where: { orderId } })).id;
  const live = (customerId: string) =>
    raw.order.count({ where: { customerId, status: { not: "DRAFT" } } });
  const lockKey = (customerId: string) => `${tenantId}:${customerId}`;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    policies = new PolicyService(prisma);
    tenantId = (await raw.tenant.create({ data: { slug, name: `C3 ${slug}` } })).id;
    userId = (
      await raw.user.create({
        data: {
          email: `op-${run}@example.test`,
          username: `op-${run}`,
          role: "OPERATOR",
          tenantId,
        },
      })
    ).id;
    for (let i = 0; i < 3; i += 1)
      productIds.push(
        (
          await raw.product.create({
            data: {
              name: `C3 product ${i} ${run}`,
              unit: "each",
              pricePerUnit: "10.00",
              currentStock: 100000,
              tenantId,
            },
          })
        ).id,
      );
    // `block` is not writable through the API by design: the spec stores it the way the C1b/C2 block specs do.
    await raw.policyValue.create({
      data: {
        tenantId,
        key: "credit.limitMode",
        scopeType: "TENANT",
        value: "block",
        reason: "orders.credit-race.db.spec",
      },
    });
    policies.invalidate(tenantId);
    orders = Object.assign(
      buildDbOrdersService(prisma, tenantCtx, {
        invoices: { projectEditedInvoiceTotals: async () => (await hold(), []) },
      }),
      { policies, oversellReader: { read: async () => false } },
    );
  }, 120_000);

  afterEach(() => {
    releaseTx();
    hold = async () => undefined;
  });

  afterAll(async () => {
    const w = { where: { tenantId } };
    await raw.auditLog.deleteMany(w).catch(() => undefined);
    await raw.orderRevision.deleteMany(w).catch(() => undefined);
    await raw.stockMovement.deleteMany(w).catch(() => undefined);
    await raw.orderItem.deleteMany(w).catch(() => undefined);
    await raw.order.deleteMany(w).catch(() => undefined);
    await raw.product.deleteMany(w).catch(() => undefined);
    await raw.customer.deleteMany(w).catch(() => undefined);
    await raw.policyValue.deleteMany(w).catch(() => undefined);
    await raw.user.deleteMany(w).catch(() => undefined);
    await raw.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  it("block: two concurrent creates for one customer, limit 100.00, 60.00 each", async () => {
    const c = await customer("create", 100);
    holdTxAt(["orders.create"], rendezvous());
    const [a, b] = await Promise.all([outcome(create(c, 6, 0)), outcome(create(c, 6, 1))]);
    const refused = [a, b].filter((r) => !r.ok);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1); // one 201 ...
    expect(refused).toHaveLength(1); // ... and one 409
    expect(refused[0]).toMatchObject({ status: 409, body: { code: "CREDIT_LIMIT_EXCEEDED" } });
    expect(await live(c)).toBe(1);
  }, 60_000);

  it("block: a draft promotion of 60.00 racing a create of 60.00, limit 100.00", async () => {
    const c = await customer("promote", 100);
    const d = await draft(c, 6);
    holdTxAt(["orders.create", "orders.promoteDraft"], rendezvous());
    const [p, n] = await Promise.all([outcome(promote(d)), outcome(create(c, 6, 0))]);
    const refused = [p, n].filter((r) => !r.ok);
    expect(refused).toHaveLength(1); // one 409, never both through
    expect(refused[0]).toMatchObject({ status: 409, body: { code: "CREDIT_LIMIT_EXCEEDED" } });
    expect(await live(c)).toBe(1); // the promoted draft or the new order, not both
  }, 60_000);

  it("block: edits of two different orders of one customer, 10.00 to 60.00 each, limit 100.00", async () => {
    const c = await customer("edits", 100);
    const [o1, o2] = [await create(c, 1, 0), await create(c, 1, 1)];
    const [l1, l2] = [await lineOf(o1.id), await lineOf(o2.id)];
    hold = rendezvous(); // both edits judged, neither committed
    const [a, b] = await Promise.all([outcome(edit(o1.id, l1, 6)), outcome(edit(o2.id, l2, 6))]);
    const refused = [a, b].filter((r) => !r.ok);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1); // one 200 ...
    expect(refused).toHaveLength(1); // ... and one 409
    expect(refused[0]).toMatchObject({ status: 409, body: { code: "CREDIT_LIMIT_EXCEEDED" } });
  }, 60_000);

  it("an edit re-judges the order's current customer when a customer move commits between the read and the lock", async () => {
    const from = await customer("move-from", 100);
    const to = await customer("move-to", 100);
    await create(to, 8); // the new customer already owes 80.00
    const o = await create(from, 1);
    const line = await lineOf(o.id);
    const holder = await pool.connect(); // stands in for a write that holds the old customer's lock
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('customer-credit'), hashtext($1))", [
        lockKey(from),
      ]);
      const { rows } = await holder.query("SELECT pg_backend_pid() AS pid");
      const first = outcome(edit(o.id, line, 6)); // read the order under `from`, then waits for the lock
      await waitUntilBlockedBy(pool, Number(rows[0].pid));
      await raw.order.update({ where: { id: o.id }, data: { customerId: to } }); // the move commits
      await holder.query("SELECT pg_advisory_unlock(hashtext('customer-credit'), hashtext($1))", [
        lockKey(from),
      ]);
      expect(await first).toMatchObject({
        ok: false,
        status: 409,
        body: { code: "CONCURRENT_UPDATE", retryable: true },
      });
    } finally {
      holder.release();
    }
    // the retry reads the new customer: 80.00 + 60.00 is over 100.00
    expect(await outcome(edit(o.id, line, 6))).toMatchObject({
      ok: false,
      status: 409,
      body: { code: "CREDIT_LIMIT_EXCEEDED" },
    });
  }, 60_000);

  it("a lock wait past 5 s answers the coded retryable 503 and saves nothing", async () => {
    const c = await customer("busy", 100);
    const d = await draft(c, 6);
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('customer-credit'), hashtext($1))", [
        lockKey(c),
      ]);
      const [made, promoted] = await Promise.all([outcome(create(c, 6)), outcome(promote(d))]);
      for (const r of [made, promoted])
        expect(r).toMatchObject({ ok: false, status: 503, body: { code: "LOCK_UNAVAILABLE" } });
      await holder.query("SELECT pg_advisory_unlock(hashtext('customer-credit'), hashtext($1))", [
        lockKey(c),
      ]);
    } finally {
      holder.release();
    }
    expect(await live(c)).toBe(0); // no order row from the create, the draft is still a draft
    expect((await raw.order.findUniqueOrThrow({ where: { id: d } })).status).toBe("DRAFT");
  }, 60_000);

  it("a lock wait past 5 s on an edit answers the coded retryable 503 and the order keeps its quantity", async () => {
    const c = await customer("busy-edit", 100);
    const o = await create(c, 1);
    const line = await lineOf(o.id);
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('customer-credit'), hashtext($1))", [
        lockKey(c),
      ]);
      expect(await outcome(edit(o.id, line, 2))).toMatchObject({
        ok: false,
        status: 503,
        body: { code: "LOCK_UNAVAILABLE" },
      });
    } finally {
      await holder
        .query("SELECT pg_advisory_unlock(hashtext('customer-credit'), hashtext($1))", [lockKey(c)])
        .catch(() => undefined);
      holder.release();
    }
    expect(Number((await raw.orderItem.findUniqueOrThrow({ where: { id: line } })).qty)).toBe(1);
  }, 60_000);

  // ─── W-1963 C4 (R-3251/R-3252 notes, W-2151): the draft promotion's judge, as behaviour ───────────────────

  const statusOf = async (id: string) =>
    (await raw.order.findUniqueOrThrow({ where: { id } })).status;

  it("block: a draft promotion is judged on its total against the customer's open exposure (limit 100.00, 80.00 open)", async () => {
    const c = await customer("promo-total", 100);
    await create(c, 8, 0); // 80.00 open
    const over = await draft(c, 3, 1); // 30.00 -> 110.00
    const inside = await draft(c, 1, 2); // 10.00 -> 90.00
    expect(await outcome(promote(over))).toMatchObject({
      ok: false,
      status: 409,
      body: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100, exposure: 110 },
    });
    expect(await statusOf(over)).toBe("DRAFT"); // nothing was promoted
    expect(await outcome(promote(inside))).toMatchObject({ ok: true });
    expect(await statusOf(inside)).toBe("PENDING");
  }, 60_000);

  it("block: a draft edited between the promotion's read and its lock is judged at its new total (W-2151)", async () => {
    const c = await customer("promo-fresh", 100);
    const d = await draft(c, 2, 0); // 20.00 when the promotion reads it: inside the limit
    const holder = await pool.connect(); // stands in for the write that holds the customer's lock
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('customer-credit'), hashtext($1))", [
        lockKey(c),
      ]);
      const { rows } = await holder.query("SELECT pg_backend_pid() AS pid");
      const first = outcome(promote(d)); // read 20.00, passed the early gate, waits for the lock
      await waitUntilBlockedBy(pool, Number(rows[0].pid));
      await raw.order.update({ where: { id: d }, data: { subtotal: "500.00", total: "500.00" } }); // the edit commits
      await holder.query("SELECT pg_advisory_unlock(hashtext('customer-credit'), hashtext($1))", [
        lockKey(c),
      ]);
      expect(await first).toMatchObject({
        ok: false,
        status: 409,
        body: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100, exposure: 500 },
      });
    } finally {
      holder.release();
    }
    expect(await statusOf(d)).toBe("DRAFT");
  }, 60_000);
});
