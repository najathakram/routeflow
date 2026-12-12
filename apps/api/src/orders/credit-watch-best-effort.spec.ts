import { ConflictException, Logger } from "@nestjs/common";
import { assertWithinCreditLimit } from "./credit-limit-guard";
import { judgeCreditAt } from "./credit-sites";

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
    const line = String(logged.mock.calls[0][0]);
    expect(line).toContain("site=order.rehome");
    expect(line).toContain("entity=Order:order-1");
    expect(line).toContain("tenant=tenant-1");
    expect(line).not.toMatch(/limit|counted|\b50\b|\b60\b/); // no figures
  });

  it("watch: a record that succeeds releases its savepoint and logs nothing", async () => {
    const db = tx();
    await judgeCreditAt("order.rehome", ctx(db, "watch") as never, facts());
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    expect(db.sql.some((q) => q.startsWith("RELEASE SAVEPOINT"))).toBe(true);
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
