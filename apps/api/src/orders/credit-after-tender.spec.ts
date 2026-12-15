import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { creditAfterTender } from "./credit-limit-guard";

/**
 * SA-849 rule 1-2 (S1 S-1): the ONE post-tender credit re-check. The gate counted till money (`netted`) that then did not
 * land; the sale is committed, so this never blocks: it re-runs the SAME derivation on live state (only the DB reads are
 * mocked here) and, on a breach, warns (DARK) or warns + writes ONE idempotent audit row + answers the figures (ENFORCED).
 * Red on master: `creditAfterTender` does not exist.
 */
type Mode = "block" | "watch" | "off" | null; // W-1963: the tenant's credit.limitMode
function deps(mode: Mode, opts: { limit?: number | null; audited?: boolean } = {}) {
  const audits: any[] = opts.audited ? [{ id: "a-1" }] : [];
  const db = {
    // The retired SystemConfig switches: nothing reads them any more (a stored "true" there changes nothing).
    systemConfig: { findFirst: jest.fn(async () => ({ value: "true" })) },
    customer: {
      findFirst: jest.fn(async () => ({ creditLimit: opts.limit === undefined ? 50 : opts.limit })),
    },
    invoice: { findMany: jest.fn(async () => []) },
    order: { findMany: jest.fn(async () => []) },
    advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    auditLog: {
      findFirst: jest.fn(async () => audits[0] ?? null),
      create: jest.fn(async ({ data }: any) => {
        audits.push(data);
        return data;
      }),
    },
  };
  // The audit write's transaction: a per-key mutex stands in for pg_advisory_xact_lock (released when the tx ends).
  // SA-877 leaf: the tx exposes ONLY the lock and the audit table, and records every step it takes.
  const held = new Map<string, Promise<void>>();
  const locks: string[] = [];
  const ops: string[] = [];
  const lockFail: { err: Error | null } = { err: null };
  const tenantTransaction = jest.fn(async (fn: (tx: any) => Promise<unknown>) => {
    let release = () => undefined as void;
    ops.push("tx");
    const tx = {
      auditLog: {
        findFirst: (...a: any[]) => (ops.push("findFirst"), (db.auditLog.findFirst as any)(...a)),
        create: (...a: any[]) => (ops.push("create"), (db.auditLog.create as any)(...a)),
      },
      $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: unknown[]) => {
        const sql = strings.join("?");
        if (!sql.includes("pg_advisory_xact_lock")) {
          ops.push(sql.includes("lock_timeout") ? "lock_timeout" : `raw:${sql}`);
          return 0;
        }
        ops.push("lock");
        if (lockFail.err) throw lockFail.err;
        const key = `${vals[0]}:${vals[1]}`;
        locks.push(key);
        while (held.has(key)) await held.get(key);
        held.set(key, new Promise<void>((r) => (release = () => (held.delete(key), r()))));
        return 0;
      }),
    };
    try {
      return await fn(tx);
    } finally {
      release();
    }
  });
  return {
    db,
    audits,
    locks,
    ops,
    lockFail,
    tenantTransaction,
    d: {
      prisma: { getTenantId: () => "t-1", forTenant: () => db, tenantTransaction } as any,
      entitlements: { hasFlag: async () => true } as any,
      logger: { warn: jest.fn(), error: jest.fn() },
      policies: { resolve: jest.fn(async () => mode) } as any, // the generic resolve() is not mockable literally
    },
  };
}
const sale = (over: Record<string, unknown> = {}) => ({
  tenantId: "t-1",
  customerId: "cust-1",
  orderId: "ord-1",
  total: 100, // the $100 sale was let through only because the till was to take it all now
  netted: 100,
  planError: "COUNTER_PAYMENT_NOT_RECORDED",
  actor: "op-1",
  action: "order" as const, // the counter sale's gate
  ...over,
});

describe("creditAfterTender (SA-849)", () => {
  // #3678 review MUST (SA-849 rule 1): a hand-over is netted at the delivery point, so it re-checks at the delivery point.
  // W-1963 C1a forced this OFF (the delivery switch was retired); C2 restores it, routed through the site table
  // (`handover.afterTender`) and `judgeCreditAt`: unset and off stay silent, watch records, block records + flags.
  it.each([null, "off"] as const)(
    "a hand-over (action delivery) stays silent when the mode is %s: nothing is read",
    async (mode) => {
      const { d, audits, db, tenantTransaction } = deps(mode);
      expect(await creditAfterTender(d, sale({ action: "delivery" }))).toBeNull();
      expect(audits).toHaveLength(0);
      expect(db.customer.findFirst).not.toHaveBeenCalled();
      expect(tenantTransaction).not.toHaveBeenCalled();
      expect(d.logger.warn).not.toHaveBeenCalled();
    },
  );

  it("a hand-over under watch records one CREDIT_LIMIT_WATCH row for the order and answers nothing", async () => {
    const { d, audits } = deps("watch");
    expect(await creditAfterTender(d, sale({ action: "delivery" }))).toBeNull();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: AUDIT_ACTIONS.CREDIT_LIMIT_WATCH,
      entityType: "Order",
      entityId: "ord-1",
      userId: "op-1",
      meta: { site: "handover.afterTender", customerId: "cust-1", limit: 50, counted: 100 },
    });
  });

  it("a hand-over under block records the existing after-tender row and flags it (the figures answered)", async () => {
    const { d, audits } = deps("block");
    expect(await creditAfterTender(d, sale({ action: "delivery" }))).toEqual({
      limit: 50,
      exposure: 100,
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: AUDIT_ACTIONS.CREDIT_LIMIT_OVER_AFTER_TENDER });
  });

  it("R1 ENFORCED, a breach once the tender failed: one warn, ONE audit row, the figures answered", async () => {
    const { d, audits } = deps("block");
    const out = await creditAfterTender(d, sale());
    expect(out).toEqual({ limit: 50, exposure: 100 });
    expect(d.logger.warn).toHaveBeenCalledTimes(1);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "credit-limit.over-after-tender",
      entityType: "Order",
      entityId: "ord-1",
      userId: "op-1",
      meta: {
        customerId: "cust-1",
        limit: 50,
        exposure: 100,
        netted: 100,
        planError: "COUNTER_PAYMENT_NOT_RECORDED",
      },
    });
  });

  it("R7 a retried sale that fails again writes no second audit row (idempotent per order)", async () => {
    const { d, audits } = deps("block", { audited: true });
    expect(await creditAfterTender(d, sale())).toEqual({ limit: 50, exposure: 100 });
    expect(audits).toHaveLength(1); // the pre-existing row only
  });

  it("the row names an impersonating operator, like every other counter-sale audit row", async () => {
    const { d, audits } = deps("block");
    await creditAfterTender(d, sale({ impersonatedBy: "sa-9" }));
    expect(audits[0]).toMatchObject({ userId: "op-1", impersonatedBy: "sa-9" });
    const plain = deps("block");
    await creditAfterTender(plain.d, sale());
    expect(plain.audits[0].impersonatedBy).toBeNull();
  });

  it("R7b two concurrent re-checks of one order write ONE row: the check-then-insert runs under the order's xact lock", async () => {
    const { d, db, audits, locks } = deps("block");
    // the first check reads "none yet" and yields before inserting: without the lock the second would too
    db.auditLog.findFirst.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return audits[0] ?? null;
    });
    const out = await Promise.all([creditAfterTender(d, sale()), creditAfterTender(d, sale())]);
    expect(out).toEqual([
      { limit: 50, exposure: 100 },
      { limit: 50, exposure: 100 },
    ]);
    expect(audits).toHaveLength(1);
    expect(locks).toEqual([
      "counter-tender:after-tender:ord-1",
      "counter-tender:after-tender:ord-1",
    ]);
  });

  it("SA-877 (2): the audit tx is a pure leaf, lock -> findFirst -> create, opened only after the exposure read", async () => {
    const { d, db, ops } = deps("block");
    db.invoice.findMany.mockImplementation(async () => (ops.push("exposure"), []));
    await creditAfterTender(d, sale());
    expect(ops).toEqual(["exposure", "tx", "lock_timeout", "lock", "findFirst", "create"]);
  });

  it("SA-877 (4): a lock timeout (55P03) is swallowed: logged, no row, null; the sale is never failed by it", async () => {
    const { d, audits, lockFail } = deps("block");
    lockFail.err = Object.assign(new Error("canceling statement due to lock timeout"), {
      code: "55P03",
    });
    await expect(creditAfterTender(d, sale())).resolves.toBeNull();
    expect(audits).toHaveLength(0);
    expect(d.logger.error).toHaveBeenCalledTimes(1);
  });

  it("W-736 readOnly (by-key): ENFORCED answers the figures with NO warn line, NO transaction, NO audit row", async () => {
    const { d, audits, tenantTransaction } = deps("block");
    expect(await creditAfterTender(d, sale({ readOnly: true }))).toEqual({
      limit: 50,
      exposure: 100,
    });
    expect(d.logger.warn).not.toHaveBeenCalled();
    expect(tenantTransaction).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
  });

  it("W-736 readOnly under DARK: nothing answered, nothing logged", async () => {
    const { d } = deps("watch");
    expect(await creditAfterTender(d, sale({ readOnly: true }))).toBeNull();
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  // FLIPPED (W-1963 C2, Q3): the after-the-fact row under Watch is "record", not "warn only".
  it("R3 DARK (watch): one warn line and ONE CREDIT_LIMIT_WATCH row, nothing answered", async () => {
    const { d, audits, tenantTransaction } = deps("watch");
    expect(await creditAfterTender(d, sale())).toBeNull();
    expect(d.logger.warn).toHaveBeenCalledTimes(1);
    expect(String(d.logger.warn.mock.calls[0][0])).toContain("after-tender");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: AUDIT_ACTIONS.CREDIT_LIMIT_WATCH,
      entityId: "ord-1",
      meta: { site: "order.afterTender", limit: 50, counted: 100 },
    });
    expect(tenantTransaction).toHaveBeenCalledTimes(1);
  });

  it("R4 OFF: returns before any other read (the exposure derivation never runs)", async () => {
    const { d, db } = deps(null);
    expect(await creditAfterTender(d, sale())).toBeNull();
    expect(db.customer.findFirst).not.toHaveBeenCalled();
    expect(db.invoice.findMany).not.toHaveBeenCalled();
  });

  it("R8 nothing was netted (on account / a post-dated check): no re-check at all", async () => {
    const { d, db } = deps("block");
    expect(await creditAfterTender(d, sale({ netted: 0 }))).toBeNull();
    expect(d.policies.resolve).not.toHaveBeenCalled();
  });

  it("within the limit even without the tender: no warn, no row", async () => {
    const { d, audits } = deps("block", { limit: 500 });
    expect(await creditAfterTender(d, sale())).toBeNull();
    expect(d.logger.warn).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
  });

  it("no limit set (a walk-in, or no credit terms): no-op", async () => {
    const { d, audits } = deps("block", { limit: null });
    expect(await creditAfterTender(d, sale())).toBeNull();
    expect(audits).toHaveLength(0);
  });

  it("any other error is logged and swallowed: an alert never fails a finished sale", async () => {
    const { d, db } = deps("block");
    db.invoice.findMany.mockRejectedValueOnce(new Error("db hiccup"));
    await expect(creditAfterTender(d, sale())).resolves.toBeNull();
    expect(d.logger.error).toHaveBeenCalled();
  });
});
