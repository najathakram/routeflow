import { ConflictException, Logger } from "@nestjs/common";
import { assertWithinCreditLimit } from "./credit-limit-guard";
import { creditBeforeMove, judgeCreditAt, judgeCreditMove } from "./credit-sites";

/**
 * W-1963 C2: under watch the audit record never fails the write (it runs under a savepoint and a failure is logged once);
 * under block the record stays in the transaction and a failed insert still aborts. A move or merge is judged like a new
 * order: it adds a positive amount and the customer is over the limit after it.
 */

const check = (mode: "watch" | "block") => ({ stored: mode, applied: true, mode }) as never;
const OPERATOR = { role: "OPERATOR" };

/** A transaction client: the customer owes `counted`, the limit is `limit`; the audit insert fails when `insert` rejects. */
function tx(over: { limit?: number; counted?: number; insert?: jest.Mock } = {}) {
  const sql: string[] = [];
  return {
    sql,
    $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
      sql.push(strings.join("?"));
      return 0;
    }),
    customer: { findFirst: jest.fn().mockResolvedValue({ creditLimit: over.limit ?? 50 }) },
    invoice: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { total: over.counted ?? 60, status: "SENT", orderId: null, order: null, payments: [] },
        ]),
    },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    auditLog: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: over.insert ?? jest.fn().mockResolvedValue({}),
    },
  };
}

const ctx = (db: unknown, mode: "watch" | "block") => ({
  db,
  check: check(mode),
  logger: { warn: jest.fn(), error: jest.fn() },
  tenantId: "tenant-1",
  record: true as const,
});
const facts = (moved = 60) => ({
  customerId: "cust-1",
  projectedTotal: moved,
  moved: true,
  ref: "cust-1",
  entity: { type: "Order" as const, id: "order-1" },
  principal: OPERATOR,
});

describe("the Watch record is best-effort", () => {
  let logged: jest.SpyInstance;
  beforeEach(() => {
    logged = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });
  afterEach(() => logged.mockRestore());

  it("watch: a failing audit insert rolls back to its savepoint, logs once and the write still saves", async () => {
    const db = tx({ insert: jest.fn().mockRejectedValue(new Error("insert refused")) });
    await expect(judgeCreditAt("order.rehome", ctx(db, "watch") as never, facts())).resolves.toBe(
      "watch",
    );
    expect(db.sql.filter((q) => q.startsWith("SAVEPOINT"))).toHaveLength(1);
    expect(db.sql.filter((q) => q.startsWith("ROLLBACK TO SAVEPOINT"))).toHaveLength(1);
    expect(db.sql.some((q) => q.startsWith("RELEASE"))).toBe(false);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]).toHaveLength(1); // exactly one argument: a string, never the error object
    expect(typeof logged.mock.calls[0][0]).toBe("string");
    const line = String(logged.mock.calls[0][0]);
    expect(line).not.toContain("insert refused"); // never the error's message
    expect(line).toContain("site=order.rehome");
    expect(line).toContain("entity=Order:order-1");
    expect(line).toContain("tenant=tenant-1");
    expect(line).toContain("error=Error");
    expect(line).not.toMatch(/limit|counted|\b50\b|\b60\b/); // no figures
  });

  it("watch: a record that succeeds releases its savepoint and logs nothing", async () => {
    const db = tx();
    await judgeCreditAt("order.rehome", ctx(db, "watch") as never, facts());
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    expect(db.sql.some((q) => q.startsWith("RELEASE SAVEPOINT"))).toBe(true);
    expect(logged).not.toHaveBeenCalled();
  });

  it("watch: the log line carries a Postgres code when there is one, never the message", async () => {
    const err = Object.assign(new Error("duplicate key value violates unique constraint (acme)"), {
      code: "23505",
    });
    const db = tx({ insert: jest.fn().mockRejectedValue(err) });
    await judgeCreditAt("order.rehome", ctx(db, "watch") as never, facts());
    const line = String(logged.mock.calls[0][0]);
    expect(line).toContain("error=23505");
    expect(line).not.toContain("acme");
  });

  it("watch with no raw client (no savepoint possible): the insert error is rethrown, not swallowed", async () => {
    const db = tx();
    delete (db as { $executeRaw?: unknown }).$executeRaw;
    await expect(
      judgeCreditAt("order.rehome", ctx(db, "watch") as never, facts()),
    ).rejects.toThrow();
    expect(logged).not.toHaveBeenCalled();
  });

  it("watch: a serialization conflict is the write's own and still propagates", async () => {
    const conflict = Object.assign(new Error("conflict"), { code: "P2034" });
    const db = tx({ insert: jest.fn().mockRejectedValue(conflict) });
    await expect(judgeCreditAt("order.rehome", ctx(db, "watch") as never, facts())).rejects.toBe(
      conflict,
    );
  });

  it("block (control): the record stays in the transaction, no savepoint, and a failing insert still aborts", async () => {
    const boom = new Error("insert refused");
    const db = tx({ insert: jest.fn().mockRejectedValue(boom) });
    await expect(judgeCreditAt("order.rehome", ctx(db, "block") as never, facts())).rejects.toBe(
      boom,
    );
    expect(db.sql.some((q) => q.includes("SAVEPOINT"))).toBe(false);
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("a move is judged like a new order", () => {
  const guard = (counted: number, moved: number, limit = 100) => {
    const db = tx({ limit, counted });
    return assertWithinCreditLimit(db, "cust-1", null, moved, true, { movedIn: moved });
  };

  it("already over the limit, a positive move is judged", async () => {
    await expect(guard(150, 30)).rejects.toBeInstanceOf(ConflictException);
  });
  it("under the limit, a move that takes it over is judged", async () => {
    await expect(guard(110, 50)).rejects.toBeInstanceOf(ConflictException);
  });
  it("a move that keeps it under is not judged", async () => {
    await expect(guard(80, 30)).resolves.toBeUndefined();
  });
  it("a zero or negative move onto an over-limit customer is not judged", async () => {
    await expect(guard(150, 0)).resolves.toBeUndefined();
    await expect(guard(150, -20)).resolves.toBeUndefined();
  });
});

describe("a customer move records only the exposure it really added", () => {
  const move = (db: ReturnType<typeof tx>, before: number | undefined) =>
    judgeCreditMove("order.rehome", ctx(db, "watch") as never, before, {
      customerId: "cust-1",
      ref: "cust-1",
      entity: { type: "Order", id: "order-1" },
      principal: OPERATOR,
    });

  it("it added a positive amount and the customer is over after it: recorded", async () => {
    const db = tx({ limit: 50, counted: 60 });
    await expect(move(db, 0)).resolves.toBe("watch");
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
  });
  it("it added nothing (a PAID or VOID invoice): not judged, nothing recorded, even over the limit", async () => {
    const db = tx({ limit: 50, counted: 60 });
    await expect(move(db, 60)).resolves.toBe("allow");
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });
  it("exposure after the move exactly equal to the limit is not over: nothing recorded", async () => {
    const db = tx({ limit: 60, counted: 60 });
    await expect(move(db, 0)).resolves.toBe("allow");
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });
  it("one cent over the limit is recorded", async () => {
    const db = tx({ limit: 59.99, counted: 60 });
    await expect(move(db, 0)).resolves.toBe("watch");
  });
  it("unset or off: no exposure is read before or after (merge and move)", async () => {
    for (const mode of [undefined, { stored: "off", applied: true, mode: "off" }, false] as const) {
      const db = tx();
      for (const site of ["customer.merge", "order.rehome"] as const)
        await expect(creditBeforeMove(site, db, mode as never, "cust-1")).resolves.toBeUndefined();
      await expect(move(db, undefined)).resolves.toBe("allow");
      expect(db.invoice.findMany).not.toHaveBeenCalled();
      expect(db.order.findMany).not.toHaveBeenCalled();
    }
  });
});
