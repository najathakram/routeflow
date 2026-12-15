import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { holdSendCredit } from "../invoices/invoice-credit-gate";
import { LockTimeoutError, withAdvisoryLock } from "../common/db-locks";
import {
  assertCreditKeyCurrent,
  judgeCreditPoint,
  judgeCreditUnderLock,
  lockCreditInTx,
  underCreditAfterDelivery,
  underCreditSession,
  underHold,
  type CreditHold,
} from "./credit-sites";

jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(),
}));

/**
 * W-1963 C3: the customer-credit lock is taken only under Block for a customer with a limit. Every other mode (and unset) reads
 * and locks nothing it did not before; a busy lock is the coded retryable 503 in both forms; an edit whose order moved to
 * another customer between its read and its lock is the retryable conflict.
 */
const TENANT = "tenant-1";
const CUSTOMER = "cust-1";
const block = { stored: "block", applied: true, mode: "block" } as const;
const others = [
  { stored: null, applied: true, mode: "unset" },
  { stored: "off", applied: true, mode: "off" },
  { stored: "watch", applied: true, mode: "watch" },
] as const;

function fakeTx(limit: number | null = 100) {
  return {
    $executeRaw: jest.fn().mockResolvedValue(1),
    customer: { findFirst: jest.fn().mockResolvedValue({ creditLimit: limit }) },
    order: { findUnique: jest.fn().mockResolvedValue({ customerId: CUSTOMER }) },
  };
}
const statements = (tx: ReturnType<typeof fakeTx>) =>
  tx.$executeRaw.mock.calls.length +
  tx.customer.findFirst.mock.calls.length +
  tx.order.findUnique.mock.calls.length;
const logger = { error: jest.fn(), warn: jest.fn() };

describe("customer-credit lock, xact form (W-1963 C3)", () => {
  it.each(others)("mode $mode: no statement of any kind, no lock", async (check) => {
    const tx = fakeTx();
    expect(
      await lockCreditInTx(tx, "order.edit", check, { tenantId: TENANT, customerId: CUSTOMER }),
    ).toBe(false);
    await assertCreditKeyCurrent(tx, "order-1", CUSTOMER);
    expect(statements(tx)).toBe(0);
  });

  it("block, customer with a limit: the lock on tenant:customer is taken, and the key is rechecked", async () => {
    const tx = fakeTx();
    expect(
      await lockCreditInTx(tx, "order.edit", block, { tenantId: TENANT, customerId: CUSTOMER }),
    ).toBe(true);
    const sql = tx.$executeRaw.mock.calls.map(([strings]) => String(strings.join("?")));
    expect(sql.some((s) => s.includes("pg_advisory_xact_lock"))).toBe(true);
    const keyed = tx.$executeRaw.mock.calls.flatMap(([, ...v]) => v);
    expect(keyed).toEqual(expect.arrayContaining(["customer-credit", `${TENANT}:${CUSTOMER}`]));
    await assertCreditKeyCurrent(tx, "order-1", CUSTOMER);
    expect(tx.order.findUnique).toHaveBeenCalledTimes(1);
  });

  it("block, customer with no limit: nothing is locked", async () => {
    const tx = fakeTx(null);
    expect(
      await lockCreditInTx(tx, "order.edit", block, { tenantId: TENANT, customerId: CUSTOMER }),
    ).toBe(false);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("block, a site that never refuses (goods out): nothing is locked", async () => {
    const tx = fakeTx();
    expect(
      await lockCreditInTx(tx, "order.dispatch", block, { tenantId: TENANT, customerId: CUSTOMER }),
    ).toBe(false);
    expect(statements(tx)).toBe(0);
  });

  it("an order that moved to another customer before the lock took hold is the retryable conflict", async () => {
    const tx = fakeTx();
    await lockCreditInTx(tx, "order.edit", block, { tenantId: TENANT, customerId: CUSTOMER });
    tx.order.findUnique.mockResolvedValue({ customerId: "cust-2" });
    const err = await assertCreditKeyCurrent(tx, "order-1", CUSTOMER).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: "CONCURRENT_UPDATE", retryable: true });
  });

  it("a lock wait that gave up (55P03) is the coded 503, nothing else is read", async () => {
    const tx = fakeTx();
    tx.$executeRaw
      .mockResolvedValueOnce(1) // set_config(lock_timeout)
      .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { meta: { code: "55P03" } }));
    const err = await lockCreditInTx(tx, "order.edit", block, {
      tenantId: TENANT,
      customerId: CUSTOMER,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({ code: "LOCK_UNAVAILABLE" });
  });

  it("judgeCreditUnderLock reads the exposure only after the lock, on the same transaction", async () => {
    const tx = {
      ...fakeTx(),
      invoice: { findMany: jest.fn().mockResolvedValue([]) },
      advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
      invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    } as any;
    tx.order.findMany = jest.fn().mockResolvedValue([{ id: "o2", total: 60 }]);
    const order: string[] = [];
    tx.$executeRaw.mockImplementation(async () => order.push("lock"));
    tx.invoice.findMany.mockImplementation(async () => (order.push("read"), []));
    const err = await judgeCreditUnderLock(
      tx,
      "order.create",
      { check: block, logger, tenantId: TENANT },
      { customerId: CUSTOMER, projectedTotal: 60, principal: { role: "OPERATOR" } },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED" });
    expect(order.indexOf("lock")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("lock")).toBeLessThan(order.indexOf("read"));
  });
});

describe("customer-credit lock, session form (W-1963 C3)", () => {
  const deps = (limit: number | null = 100) => {
    const db = Object.assign(fakeTx(limit), {
      invoice: { findMany: jest.fn().mockResolvedValue([]) },
      advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
      invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    }) as any;
    db.order.findMany = jest.fn().mockResolvedValue([]);
    return { db, deps: { prisma: { forTenant: () => db }, logger } as never };
  };
  const facts = { customerId: CUSTOMER, projectedTotal: 60 };
  beforeEach(() => (withAdvisoryLock as jest.Mock).mockReset());

  it.each(others)("mode $mode: runs the write with no lock and no read", async (check) => {
    const { db, deps: d } = deps();
    const run = jest.fn().mockResolvedValue("done");
    expect(await underCreditSession(d, "order.promote", check, TENANT, facts, run)).toBe("done");
    expect(withAdvisoryLock).not.toHaveBeenCalled();
    expect(statements(db)).toBe(0);
  });

  it("block, no limit: runs the write unlocked", async () => {
    const { deps: d } = deps(null);
    await underCreditSession(d, "order.promote", block, TENANT, facts, async () => "done");
    expect(withAdvisoryLock).not.toHaveBeenCalled();
  });

  it("block with a limit: the write runs inside the 5 s customer lock", async () => {
    const { deps: d } = deps();
    (withAdvisoryLock as jest.Mock).mockImplementation(async (_o, fn) => ({
      acquired: true,
      value: await fn(),
    }));
    const out = await underCreditSession(
      d,
      "order.promote",
      block,
      TENANT,
      facts,
      async () => "done",
    ).catch((e) => e);
    expect((withAdvisoryLock as jest.Mock).mock.calls[0][0]).toEqual({
      family: "customer-credit",
      key: `${TENANT}:${CUSTOMER}`,
      mode: "wait",
      waitMs: 5000,
    });
    expect(out).toBe("done");
  });

  it("a wait past 5 s is the coded retryable 503 and the write never runs", async () => {
    const { deps: d } = deps();
    (withAdvisoryLock as jest.Mock).mockRejectedValue(
      new LockTimeoutError("customer-credit", "k", 5000),
    );
    const run = jest.fn();
    const err: any = await underCreditSession(d, "order.promote", block, TENANT, facts, run).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({ code: "LOCK_UNAVAILABLE" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("the hold the gate hands a write (W-1963 C3)", () => {
  const deps = (mode: string | undefined) => {
    const db = fakeTx();
    db.customer.findFirst.mockResolvedValue({ creditLimit: 1000 });
    const dbAll = {
      ...db,
      invoice: { findMany: jest.fn().mockResolvedValue([]) },
      order: { findMany: jest.fn().mockResolvedValue([]) },
      advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
      invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    };
    return {
      prisma: { getTenantId: () => TENANT, forTenant: () => dbAll },
      entitlements: { hasFlag: jest.fn().mockResolvedValue(true) },
      logger,
      policies: { resolve: jest.fn().mockResolvedValue(mode) },
    } as never;
  };
  const point = { tenantId: TENANT, customerId: CUSTOMER, projectedTotal: 10 };

  it.each(["watch", "off", undefined])("mode %s: the gate hands nothing", async (mode) => {
    const lock = jest.fn();
    await judgeCreditPoint("order.create", deps(mode), { ...point, lock });
    expect(lock).not.toHaveBeenCalled();
  });

  it("block: the gate hands a hold; a refusing gate hands none", async () => {
    const lock = jest.fn();
    await judgeCreditPoint("order.create", deps("block"), { ...point, lock });
    expect(lock).toHaveBeenCalledTimes(1);
    const refused = jest.fn();
    await judgeCreditPoint("order.create", deps("block"), {
      ...point,
      projectedTotal: 5000,
      lock: refused,
    }).catch(() => undefined);
    expect(refused).not.toHaveBeenCalled();
  });

  it("a write with no hold simply runs", async () => {
    const hold: CreditHold | undefined = undefined;
    expect(await underHold(hold, async () => 7)).toBe(7);
  });
});

describe("customer-credit lock, after the email went (W-1963 C3 amendment 1)", () => {
  const facts = {
    customerId: CUSTOMER,
    projectedTotal: 60,
    entity: { type: "Invoice" as const, id: "inv-1" },
  };
  const make = (counted: number) => {
    const db = {
      ...fakeTx(100),
      invoice: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { total: counted, status: "SENT", orderId: null, order: null, payments: [] },
          ]),
      },
      order: { findMany: jest.fn().mockResolvedValue([]) },
      advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
      invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
      auditLog: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    const tx = { ...db, $executeRaw: jest.fn().mockResolvedValue(1) };
    const prisma = {
      forTenant: () => db,
      tenantTransaction: jest.fn(async (fn: any) => fn(tx)),
    };
    return { db, tx, deps: { prisma, logger } as never };
  };
  beforeEach(() => (withAdvisoryLock as jest.Mock).mockReset());
  const free = () =>
    (withAdvisoryLock as jest.Mock).mockImplementation(async (_o, fn) => ({
      acquired: true,
      value: await fn(),
    }));

  it.each(others)("mode $mode: runs the write, no lock, no read, no record", async (check) => {
    const { db, deps } = make(60);
    expect(
      await underCreditAfterDelivery(deps, "invoice.issue", check, TENANT, facts, async () => 1),
    ).toBe(1);
    expect(withAdvisoryLock).not.toHaveBeenCalled();
    expect(db.invoice.findMany).not.toHaveBeenCalled();
  });

  it("block, over the limit, lock free: the write runs, the overrun is recorded once, nothing is thrown", async () => {
    free();
    const { tx, deps } = make(60);
    const run = jest.fn().mockResolvedValue("sent");
    expect(await underCreditAfterDelivery(deps, "invoice.issue", block, TENANT, facts, run)).toBe(
      "sent",
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create.mock.calls[0][0].data.meta).toMatchObject({
      site: "invoice.issue",
      limit: 100,
      counted: 120,
    });
  });

  it("block, under the limit: the write runs and nothing is recorded", async () => {
    free();
    const { tx, deps } = make(10);
    await underCreditAfterDelivery(deps, "invoice.issue", block, TENANT, facts, async () => 1);
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("block, lock busy: the write still runs once, judged without the lock, an overrun recorded", async () => {
    (withAdvisoryLock as jest.Mock).mockRejectedValue(
      new LockTimeoutError("customer-credit", "k", 5000),
    );
    const { tx, deps } = make(60);
    const run = jest.fn().mockResolvedValue("sent");
    expect(await underCreditAfterDelivery(deps, "invoice.issue", block, TENANT, facts, run)).toBe(
      "sent",
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it("block, a busy lock is not waited for: the after-delivery lock is a try-lock (W-2161)", async () => {
    (withAdvisoryLock as jest.Mock).mockResolvedValue({ acquired: false });
    const { tx, deps } = make(60);
    const run = jest.fn().mockResolvedValue("sent");
    await underCreditAfterDelivery(deps, "invoice.issue", block, TENANT, facts, run);
    expect((withAdvisoryLock as jest.Mock).mock.calls[0][0]).toMatchObject({ mode: "try" });
    expect((withAdvisoryLock as jest.Mock).mock.calls[0][0]).not.toHaveProperty("waitMs");
    expect(run).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1); // judged without the lock, the overrun recorded
  });

  it("block, releasing the lock throws after the write: the write stands once and the overrun is recorded (W-2161)", async () => {
    (withAdvisoryLock as jest.Mock).mockImplementation(async (_o, fn) => {
      await fn();
      throw new Error("unlock failed");
    });
    const { tx, deps } = make(60);
    const run = jest.fn().mockResolvedValue("sent");
    expect(await underCreditAfterDelivery(deps, "invoice.issue", block, TENANT, facts, run)).toBe(
      "sent",
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it("a failure of the write itself (not credit) is thrown as it is, and nothing is recorded", async () => {
    free();
    const { tx, deps } = make(60);
    const boom = new Error("void committed meanwhile");
    await expect(
      underCreditAfterDelivery(deps, "invoice.issue", block, TENANT, facts, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("a failed record never fails the send", async () => {
    free();
    const { tx, deps } = make(60);
    tx.auditLog.create.mockRejectedValue(new Error("insert failed"));
    await expect(
      underCreditAfterDelivery(deps, "invoice.issue", block, TENANT, facts, async () => "sent"),
    ).resolves.toBe("sent");
  });
});

describe("after the email went, a credit failure is no verdict and never stops the write (W-1963 C3)", () => {
  const facts = {
    customerId: CUSTOMER,
    projectedTotal: 60,
    entity: { type: "Invoice" as const, id: "inv-1" },
  };
  const errLogger = { error: jest.fn(), warn: jest.fn() };
  const mk = () => {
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
    return { db, deps: { prisma: { forTenant: () => db }, logger: errLogger } as never };
  };
  const free = () =>
    (withAdvisoryLock as jest.Mock).mockImplementation(async (_o, fn) => ({
      acquired: true,
      value: await fn(),
    }));
  const after = (deps: never, run: () => Promise<unknown>) =>
    underCreditAfterDelivery(deps, "invoice.issue", block, TENANT, facts, run);
  beforeEach(() => {
    (withAdvisoryLock as jest.Mock).mockReset();
    errLogger.error.mockClear();
    errLogger.warn.mockReset();
  });

  it("the limit read rejects: the write runs once, its value is returned, one line is logged", async () => {
    const { db, deps } = mk();
    db.customer.findFirst.mockRejectedValue(new Error("connection reset"));
    const run = jest.fn().mockResolvedValue("sent");
    expect(await after(deps, run)).toBe("sent");
    expect(run).toHaveBeenCalledTimes(1);
    expect(errLogger.error).toHaveBeenCalledTimes(1);
    const line = String(errLogger.error.mock.calls[0][0]);
    expect(line).toContain("invoice.issue");
    expect(line).toContain("Invoice:inv-1");
    expect(line).not.toMatch(/60|100/); // no figures
  });

  it("the judge's exposure read rejects: the write runs once and its value is returned", async () => {
    free();
    const { db, deps } = mk();
    db.invoice.findMany.mockRejectedValue(new Error("statement timeout"));
    const run = jest.fn().mockResolvedValue("sent");
    expect(await after(deps, run)).toBe("sent");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("the lock fails with an error that is not a lock timeout: the write still runs once", async () => {
    (withAdvisoryLock as jest.Mock).mockRejectedValue(new Error("pool exhausted"));
    const { deps } = mk();
    const run = jest.fn().mockResolvedValue("sent");
    expect(await after(deps, run)).toBe("sent");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("the lock release fails after the write succeeded: the caller gets the result, the write ran once", async () => {
    (withAdvisoryLock as jest.Mock).mockImplementation(async (_o, fn) => {
      await fn();
      throw new Error("unlock failed");
    });
    const { deps } = mk();
    const run = jest.fn().mockResolvedValue("sent");
    expect(await after(deps, run)).toBe("sent");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("the write's own error is final: thrown as it is, the write ran once", async () => {
    free();
    const { deps } = mk();
    const boom = new Error("void committed meanwhile");
    const run = jest.fn().mockRejectedValue(boom);
    await expect(after(deps, run)).rejects.toBe(boom);
    expect(run).toHaveBeenCalledTimes(1);
  });

  describe("through the invoice send gate (the mode and facts reads)", () => {
    const inv = { id: "inv-1", status: "DRAFT", orderId: null };
    beforeEach(() => free());
    const gateDeps = (over: { mode?: boolean; row?: boolean } = {}) => {
      const db = {
        customer: { findFirst: jest.fn().mockResolvedValue({ creditLimit: 100 }) },
        order: { findMany: jest.fn().mockResolvedValue([]) },
        advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
        invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
        invoice: {
          findMany: jest.fn().mockResolvedValue([]),
          findFirst: over.row
            ? jest.fn().mockRejectedValue(new Error("statement timeout"))
            : jest.fn().mockResolvedValue({ customerId: CUSTOMER, total: 60, payments: [] }),
        },
      };
      return {
        prisma: { getTenantId: () => TENANT, forTenant: () => db },
        entitlements: {
          hasFlag: over.mode
            ? jest.fn().mockRejectedValue(new Error("pool timeout"))
            : jest.fn().mockResolvedValue(true),
        },
        logger: errLogger,
        policies: { resolve: jest.fn().mockResolvedValue("block") },
      } as never;
    };
    it("the mode read rejects: the write runs once", async () => {
      const run = jest.fn().mockResolvedValue("sent");
      expect(await holdSendCredit(gateDeps({ mode: true }), inv, undefined, run, true)).toBe(
        "sent",
      );
      expect(run).toHaveBeenCalledTimes(1);
    });
    it("the invoice facts read rejects: the write runs once, one line is logged", async () => {
      const run = jest.fn().mockResolvedValue("sent");
      expect(await holdSendCredit(gateDeps({ row: true }), inv, undefined, run, true)).toBe("sent");
      expect(run).toHaveBeenCalledTimes(1);
      expect(errLogger.error).toHaveBeenCalledTimes(1);
    });
    it("the refusing form is unchanged: a facts read failure before the email still throws", async () => {
      const run = jest.fn();
      await expect(holdSendCredit(gateDeps({ row: true }), inv, undefined, run)).rejects.toThrow(
        "statement timeout",
      );
      expect(run).not.toHaveBeenCalled();
    });
  });
});
