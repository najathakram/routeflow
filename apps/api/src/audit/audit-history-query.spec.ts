import { BadRequestException } from "@nestjs/common";
import { AUDIT_SUPPORT_ACTOR_NAME } from "./audit-event-registry";
import { auditReadableActions } from "./audit-history-fields";
import { stockAdjustedEvent } from "../inventory/stock-audit";
import { STOCK_MARK } from "../inventory/stock-mark";
import { Prisma } from "@prisma/client";
import { decodeAuditCursor, encodeAuditCursor, readAuditHistory } from "./audit-history-query";

/**
 * W-1504 PR-7a (R12; T26): the reader is never an unscoped read. The SA-1551 guard pattern: an empty tenant throws, a
 * missing tenant context throws, and a request tenant that differs from the asked tenant throws, before any query.
 */
const neverDb = () =>
  new Proxy(
    {},
    {
      get: () => {
        throw new Error("no query may run");
      },
    },
  ) as never;
const ctx = (t: string | null) => ({ getOrNull: () => t });
const entity = { type: "invoice", id: "i1" } as const;

describe("readAuditHistory scope guard (T26)", () => {
  it("an empty tenantId throws before any query", async () => {
    await expect(
      readAuditHistory(neverDb(), { costVisible: true, tenantId: "", tenantContext: null, entity }),
    ).rejects.toThrow(/tenant id/);
  });

  it("a missing tenantContext throws (null only on a system path)", async () => {
    await expect(
      readAuditHistory(neverDb(), {
        costVisible: true,
        tenantId: "t1",
        tenantContext: undefined as never,
        entity,
      }),
    ).rejects.toThrow(/tenantContext/);
  });

  it("a request tenant that differs from the asked tenant throws", async () => {
    await expect(
      readAuditHistory(neverDb(), {
        costVisible: true,
        tenantId: "t1",
        tenantContext: ctx("t2"),
        entity,
      }),
    ).rejects.toThrow(/differs/);
  });

  it("entity and feed filters together throw", async () => {
    await expect(
      readAuditHistory(neverDb(), {
        costVisible: true,
        tenantId: "t1",
        tenantContext: ctx("t1"),
        entity,
        area: "CREDIT",
      }),
    ).rejects.toThrow(/either/);
  });

  it.each([0, 51, 1.5])("a limit of %p throws", async (limit) => {
    await expect(
      readAuditHistory(neverDb(), {
        costVisible: true,
        tenantId: "t1",
        tenantContext: ctx("t1"),
        entity,
        limit,
      }),
    ).rejects.toThrow(/limit/);
  });
});

describe("audit cursor", () => {
  it("round-trips (at, id)", () => {
    const at = new Date("2026-11-30T12:00:00.123Z");
    expect(decodeAuditCursor(encodeAuditCursor(at, "abc"))).toEqual({ at, id: "abc" });
  });

  it.each([
    "",
    "not-base64!",
    Buffer.from("x|y").toString("base64url"),
    Buffer.from("[1]").toString("base64url"),
  ])("a malformed cursor %p is a 400, never a 500", (c) => {
    expect(() => decodeAuditCursor(c)).toThrow(BadRequestException);
  });
});

/**
 * SA-Q7 (prod, 2026-12-01): the 30-day feed's p95 is 8.26 ms; the unbounded feed walks the whole createdAt index
 * (p95 980 ms). Until PR-S's (tenantId, createdAt) index lands, every feed query carries a createdAt window of at most
 * AUDIT_ACTIVITY_DEFAULT_DAYS, and a wider ask is refused with AUDIT_RANGE_TOO_WIDE before any query.
 */
describe("the Activity feed is always bounded (SA-Q7)", () => {
  const DAY = 86_400_000;
  const now = new Date("2026-12-01T12:00:00.000Z");
  const feedDb = () => {
    const calls: { where: unknown }[] = [];
    const db = {
      auditLog: { findMany: jest.fn(async (a: { where: unknown }) => (calls.push(a), [])) },
      user: { findMany: jest.fn(async () => []) },
    };
    return { db: db as never, calls };
  };
  const windowOf = (where: unknown): { gte: Date; lte: Date } => {
    const and = (where as { AND: Record<string, unknown>[] }).AND;
    const range = and.map((w) => w.createdAt).find(Boolean) as { gte?: Date; lte?: Date };
    expect(range?.gte).toBeInstanceOf(Date);
    expect(range?.lte).toBeInstanceOf(Date);
    return range as { gte: Date; lte: Date };
  };
  const feed = (extra: Record<string, unknown>) => ({
    costVisible: true,
    tenantId: "t1",
    tenantContext: ctx("t1"),
    now,
    ...extra,
  });

  it.each([
    ["no range", {}],
    ["only from", { from: new Date(now.getTime() - 10 * DAY) }],
    ["only to", { to: new Date(now.getTime() - 40 * DAY) }],
    ["a full 30 days", { from: new Date(now.getTime() - 30 * DAY), to: now }],
  ])("%s: the feed query carries both bounds, at most 30 days apart", async (_n, extra) => {
    const { db, calls } = feedDb();
    await readAuditHistory(db, feed(extra));
    expect(calls).toHaveLength(1);
    const { gte, lte } = windowOf(calls[0].where);
    expect(lte.getTime() - gte.getTime()).toBeLessThanOrEqual(30 * DAY);
  });

  it("no range reads the last 30 days up to now", async () => {
    const { db, calls } = feedDb();
    await readAuditHistory(db, feed({}));
    expect(windowOf(calls[0].where)).toEqual({ gte: new Date(now.getTime() - 30 * DAY), lte: now });
  });

  it.each([
    ["from 31 days ago", { from: new Date(now.getTime() - 31 * DAY) }],
    ["a 2-year range", { from: new Date("2024-01-01T00:00:00Z"), to: now }],
  ])("%s is refused with AUDIT_RANGE_TOO_WIDE before any query", async (_n, extra) => {
    const err = await readAuditHistory(neverDb(), feed(extra)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      code: "AUDIT_RANGE_TOO_WIDE",
    });
  });

  it("a start after the end is a 400 before any query, never an empty page", async () => {
    const err = await readAuditHistory(
      neverDb(),
      feed({ from: now, to: new Date(now.getTime() - DAY) }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
  });

  it("a cursor older than the window still reads inside it (the bound is ANDed with the cursor)", async () => {
    const { db, calls } = feedDb();
    const page = await readAuditHistory(
      db,
      feed({ cursor: encodeAuditCursor(new Date(now.getTime() - 400 * DAY), "z") }),
    );
    const { gte } = windowOf(calls[0].where);
    expect(gte).toEqual(new Date(now.getTime() - 30 * DAY));
    expect(page).toEqual({ entries: [], nextCursor: null });
  });
});

/**
 * R13 (amended by plan-w1504, R-715): a caller `maySeeCost` refuses never receives a COST-area row. The reader takes
 * `costVisible` from its caller and leaves those actions out of the QUERY, so a page is still a full page.
 */
describe("COST-area rows follow the caller's cost access", () => {
  const db = () => {
    const calls: { where: unknown }[] = [];
    const d = {
      auditLog: { findMany: jest.fn(async (a: { where: unknown }) => (calls.push(a), [])) },
      stockMovement: { findMany: jest.fn(async () => []) },
      invoicePayment: { findMany: jest.fn(async () => []) },
      user: { findMany: jest.fn(async () => []) },
    };
    return { db: d as never, calls };
  };
  const hiddenOf = (where: unknown): string[] => {
    const and = (where as { AND: Record<string, unknown>[] }).AND;
    const a = and.map((w) => w.action as { notIn?: string[] } | undefined).find((x) => x?.notIn);
    return a?.notIn ?? [];
  };
  const product = { type: "Product", id: "p1" } as const;

  it("costVisible false: a product's history query leaves out every COST action", async () => {
    const { db: d, calls } = db();
    await readAuditHistory(d, {
      tenantId: "t1",
      tenantContext: ctx("t1"),
      entity: product,
      costVisible: false,
    });
    expect(hiddenOf(calls[0].where)).toContain("product.cost-changed");
  });

  it("costVisible false: a pre-v1 product.pack_introduced row (legacy adapter, COST) is left out too (T33a)", async () => {
    const { db: d, calls } = db();
    await readAuditHistory(d, {
      tenantId: "t1",
      tenantContext: ctx("t1"),
      entity: product,
      costVisible: false,
    });
    expect(hiddenOf(calls[0].where)).toContain("product.pack_introduced");
  });

  it("costVisible false: the feed leaves them out too, even when the COST area is asked for", async () => {
    const { db: d, calls } = db();
    await readAuditHistory(d, {
      tenantId: "t1",
      tenantContext: ctx("t1"),
      area: "COST",
      costVisible: false,
    });
    expect(hiddenOf(calls[0].where)).toContain("product.cost-changed");
  });

  it("costVisible true: nothing is left out", async () => {
    const { db: d, calls } = db();
    await readAuditHistory(d, {
      tenantId: "t1",
      tenantContext: ctx("t1"),
      entity: product,
      costVisible: true,
    });
    expect(hiddenOf(calls[0].where)).toEqual(auditReadableActions("STOCK"));
  });

  it("W-1504 PR2: a product's history leaves out stock.adjusted (the ledger lines are its stock trail); the feed keeps it", async () => {
    const one = db();
    await readAuditHistory(one.db, {
      tenantId: "t1",
      tenantContext: ctx("t1"),
      entity: product,
      costVisible: true,
    });
    expect(hiddenOf(one.calls[0].where)).toEqual(auditReadableActions("STOCK"));
    const feed = db();
    await readAuditHistory(feed.db, {
      tenantId: "t1",
      tenantContext: ctx("t1"),
      area: "STOCK",
      costVisible: true,
    });
    expect(hiddenOf(feed.calls[0].where)).toEqual([]);
  });
});

/**
 * W-1504 PR2 (R-2472 F1, F3): a product's History reads the ledger. The ledger line and the `stock.adjusted` row of one
 * movement say the same before, after and reason (one rule), and the line names who really acted (the row's actor),
 * not the JWT user a support token carries.
 */
describe("a product's ledger line and its stock.adjusted row", () => {
  const move = {
    id: "mv1",
    createdAt: new Date("2026-12-07T10:00:00.000Z"),
    type: "ADJUSTMENT",
    quantity: new Prisma.Decimal("-2.0004"),
    stockAfter: new Prisma.Decimal("98"),
    performedById: "tenant-user",
    reason: "DAMAGED",
    reasonNote: " two broken ",
    reference: null,
  };
  const dbWith = (auditRows: unknown[]) => {
    const audit = jest.fn(async (a: { where: { OR?: unknown } }) => (a.where.OR ? auditRows : []));
    return {
      db: {
        auditLog: { findMany: audit },
        stockMovement: { findMany: jest.fn(async () => [move]) },
        invoicePayment: { findMany: jest.fn(async () => []) },
        user: { findMany: jest.fn(async () => [{ id: "tenant-user", username: "acme-op" }]) },
      } as never,
      audit,
    };
  };
  const read = (d: never) =>
    readAuditHistory(d, {
      tenantId: "t1",
      tenantContext: ctx("t1"),
      entity: { type: "Product", id: "p1" },
      costVisible: true,
    });

  it("say the same before, after and reason", async () => {
    const ev = stockAdjustedEvent({
      tenantId: "t1",
      planned: move,
      applied: { id: "mv1", productId: "p1", stockAfter: move.stockAfter },
      performedById: "tenant-user",
    });
    const { entries } = await read(dbWith([]).db);
    expect([entries[0].before, entries[0].after, entries[0].reason]).toEqual([
      ev.before,
      ev.after,
      ev.reason,
    ]);
    expect(entries[0].before).toEqual({ stock: 100 });
  });

  it("W-3429: a marked note is the reason of its line, an ordinary note stays out", async () => {
    const line = async (notes: string | null) => {
      const h = dbWith([]);
      const row = { ...move, reason: null, reasonNote: null, notes };
      (h.db as any).stockMovement.findMany = jest.fn(async (q: any) =>
        // as Prisma answers: only what was asked for
        [Object.fromEntries(Object.entries(row).filter(([k]) => q.select[k]))],
      );
      return (await read(h.db)).entries[0].reason;
    };
    const words = `${STOCK_MARK}these 3 were already back since Dec 28`;
    expect(await line(words)).toBe(words); // wrong: null
    expect(await line("Counted twice")).toBeNull();
    expect(await line(null)).toBeNull();
  });

  it("with no audit row (an older movement) names the ledger's user", async () => {
    const { entries } = await read(dbWith([]).db);
    expect(entries[0].actor).toEqual({ id: "tenant-user", name: "acme-op" });
    expect(entries[0].bySupport).toBe(false);
  });

  it("with a support-made row, shows Support and not the tenant user", async () => {
    const row = {
      userId: "tenant-user",
      impersonatedBy: "sa-operator-1",
      meta: { refs: [{ type: "StockMovement", id: "mv1" }] },
    };
    const { entries } = await read(dbWith([row]).db);
    expect(entries[0].bySupport).toBe(true);
    expect(entries[0].actor).toEqual({ id: null, name: AUDIT_SUPPORT_ACTOR_NAME });
  });
});

/** W-3902: a cost line says whether its figures are per piece today, and the old cost in today's pieces. */
describe("a cost line carries its old cost in today's pieces", () => {
  const DAY = 86_400_000;
  const NOW = Date.parse("2026-12-20T10:00:00.000Z");
  const row = (id: string, entityId: string, days: number, action: string, meta: object) => ({
    id,
    entityId,
    createdAt: new Date(NOW + days * DAY),
    userId: null,
    impersonatedBy: null,
    action,
    entityType: "Product",
    meta,
  });
  const cost = (id: string, entityId: string, days: number, before: object, extra?: object) =>
    row(id, entityId, days, "product.cost-changed", {
      v: 1,
      via: "STAFF",
      before,
      after: { averageCost: 24 },
      refs: [],
      ...(extra && { extra }),
    });
  const PACK = row("pk", "p1", 0, "product.pack_introduced", {
    reading: "box",
    to: 10,
    marksCost: true,
  });
  const run = async (rows: object[], scope: object) => {
    const findMany = jest.fn(async ({ where }: { where: { action?: unknown } }) =>
      where.action === "product.pack_introduced" ? [PACK] : rows,
    );
    const many = { findMany: jest.fn(async () => []) };
    const d = { auditLog: { findMany }, stockMovement: many, user: many, product: many };
    const page = await readAuditHistory(d as never, {
      tenantId: "t1",
      tenantContext: ctx("t1"),
      costVisible: true,
      now: new Date(NOW + 2 * DAY),
      ...scope,
    });
    return { costs: new Map(page.entries.map((e) => [e.id, e.cost])), findMany };
  };
  const LINES = [
    cost("after", "p1", 1, { averageCost: 2 }),
    cost("other", "p2", -1, { averageCost: 20 }),
    cost("before", "p1", -1, { averageCost: 20 }),
    cost("none", "p1", -2, { averageCost: null }),
    cost("own", "p1", 1, { averageCost: 3 }, { packSave: true }),
  ];

  it.each([
    ["History", { entity: { type: "Product", id: "p1" } }],
    ["Activity", {}],
  ])(
    "%s: each line by its own product's packs, in one extra read for this business",
    async (_n, scope) => {
      const { costs, findMany } = await run(LINES, scope);
      expect(Object.fromEntries(costs)).toEqual({
        after: { perPiece: true, putBack: 2 },
        other: { perPiece: true, putBack: 20 },
        before: { perPiece: false, putBack: 2 },
        none: { perPiece: false, putBack: null },
        own: { perPiece: false, putBack: null },
      });
      expect(findMany).toHaveBeenCalledTimes(2);
      expect(findMany.mock.calls[1][0].where).toMatchObject({
        tenantId: "t1",
        entityType: "Product",
        entityId: { in: expect.arrayContaining(["p1", "p2"]) },
      });
    },
  );

  it("a page without a cost line reads nothing more", async () => {
    const { costs, findMany } = await run([row("x", "p1", 0, "product.updated", {})], {});
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(costs.get("x")).toBeUndefined();
  });
});
