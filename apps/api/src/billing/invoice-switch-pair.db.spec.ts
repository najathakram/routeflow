/**
 * W-3162: the two invoice switches are written by ONE Setup question, against a real Postgres. Proves what a fake
 * cannot: one transaction (a failed second write leaves nothing), a history entry that never stops the save, the lock
 * + compare-and-set between two admins, the waits and retries, the counts' query shapes and the restore.
 *
 * Collected only by `jest.db.config.js`. Throwaway `qa-` tenants; `afterAll` deletes what the file made.
 */
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { AuditService } from "../audit/audit.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { FeatureConfigService } from "./feature-config.service";
import { FeatureConfigStore } from "./feature-config.store";
import { PLAN_KEYS } from "./plan-catalog.constants";
import { TenantConfigSnapshotService } from "./tenant-config-snapshot.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const SPEC = "invoice-switch-pair.db.spec.ts";
const A = "invoice_edit_moves_stock";
const B = "invoice_edit_before_delivery";
const HIGH = PLAN_KEYS[PLAN_KEYS.length - 1];

describeDb("W-3162: the invoice switch pair — real Postgres", () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let t: string;
  let other: string;
  let customerId: string;
  let n = 0;

  const service = (db: unknown = prisma) =>
    new FeatureConfigService(
      db as never,
      new FeatureConfigStore(db as never),
      new AuditService(db as never),
      {} as never,
      {} as never,
      {} as never,
    );

  const set = (
    mode: string,
    over: { ack?: boolean; expected?: string | null; reason?: string; key?: string } = {},
  ) =>
    service().set(
      t,
      over.key ?? A,
      mode,
      over.reason ?? "r",
      "admin-1",
      over.expected,
      over.ack ?? false,
    );

  const rows = async (tenantId = t) => {
    const found = await prisma.tenantFeatureConfig.findMany({ where: { tenantId } });
    const mode = (k: string) => found.find((r) => r.featureKey === k)?.mode ?? null;
    return { a: mode(A), b: mode(B) };
  };
  const audits = (tenantId = t) =>
    prisma.auditLog.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } });
  const seed = async (a: string | null, b: string | null, tenantId = t) => {
    for (const [featureKey, mode] of [
      [A, a],
      [B, b],
    ] as const) {
      if (mode === null)
        await prisma.tenantFeatureConfig.deleteMany({ where: { tenantId, featureKey } });
      else
        await prisma.tenantFeatureConfig.upsert({
          where: { tenantId_featureKey: { tenantId, featureKey } },
          create: { tenantId, featureKey, mode, reason: "seed" },
          update: { mode, reason: "seed" },
        });
    }
  };
  /** A second session: runs `sql` in a transaction and holds it `ms`. The returned call ends it early. */
  const holding = async (sql: string, values: unknown[], ms: number) => {
    const client = await pool.connect();
    let freed: Promise<void> | undefined;
    const free = () =>
      (freed ??= client
        .query("ROLLBACK")
        .then(() => undefined)
        .finally(() => client.release()));
    try {
      await client.query("BEGIN");
      await client.query(sql, values);
    } catch (e) {
      await free();
      throw e;
    }
    const timer = setTimeout(() => void free(), ms);
    return async () => {
      clearTimeout(timer);
      await free();
    };
  };
  const brokenHistory = () =>
    prisma.$extends({
      query: {
        auditLog: {
          create() {
            throw new Error("audit down");
          },
        },
      },
    });
  const order = (status: "PENDING" | "DELIVERED" = "PENDING") =>
    prisma.order.create({
      data: { tenantId: t, customerId, orderNumber: `ORD-PAIR-${RUN}-${++n}`, status },
    });

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    const tenant = (slug: string) =>
      prisma.tenant.create({ data: { slug: assertTestTenant(slug, SPEC), name: `Pair ${slug}` } });
    t = (await tenant(`qa-pair-${RUN}`)).id;
    other = (await tenant(`qa-pair2-${RUN}`)).id;
    const user = await prisma.user.create({
      data: {
        email: `pair-${RUN}@example.invalid`,
        username: `pair-${RUN}`,
        role: "CUSTOMER",
        tenantId: t,
      },
    });
    customerId = (
      await prisma.customer.create({
        data: { userId: user.id, businessName: "Acme Retail", contactName: "c", tenantId: t },
      })
    ).id;
  });

  beforeEach(async () => {
    const tenants = { tenantId: { in: [t, other] } };
    await prisma.return.deleteMany({ where: tenants });
    await prisma.order.deleteMany({ where: tenants });
    await prisma.tenantFeatureConfigSnapshot.deleteMany({ where: tenants });
    await prisma.tenantFeatureConfig.deleteMany({ where: tenants });
    await prisma.systemConfig.deleteMany({ where: tenants });
    await prisma.auditLog.deleteMany({ where: tenants });
  });

  afterAll(async () => {
    const tenants = { tenantId: { in: [t, other] } };
    await prisma.return.deleteMany({ where: tenants });
    await prisma.order.deleteMany({ where: tenants });
    await prisma.auditLog.deleteMany({ where: tenants });
    await prisma.customer.deleteMany({ where: tenants });
    await prisma.user.deleteMany({ where: tenants });
    await prisma.tenant.deleteMany({ where: { id: { in: [t, other] } } });
    await prisma.$disconnect();
    await pool.end();
  });

  it("(a) the second row's write failing leaves neither row changed and no audit row", async () => {
    await seed("off", null);
    const broken = prisma.$extends({
      query: {
        tenantFeatureConfig: {
          upsert({ args, query }) {
            if (args.where.tenantId_featureKey?.featureKey === A) throw new Error("A failed");
            return query(args);
          },
        },
      },
    });
    await expect(service(broken).set(t, A, "on", "r", "admin-1")).rejects.toThrow("A failed");
    expect(await rows()).toEqual({ a: "off", b: null });
    expect(await audits()).toHaveLength(0);
  });

  it("(b) the history entry failing keeps both rows and says so, on a set and on a clear", async () => {
    await seed("off", "off");
    const broken = brokenHistory();
    await expect(service(broken).set(t, A, "on", "r", "admin-1")).resolves.toBe(false);
    expect(await rows()).toEqual({ a: "on", b: "on" });
    await expect(service(broken).clear(t, A, "r", "admin-1")).resolves.toBe(false);
    expect(await rows()).toEqual({ a: null, b: null });
  });

  it("a reason the history cannot hold still saves both", async () => {
    await seed("off", "off");
    await expect(set("on", { reason: "x\ud800y" })).resolves.toBe(false);
    expect(await rows()).toEqual({ a: "on", b: "on" });
    expect(await audits()).toHaveLength(0);
  });

  it("the only connection is taken as the transaction starts, for 2.6 s: it waits and saves", async () => {
    const one = new Pool({ max: 1, connectionString: requireLocalDatabaseUrl() });
    const db = new PrismaClient({ adapter: new PrismaPg(one) });
    let timer: NodeJS.Timeout | undefined;
    let held: (() => void) | undefined;
    const busy = new Proxy(db, {
      get(target, prop) {
        if (prop === "$transaction") {
          return async (...args: unknown[]) => {
            const client = await one.connect();
            held = () => {
              held = undefined;
              client.release();
            };
            timer = setTimeout(() => held?.(), 2600);
            return (target.$transaction as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      await service(busy).set(t, A, "on", "r", "admin-1");
      expect(await rows()).toEqual({ a: "on", b: "on" });
    } finally {
      clearTimeout(timer);
      held?.();
      await db.$disconnect();
      await one.end();
    }
  }, 20_000);

  it("a lock wait that fails once after both writes is tried again: on/on, one entry", async () => {
    await seed("off", "off");
    let failures = 1;
    const flaky = prisma.$extends({
      query: {
        tenantFeatureConfig: {
          async upsert({ args, query }) {
            const done = await query(args);
            if (args.where.tenantId_featureKey?.featureKey === A && failures-- > 0) {
              throw Object.assign(new Error("lock timeout"), { code: "55P03" });
            }
            return done;
          },
        },
      },
    });
    await service(flaky).set(t, A, "on", "r", "admin-1");
    expect(await rows()).toEqual({ a: "on", b: "on" });
    expect(await audits()).toHaveLength(1);
  });

  it("a delivery-settings save holding its lock for 6 s does not hold up this one", async () => {
    const end = await holding(
      "SELECT pg_advisory_xact_lock(hashtext('fulfilment-settings'), hashtext($1))",
      [t],
      6000,
    );
    try {
      const started = Date.now();
      await set("on");
      expect(Date.now() - started).toBeLessThan(2000);
      expect(await rows()).toEqual({ a: "on", b: "on" });
    } finally {
      await end();
    }
  }, 20_000);

  it("another transaction holding row A for 8 s: it waits and saves", async () => {
    await seed("off", "off");
    const end = await holding(
      `SELECT 1 FROM "TenantFeatureConfig" WHERE "tenantId" = $1 AND "featureKey" = $2 FOR UPDATE`,
      [t, A],
      8000,
    );
    try {
      await set("on");
      expect(await rows()).toEqual({ a: "on", b: "on" });
    } finally {
      await end();
    }
  }, 30_000);

  it("(c) two admins at once, on against off and set against clear: the rows always agree", async () => {
    for (let i = 0; i < 15; i += 1) {
      await Promise.all([set("on"), set("off")]);
      const one = await rows();
      expect(one.a).toBe(one.b);
      await Promise.all([set("on"), service().clear(t, A, "r", "admin-2")]);
      const two = await rows();
      expect(two.a).toBe(two.b);
      // from half on: a save adds B while a clear removes both
      await seed("on", null);
      await Promise.all([set("on"), service().clear(t, A, "r", "admin-2")]);
      const three = await rows();
      expect(three.a).toBe(three.b);
    }
  });

  it.each([
    // both write "on": an "off" saved first leaves the value both admins saw, so the "on" after it rightly saves too
    ["stored off", "off", "on"],
    ["no rows", null, "off"],
  ] as const)(
    "(d) same expectedValue (%s): one wins, the other is 409 CHANGED; rows and audit are the winner's",
    async (_, start, second) => {
      await seed(start, start);
      const res = await Promise.allSettled([
        set("on", { expected: start, reason: "one" }),
        set(second, { expected: start, reason: "two" }),
      ]);
      expect(res.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const lost = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(lost.reason).toMatchObject({
        response: { code: "FEATURE_INPUTS_CHANGED", cause: "CHANGED" },
      });
      const winner = res[0].status === "fulfilled" ? "one" : "two";
      const mode = winner === "one" ? "on" : second;
      expect(await rows()).toEqual({ a: mode, b: mode });
      const stored = await prisma.tenantFeatureConfig.findMany({ where: { tenantId: t } });
      expect(stored.map((row) => row.reason)).toEqual([winner, winner]);
      const log = await audits();
      expect(log).toHaveLength(1);
      expect(log[0].meta).toMatchObject({ reason: winner, mode });
    },
  );

  it("(e) half state, only A on: both on asks nothing although orders are open; then both off", async () => {
    await order();
    await seed("on", null);
    await set("on");
    expect(await rows()).toEqual({ a: "on", b: "on" });
    await set("off");
    expect(await rows()).toEqual({ a: "off", b: "off" });
  });

  it("(f) half state, only B on: both on asks, acknowledged saves; then both off", async () => {
    await order();
    await seed(null, "on");
    await expect(set("on")).rejects.toMatchObject({
      response: { code: "INVOICE_SWITCH_OPEN_WORK", openOrders: 1, waitingReturns: 0 },
    });
    expect(await rows()).toEqual({ a: null, b: "on" });
    await set("on", { ack: true });
    expect(await rows()).toEqual({ a: "on", b: "on" });
    await set("off");
    expect(await rows()).toEqual({ a: "off", b: "off" });
  });

  it("(g) off leaves two rows and clear leaves none, each audited with before and after", async () => {
    await seed("on", null);
    await set("off");
    expect(await rows()).toEqual({ a: "off", b: "off" });
    await service().clear(t, A, "back", "admin-1");
    expect(await rows()).toEqual({ a: null, b: null });
    const log = await audits();
    expect(log.map((l) => [l.action, l.entityId, l.userId, l.tenantId])).toEqual([
      ["FEATURE_CONFIG_SET", A, "admin-1", t],
      ["FEATURE_CONFIG_CLEARED", A, "admin-1", t],
    ]);
    expect(log[0].meta).toEqual({
      key: A,
      mode: "off",
      reason: "r",
      before: { [A]: "on", [B]: null },
      after: { [A]: "off", [B]: "off" },
    });
    expect(log[1].meta).toEqual({
      key: A,
      reason: "back",
      before: { [A]: "off", [B]: "off" },
      after: { [A]: null, [B]: null },
    });
  });

  it("(h) another business's rows and audit trail are untouched", async () => {
    await seed("on", "off", other);
    await set("on");
    await set("off");
    await service().clear(t, A, "r", "admin-1");
    expect(await rows(other)).toEqual({ a: "on", b: "off" });
    expect(await audits(other)).toHaveLength(0);
  });

  it("(i) a direct set and clear of the before-delivery switch alone work as before", async () => {
    await seed("off", null);
    await set("on", { key: B });
    expect(await rows()).toEqual({ a: "off", b: "on" });
    await service().clear(t, B, "back", "admin-1");
    expect(await rows()).toEqual({ a: "off", b: null });
    expect((await audits()).map((l) => [l.action, l.entityId, l.meta])).toEqual([
      ["FEATURE_CONFIG_SET", B, { key: B, mode: "on", reason: "r" }],
      ["FEATURE_CONFIG_CLEARED", B, { key: B, reason: "back" }],
    ]);
  });

  it("(j) a restore that holds the first switch names both", async () => {
    const snapshots = new TenantConfigSnapshotService();
    await seed("on", "on");
    await prisma.$transaction((tx) => snapshots.snapshot(tx, t, HIGH, "DOWNGRADE"));
    await seed("off", "off");
    await prisma.$executeRaw`UPDATE "TenantFeatureConfig" SET "updatedAt" = '2000-01-01' WHERE "tenantId" = ${t}`;
    const open = await order();

    const held = await prisma.$transaction((tx) => snapshots.restoreLatest(tx, t, HIGH));
    expect(held?.held).toHaveLength(2);
    expect(held?.held).toMatchObject([
      { kind: "invoice_switch", featureKey: A },
      { kind: "invoice_switch", featureKey: B },
    ]);
    expect(held?.report).toMatchObject({ restored: 0, skipped: 2 });
    expect(await rows()).toEqual({ a: "off", b: "off" });

    await prisma.order.delete({ where: { id: open.id } });
    const done = await prisma.$transaction((tx) => snapshots.restoreLatest(tx, t, HIGH));
    expect(done?.held).toEqual([]);
    expect(await rows()).toEqual({ a: "on", b: "on" });
  });

  it("(k) a waiting return alone asks nothing; with open work the 409 counts it", async () => {
    const delivered = await order("DELIVERED");
    await prisma.return.create({
      data: { tenantId: t, orderId: delivered.id, customerId, reason: "DAMAGED" },
    });
    await set("on");
    expect(await rows()).toEqual({ a: "on", b: "on" });

    await set("off");
    await order();
    await expect(set("on")).rejects.toMatchObject({
      response: { code: "INVOICE_SWITCH_OPEN_WORK", openOrders: 1, waitingReturns: 1 },
    });
  });

  it("the read says how New invoice starts for this business", async () => {
    await expect(service().getState(t, A)).resolves.toMatchObject({ invoiceStartMode: "chooser" });
    await prisma.systemConfig.create({
      data: { tenantId: t, key: "invoices.startMode", value: "sale" },
    });
    await expect(service().getState(t, A)).resolves.toMatchObject({ invoiceStartMode: "sale" });
    await expect(service().getState(other, A)).resolves.toMatchObject({
      invoiceStartMode: "chooser",
    });
    expect(await service().getState(t, B)).not.toHaveProperty("invoiceStartMode");
  });
});
