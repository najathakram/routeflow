/**
 * W-3037: a second change on the same day replaces the first, and agent dates are the business's day.
 * The REAL sales-agents service, commission engine and statements service over one in-memory db.
 */
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { SalesAgentsService } from "./sales-agents.service";
import { CommissionEngineService } from "./commission-engine.service";
import { CommissionStatementsService } from "./commission-statements.service";
import { assertMayReadHistory } from "../audit/audit.controller";

type Row = Record<string, any>;

const OPEN_KEY = (r: Row) => (r.effectiveTo == null ? r.customerId : null);
const UNIQUE: Record<string, (r: Row) => unknown> = {
  agentAssignment: OPEN_KEY,
  salesAgentRate: (r) => `${r.agentId}|${r.effectiveFrom.getTime()}`,
  customerCommissionRate: (r) => `${r.customerId}|${r.effectiveFrom.getTime()}`,
};

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === "OR") return want.some((w: Row) => matches(row, w));
    const have = row[key];
    if (want === null) return have == null;
    if (want instanceof Date) return have?.getTime() === want.getTime();
    if (typeof want !== "object") return have === want;
    return Object.entries(want as Row).every(([op, v]) => {
      if (op === "gt") return have != null && have > v;
      if (op === "gte") return have != null && have >= v;
      if (op === "lt") return have != null && have < v;
      if (op === "lte") return have != null && have <= v;
      if (op === "in") return v.includes(have);
      if (op === "not") return have !== v;
      if (op === "startsWith") return have?.startsWith(v);
      throw new Error(`fake db: unknown filter ${op}`);
    });
  });
}

function fakeDb(zone: string) {
  const tables: Record<string, Row[]> = {};
  const rows = (name: string) => (tables[name] ??= []);
  let ids = 0;
  let writes = 0;

  const withRelations = (name: string, row: Row | undefined) => {
    if (!row) return null;
    if (name === "commissionAccrual") {
      return {
        ...row,
        adjustments: rows("commissionAdjustment")
          .filter((a) => a.accrualId === row.id)
          .map((a) => ({
            ...a,
            line: rows("commissionStatementLine").find((l) => l.adjustmentId === a.id) ?? null,
          })),
      };
    }
    if (name === "invoice") {
      return {
        ...row,
        commissionAccruals: rows("commissionAccrual")
          .filter((a) => a.invoiceId === row.id)
          .map((a) => withRelations("commissionAccrual", a)),
      };
    }
    if (name === "commissionStatement") return { ...row, carriedInto: [] };
    if (name === "agentAssignment") {
      return { ...row, agent: rows("salesAgent").find((a) => a.id === row.agentId) };
    }
    return { ...row };
  };

  const select = (name: string, where: Row = {}) => {
    if (name === "invoice" && !where.id) {
      const from: Date = where.OR[0].issueDate.gte;
      const { id, agentAssignments } = where.customer;
      return rows(name).filter(
        (i) =>
          i.issueDate >= from &&
          (id
            ? i.customerId === id
            : !agentAssignments ||
              rows("agentAssignment").some(
                (a) => a.customerId === i.customerId && a.agentId === agentAssignments.some.agentId,
              )),
      );
    }
    const { adjustments, ...plain } = where;
    const found = rows(name).filter((r) => matches(r, plain));
    if (!adjustments) return found;
    return found.filter((r) =>
      withRelations(name, r)!.adjustments.some((a: Row) => a.line === null),
    );
  };

  const clash = (name: string, row: Row) => {
    const key = UNIQUE[name];
    if (!key || key(row) == null) return;
    if (rows(name).some((r) => r !== row && key(r) === key(row))) {
      throw Object.assign(new Error("unique"), { code: "P2002" });
    }
  };

  const model = (name: string) => ({
    findMany: async (args: Row = {}) => select(name, args.where).map((r) => withRelations(name, r)),
    findUnique: async (args: Row) => withRelations(name, select(name, args.where)[0]),
    findFirst: async (args: Row = {}) => {
      const order: Row[] = [args.orderBy ?? []].flat();
      const sorted = [...select(name, args.where)].sort((a, b) => {
        for (const o of order) {
          const [[k, dir]] = Object.entries(o);
          if (+a[k] !== +b[k] && k !== "statementNumber")
            return (+a[k] - +b[k]) * (dir === "asc" ? 1 : -1);
        }
        return 0;
      });
      return withRelations(name, sorted[0]);
    },
    create: async ({ data }: Row) => {
      // `createdAt` follows insertion order, whatever the fake clock says.
      const row = { id: `${name}-${++ids}`, createdAt: new Date(ids), ...data };
      if (name === "agentAssignment") row.effectiveTo ??= null;
      clash(name, row);
      rows(name).push(row);
      writes++;
      return { ...row };
    },
    update: async ({ where, data }: Row) => {
      const row = select(name, where)[0];
      Object.assign(row, data);
      writes++;
      return { ...row };
    },
    updateMany: async ({ where, data }: Row) => {
      const found = select(name, where);
      found.forEach((r) => Object.assign(r, data));
      writes += found.length;
      return { count: found.length };
    },
    delete: async ({ where }: Row) => {
      const row = select(name, where)[0];
      rows(name).splice(rows(name).indexOf(row), 1);
      writes++;
      return row;
    },
  });

  const client: Row = new Proxy(
    { $executeRaw: async () => 0 },
    { get: (t: Row, k: string) => (k in t ? t[k] : k === "then" ? undefined : model(k)) },
  );
  const prisma: any = new Proxy(
    {
      getTenantId: () => "t1",
      forTenant: () => client,
      // One rollback per failed transaction, so "nothing half saved" is real.
      tenantTransaction: async (fn: (tx: Row) => Promise<unknown>) => {
        const before = structuredClone(tables);
        try {
          return await fn(client);
        } catch (err) {
          for (const k of Object.keys(tables)) tables[k] = before[k] ?? [];
          throw err;
        }
      },
      tenantConfig: { findUnique: async () => ({ timezone: zone }) },
    } as Row,
    { get: (t, k: string) => (k in t ? t[k] : client[k]) },
  );
  return { prisma, client, rows, writes: () => writes };
}

const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const user = { sub: "u1", role: "TENANT_ADMIN" } as any;
/** 8 PM on Dec 25 in Chicago; 9 AM on Dec 26 in Sydney. */
const CHICAGO_EVENING = "2026-12-26T02:00:00.000Z";
const SYDNEY_MORNING = "2026-12-25T22:00:00.000Z";
const TODAY = "2026-12-25";

function setup(zone = "America/Chicago", now = CHICAGO_EVENING) {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] }).setSystemTime(new Date(now));
  const db = fakeDb(zone);
  const audit = { log: jest.fn() };
  const engine = new CommissionEngineService(
    db.prisma,
    { hasFlag: async () => true } as any,
    audit as any,
  );
  const recompute = jest.spyOn(engine, "recomputeCommissionRange");
  const service = new SalesAgentsService(db.prisma, engine, audit as any);
  const statements = new CommissionStatementsService(db.prisma);
  for (const [id, name] of [
    ["A", "Ann"],
    ["B", "Ben"],
  ]) {
    db.rows("salesAgent").push({ id, name, status: "ACTIVE", deletedAt: null });
    db.rows("salesAgentRate").push({
      id: `rate-${id}`,
      agentId: id,
      ratePct: 10,
      effectiveFrom: day("2026-01-01"),
    });
  }
  for (const id of ["c1", "c2", "c3"]) db.rows("customer").push({ id, businessName: `Acme ${id}` });

  const assign = (agentId: string, from: Date, to: Date | null = null, customerId = "c1") =>
    db.client.agentAssignment.create({
      data: { customerId, agentId, effectiveFrom: from, effectiveTo: to },
    });
  /** A SENT invoice of 1000, fully paid in cash, dated `issued`. */
  const sale = (id: string, issued = TODAY, customerId = "c1") => {
    db.rows("invoice").push({
      id,
      invoiceNumber: id,
      customerId,
      status: "SENT",
      subtotal: 1000,
      discount: 0,
      total: 1000,
      issueDate: day(issued),
      order: null,
      recurringInvoice: null,
      items: [],
      payments: [{ amount: 1000, method: "CASH", status: "PAID" }],
    });
    return engine.syncInvoiceCommission(id);
  };
  /** What one agent holds: each accrual's payable, claimed, adjustments and drift. */
  const ledger = (agentId: string) => {
    const money = db
      .rows("commissionAccrual")
      .filter((a) => a.agentId === agentId)
      .map((a) => {
        const adj = db.rows("commissionAdjustment").filter((x) => x.accrualId === a.id);
        const adjusted = adj.reduce((s, x) => s + x.amount, 0);
        return {
          payable: a.payableAmount,
          claimed: a.claimedAmount,
          adjusted,
          drift: a.payableAmount - a.claimedAmount - adjusted,
          unswept: adj
            .filter((x) => !db.rows("commissionStatementLine").some((l) => l.adjustmentId === x.id))
            .reduce((s, x) => s + x.amount, 0),
        };
      });
    return money;
  };
  const assignments = (customerId = "c1") =>
    db
      .rows("agentAssignment")
      .filter((a) => a.customerId === customerId)
      .map((a) => [a.agentId, a.effectiveFrom.toISOString(), a.effectiveTo?.toISOString() ?? null]);
  const history = () =>
    db.rows("auditLog").map((l) => ({
      action: l.action,
      entityType: l.entityType,
      entityId: l.entityId,
      userId: l.userId,
      impersonatedBy: l.impersonatedBy,
      before: l.meta.before,
      after: l.meta.after,
      refs: l.meta.refs,
    }));
  return { db, engine, recompute, service, statements, assign, sale, ledger, assignments, history };
}

const at = (d: string) => `${d}T00:00:00.000Z`;
const lastMs = (d: string) => `${d}T23:59:59.999Z`;

afterEach(() => jest.useRealTimers());

describe("same business day: the second assignment replaces the first", () => {
  it("single: the old row is closed at its own start and kept, one history line", async () => {
    const t = setup();
    await t.assign("A", day(TODAY));
    await t.service.addAssignment("B", { customerId: "c1", effectiveFrom: TODAY }, user);
    expect(t.assignments()).toEqual([
      ["A", at(TODAY), at(TODAY)],
      ["B", at(TODAY), null],
    ]);
    expect(t.history()).toEqual([
      {
        action: "sales-agent.customer-moved",
        entityType: "SalesAgent",
        entityId: "B",
        userId: "u1",
        impersonatedBy: null,
        before: { agent: "Ann" },
        after: { agent: "Ben" },
        refs: [{ type: "Customer", id: "c1", label: "Acme c1" }],
      },
    ]);
  });

  it("bulk, mixed with a customer that has none", async () => {
    const t = setup();
    await t.assign("A", day(TODAY));
    await t.service.addAssignmentsBulk(
      "B",
      { customerIds: ["c1", "c2"], effectiveFrom: TODAY },
      user,
    );
    expect(t.assignments()).toHaveLength(2);
    expect(t.assignments("c2")).toEqual([["B", at(TODAY), null]]);
    expect(t.history()).toHaveLength(1);
    expect(t.recompute).toHaveBeenCalledWith({ agentId: "B" }, day(TODAY));
  });

  it("the same agent again writes nothing and works nothing out", async () => {
    const t = setup();
    await t.assign("A", day(TODAY));
    const before = t.db.writes();
    const res = await t.service.addAssignment("A", { customerId: "c1" }, user);
    const bulk = await t.service.addAssignmentsBulk("A", { customerIds: ["c1"] }, user);
    expect(res.assignment).toMatchObject({ agentId: "A", effectiveTo: null });
    expect(bulk.assignments).toHaveLength(1);
    expect(t.db.writes()).toBe(before);
    expect(t.recompute).not.toHaveBeenCalled();
  });

  it("an older start day typed exactly is still refused", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    await expect(
      t.service.addAssignment("B", { customerId: "c1", effectiveFrom: "2026-12-01" }, user),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("a start saved as last evening's moment gives way the next day, with or without a date", async () => {
    for (const effectiveFrom of [undefined, TODAY]) {
      const t = setup("America/Chicago", "2026-12-25T16:00:00.000Z"); // 10 AM Dec 25
      const evening = new Date("2026-12-25T02:00:00.000Z"); // 8 PM Dec 24, as rows were saved before
      await t.assign("A", evening);
      t.sale("i1");
      await t.service.addAssignment("B", { customerId: "c1", effectiveFrom } as any, user);
      const [a, b] = t.db.rows("agentAssignment");
      const end = new Date(evening.getTime() - 1);
      expect([a.effectiveTo, b.effectiveFrom, b.effectiveTo]).toEqual([end, day(TODAY), null]);
      expect(t.db.rows("commissionAccrual").map((r) => r.agentId)).toEqual(["B"]);
    }
  });

  // Both forms, through one door.
  const move = (t: ReturnType<typeof setup>, bulk: boolean, agentId: string, from?: string) =>
    bulk
      ? t.service.addAssignmentsBulk(
          agentId,
          { customerIds: ["c1"], effectiveFrom: from } as any,
          user,
        )
      : t.service.addAssignment(agentId, { customerId: "c1", effectiveFrom: from } as any, user);

  describe.each([
    ["single", false],
    ["bulk", true],
  ])("%s", (_name, bulk) => {
    it("no date in the evening replaces a start on the next day, as it could before", async () => {
      const t = setup(); // 8 PM Dec 25 in Chicago
      await t.assign("A", day("2026-12-26"));
      t.sale("i1");
      await move(t, bulk, "B");
      expect(t.assignments()).toEqual([
        ["A", at("2026-12-26"), lastMs(TODAY)],
        ["B", at(TODAY), null],
      ]);
      expect(t.ledger("B").map((r) => r.payable)).toEqual([100]);
    });

    it("the same agent, no date, in the evening before the start: begins today, no line", async () => {
      const t = setup();
      await t.assign("A", day("2026-12-26"));
      await move(t, bulk, "A");
      expect(t.assignments()[1]).toEqual(["A", at(TODAY), null]);
      expect(t.history()).toEqual([]);
    });

    it("that start typed as a date, or before the clock passes it, is refused as before", async () => {
      const evening = setup();
      await evening.assign("A", day("2026-12-26"));
      await expect(move(evening, bulk, "B", TODAY)).rejects.toThrow(BadRequestException);
      const afternoon = setup("America/Chicago", "2026-12-25T21:00:00.000Z"); // 3 PM
      await afternoon.assign("A", day("2026-12-26"));
      await expect(move(afternoon, bulk, "B")).rejects.toThrow(BadRequestException);
    });

    it("a start sent with a time keeps the day's paid sale with an agent", async () => {
      const t = setup();
      await t.assign("A", day(TODAY));
      await t.sale("i1");
      await move(t, bulk, "B", "2026-12-25T15:00:00.000Z");
      expect(t.assignments()[1]).toEqual(["B", at(TODAY), null]);
      expect(t.ledger("B").map((r) => r.payable)).toEqual([100]);
      expect(t.ledger("A").map((r) => r.payable)).not.toContain(100);
    });

    it("a replaced plan is worked out again, for a sale already dated that day", async () => {
      const t = setup();
      await t.assign("A", day("2027-01-05"));
      await t.sale("i1", "2027-01-05");
      expect(t.ledger("A").map((r) => r.payable)).toEqual([100]);
      await move(t, bulk, "B", "2027-01-05");
      expect(t.ledger("B").map((r) => r.payable)).toEqual([100]);
    });
  });

  it("the same agent on a day saved as a later moment gets the whole day", async () => {
    const t = setup("America/Chicago", "2026-12-25T21:00:00.000Z");
    await t.assign("A", new Date("2026-12-25T16:00:00.000Z"));
    await t.sale("i1");
    await move(t, false, "A", TODAY);
    expect(t.assignments()[1]).toEqual(["A", at(TODAY), null]);
    expect(t.ledger("A").map((r) => r.payable)).toEqual([100]);
  });

  it("bulk takes the customers in one fixed order, with time for 500", async () => {
    const t = setup();
    const tx = jest.spyOn(t.db.prisma, "tenantTransaction");
    await t.service.addAssignmentsBulk("B", { customerIds: ["c3", "c1", "c2"] } as any, user);
    expect(t.db.rows("agentAssignment").map((r) => r.customerId)).toEqual(["c1", "c2", "c3"]);
    expect(tx).toHaveBeenCalledWith(expect.any(Function), { timeout: 30_000 });
  });

  it("a replaced customer rate belongs to the agent it was saved for", async () => {
    const t = setup();
    const save = (agent: string, ratePct: number) =>
      t.service.addCustomerRate(agent, { customerId: "c1", ratePct, effectiveFrom: TODAY }, user);
    await save("A", 5);
    await save("B", 7);
    expect(t.db.rows("customerCommissionRate")).toEqual([
      expect.objectContaining({ agentId: "B", ratePct: 7 }),
    ]);
  });

  it("the same start typed on a past day is still refused", async () => {
    const t = setup();
    await t.assign("A", new Date("2026-11-04T02:00:00.000Z")); // the evening of Nov 3
    await expect(
      t.service.addAssignment("B", { customerId: "c1", effectiveFrom: "2026-11-04" } as any, user),
    ).rejects.toThrow(BadRequestException);
  });

  it("a planned future day is replaced", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-30"));
    await t.service.addAssignment("B", { customerId: "c1", effectiveFrom: "2026-12-30" }, user);
    expect(t.assignments()).toEqual([
      ["A", at("2026-12-30"), at("2026-12-30")],
      ["B", at("2026-12-30"), null],
    ]);
  });

  it("today with a plan on a later day is refused as before", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-30"));
    await expect(
      t.service.addAssignment("B", { customerId: "c1", effectiveFrom: TODAY }, user),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(t.assignments()).toHaveLength(1);
  });
});

describe("agent dates are the business's day", () => {
  it.each([
    ["America/Chicago", CHICAGO_EVENING, "2026-12-25"],
    ["Australia/Sydney", SYDNEY_MORNING, "2026-12-26"],
  ])("%s: no date sent starts at %s's business day %s", async (zone, now, today) => {
    const t = setup(zone, now);
    await t.service.addAssignment("A", { customerId: "c1" }, user);
    await t.service.addAssignmentsBulk("A", { customerIds: ["c2"] }, user);
    await t.service.create({ name: "Cal", defaultRatePct: 5 });
    expect(t.assignments()).toEqual([["A", at(today), null]]);
    expect(t.assignments("c2")).toEqual([["A", at(today), null]]);
    expect(t.db.rows("salesAgentRate").at(-1)!.effectiveFrom).toEqual(day(today));
    // ... and that day's invoice gets the agent.
    await t.sale("i1", today);
    expect(t.ledger("A")).toMatchObject([{ payable: 100 }]);
  });

  it("east of UTC, a start on the business's today is still worked out", async () => {
    const t = setup("Australia/Sydney", SYDNEY_MORNING);
    await t.sale("i1", "2026-12-26");
    await t.service.addAssignment("A", { customerId: "c1", effectiveFrom: "2026-12-26" }, user);
    expect(t.ledger("A")).toMatchObject([{ payable: 100 }]);
  });
});

describe("closing with no date ends after the business's today", () => {
  it.each([
    ["America/Chicago", CHICAGO_EVENING, "2026-12-25", "2026-12-26"],
    ["Australia/Sydney", SYDNEY_MORNING, "2026-12-26", "2026-12-27"],
  ])("%s: today's sales stay, tomorrow's don't", async (zone, now, today, tomorrow) => {
    const t = setup(zone, now);
    await t.assign("A", day("2026-12-01"));
    await t.sale("today", today);
    await t.sale("tomorrow", tomorrow);
    await t.service.closeAssignment({ customerId: "c1" });
    expect(t.assignments()).toEqual([["A", at("2026-12-01"), lastMs(today)]]);
    expect(t.ledger("A")).toMatchObject([{ payable: 100 }]);
  });

  it("assigned and ended the same day still saves", async () => {
    const t = setup();
    await t.service.addAssignment("A", { customerId: "c1" }, user);
    await t.service.closeAssignment({ customerId: "c1" });
    expect(t.assignments()).toEqual([["A", at(TODAY), lastMs(TODAY)]]);
  });

  it("a start saved as this evening's moment (before this change) can still be ended", async () => {
    const t = setup("America/Chicago", "2026-12-26T03:00:00.000Z");
    await t.assign("A", new Date(CHICAGO_EVENING));
    await t.service.closeAssignment({ customerId: "c1" });
    expect(t.assignments()).toEqual([["A", CHICAGO_EVENING, "2026-12-26T03:00:00.000Z"]]);
  });

  it("ended and given to another agent the same day: the new agent gets today, both times", async () => {
    const t = setup();
    await t.service.addAssignment("A", { customerId: "c1" }, user);
    await t.service.closeAssignment({ customerId: "c1" });
    await t.service.addAssignment("B", { customerId: "c1" }, user);
    await t.sale("i1");
    await t.engine.syncInvoiceCommission("i1");
    expect(t.ledger("A")).toEqual([]);
    expect(t.ledger("B")).toMatchObject([{ payable: 100 }]);
  });

  it("a date that was sent is stored as sent", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    await t.service.closeAssignment({ customerId: "c1", effectiveTo: "2026-12-20" });
    expect(t.assignments()).toEqual([["A", at("2026-12-01"), at("2026-12-20")]]);
  });
});

/** "not on a statement", "on a pending statement", "approved and paid". */
const STAGES = ["none", "pending", "paid"] as const;

async function claim(t: ReturnType<typeof setup>, stage: (typeof STAGES)[number]) {
  if (stage === "none") return;
  await t.statements.generate({ agentId: "A" });
  if (stage === "paid") t.db.rows("commissionStatement")[0].status = "PAID";
}

describe.each(STAGES)("money, sale %s on a statement", (stage) => {
  const claimed = stage === "none" ? 0 : 100;

  it("same-day move to another agent", async () => {
    const t = setup();
    await t.assign("A", day(TODAY));
    await t.sale("i1");
    await claim(t, stage);
    await t.service.addAssignment("B", { customerId: "c1", effectiveFrom: TODAY }, user);
    expect(t.ledger("A")).toMatchObject(
      claimed ? [{ payable: 0, claimed: 100, adjusted: -100, drift: 0 }] : [],
    );
    expect(t.ledger("B")).toMatchObject([{ payable: 100, claimed: 0, drift: 100 }]);
  });

  it.each([
    ["agent rate down", 5],
    ["agent rate up", 15],
    ["customer rate down", 5],
    ["customer rate up", 15],
  ])("%s on the same day", async (which, pct) => {
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    const dto = { ratePct: 10, effectiveFrom: TODAY };
    const save = (ratePct: number) =>
      which.startsWith("agent")
        ? t.service.addRate("A", { ...dto, ratePct }, user)
        : t.service.addCustomerRate("A", { ...dto, ratePct, customerId: "c1" }, user);
    await save(10);
    await t.sale("i1");
    await claim(t, stage);
    await save(pct);
    const payable = pct * 10;
    const down = payable < claimed;
    expect(t.ledger("A")).toMatchObject([
      {
        payable,
        claimed,
        adjusted: down ? payable - claimed : 0,
        drift: down ? 0 : payable - claimed,
      },
    ]);
    expect(t.history()).toMatchObject([
      {
        action: "sales-agent.rate-changed",
        entityId: "A",
        userId: "u1",
        before: { ratePct: 10 },
        after: { ratePct: pct },
      },
    ]);
    expect(t.history()[0].refs).toEqual(
      which.startsWith("agent")
        ? [{ type: "SalesAgent", id: "A", label: "Ann" }]
        : [
            { type: "SalesAgent", id: "A", label: "Ann" },
            { type: "Customer", id: "c1", label: "Acme c1" },
          ],
    );
    // The same percentage again: nothing written, nothing worked out.
    const writes = t.db.writes();
    const runs = t.recompute.mock.calls.length;
    await save(pct);
    expect([t.db.writes(), t.recompute.mock.calls.length]).toEqual([writes, runs]);
  });
});

describe("rates on a past day", () => {
  it("are still a 409, agent and customer", async () => {
    const t = setup();
    const dto = { ratePct: 7, effectiveFrom: "2026-01-01" };
    await expect(t.service.addRate("A", dto, user)).rejects.toBeInstanceOf(ConflictException);
    await t.service.addCustomerRate("A", { ...dto, customerId: "c1" }, user);
    await expect(
      t.service.addCustomerRate("A", { ...dto, customerId: "c1" }, user),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe("A to B and back to A on one day, with a paid sale", () => {
  it("A nets to zero, B holds nothing, and a second identical change writes nothing", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    await t.sale("i1");
    await claim(t, "paid");
    const move = (agent: string) =>
      t.service.addAssignment(agent, { customerId: "c1", effectiveFrom: TODAY }, user);
    await move("B");
    await move("A");
    // -100 clawback not yet on a statement, +100 to claim again: net 0 on the next one.
    expect(t.ledger("A")).toEqual([
      { payable: 100, claimed: 100, adjusted: -100, drift: 100, unswept: -100 },
    ]);
    expect(t.ledger("B")).toEqual([]);
    const writes = t.db.writes();
    await move("A");
    expect(t.db.writes()).toBe(writes);
    await t.statements.generate({ agentId: "A" });
    expect(t.db.rows("commissionStatement")[1].totalAmount).toBe(0);
  });
});

describe("two at once", () => {
  const SENTENCE = "Another assignment change raced this one — reload and retry.";

  /** Another request closes the row just read, before this one does. */
  function race(t: ReturnType<typeof setup>, customerId: string) {
    const rows = t.db.rows("agentAssignment");
    const real = t.db.prisma.tenantTransaction;
    t.db.prisma.tenantTransaction = (fn: any) =>
      real((tx: any) =>
        fn(
          new Proxy(tx, {
            get: (target, key: string) =>
              key !== "agentAssignment"
                ? target[key]
                : {
                    ...target.agentAssignment,
                    findFirst: async (args: any) => {
                      const read = await target.agentAssignment.findFirst(args);
                      if (read?.customerId === customerId)
                        rows.find((r) => r.id === read.id)!.effectiveTo = day(TODAY);
                      return read;
                    },
                  },
          }),
        ),
      );
  }

  it.each([
    ["same day", TODAY],
    ["later day", "2026-12-01"],
  ])("single (%s): the sentence, nothing new saved", async (_n, from) => {
    const t = setup();
    await t.assign("A", day(from));
    race(t, "c1");
    await expect(
      t.service.addAssignment("B", { customerId: "c1", effectiveFrom: TODAY }, user),
    ).rejects.toThrow(SENTENCE);
    expect(t.db.rows("agentAssignment").map((r) => r.agentId)).toEqual(["A"]);
  });

  it("bulk: the second customer races, so neither is saved", async () => {
    const t = setup();
    await t.assign("A", day(TODAY), null, "c2");
    race(t, "c2");
    await expect(
      t.service.addAssignmentsBulk("B", { customerIds: ["c1", "c2"] }, user),
    ).rejects.toThrow(SENTENCE);
    expect(t.assignments("c1")).toEqual([]);
    expect(t.history()).toEqual([]);
  });

  it("bulk: a unique-index clash gets the same sentence", async () => {
    const t = setup();
    t.db.prisma.tenantTransaction = async () => {
      throw Object.assign(new Error("unique"), { code: "P2002" });
    };
    await expect(t.service.addAssignmentsBulk("B", { customerIds: ["c1"] }, user)).rejects.toThrow(
      new ConflictException(SENTENCE),
    );
  });
});

type T = ReturnType<typeof setup>;
const openRow = (t: T) =>
  t.db.rows("agentAssignment").find((r) => r.customerId === "c1" && r.effectiveTo == null)!;
/** What the page sends for a row that started today, the tick off: its id and its own start. */
const undo = (t: T, row = openRow(t)) =>
  t.service.closeAssignment({
    customerId: "c1",
    assignmentId: row.id,
    effectiveTo: row.effectiveFrom.toISOString(),
  });
const give = (t: T, agentId: string) =>
  t.service.addAssignment(agentId, { customerId: "c1" }, user);
/** Payable commission held per agent, over every sale. */
const held = (t: T) =>
  Object.fromEntries(
    ["A", "B", "C"].map((id) => [id, t.ledger(id).reduce((s, r) => s + r.payable, 0)]),
  );
const nobody = { A: 0, B: 0, C: 0 };
const addCal = (t: T) => {
  t.db.rows("salesAgent").push({ id: "C", name: "Cal", status: "ACTIVE", deletedAt: null });
  t.db
    .rows("salesAgentRate")
    .push({ id: "rate-C", agentId: "C", ratePct: 10, effectiveFrom: day("2026-01-01") });
};
const clock = (iso: string) => jest.setSystemTime(new Date(iso));

describe("ending a same-day start gives the day back", () => {
  it("to nobody, when the agent before was ended the day before", async () => {
    const t = setup("America/Chicago", "2026-12-24T18:00:00.000Z");
    await t.assign("A", day("2026-12-01"));
    await t.service.closeAssignment({ customerId: "c1" });
    clock(CHICAGO_EVENING);
    await give(t, "B");
    await t.sale("i1");
    await undo(t);
    expect(held(t)).toEqual(nobody);
  });

  it.each([
    ["at noon", "2026-12-25T18:00:00.000Z"],
    ["in the evening", CHICAGO_EVENING],
  ])("to the agent given and replaced today, not further back (%s)", async (_n, now) => {
    const t = setup("America/Chicago", now);
    addCal(t);
    await t.assign("C", day("2026-12-01"));
    await give(t, "A");
    await t.sale("i1");
    await t.sale("i2", "2026-12-26");
    await give(t, "B");
    await undo(t);
    expect(openRow(t)).toBeUndefined();
    expect(held(t)).toEqual({ ...nobody, A: 100 });
    // One more change and its undo: still A, who had the day before it.
    await give(t, "C");
    await undo(t);
    expect(held(t)).toEqual({ ...nobody, A: 100 });
  });

  it("an agent undone today does not come back with the next undo", async () => {
    const t = setup();
    addCal(t);
    await t.assign("C", day("2026-12-01"));
    await t.sale("i1");
    await give(t, "A");
    await undo(t);
    await give(t, "B");
    await undo(t);
    expect(held(t)).toEqual({ ...nobody, C: 100 });
  });

  it("an agent planned for tomorrow and replaced tonight: today to the one before, the plan is off", async () => {
    const t = setup();
    addCal(t);
    await t.assign("C", day("2026-12-01"), day("2026-12-26"));
    await t.assign("A", day("2026-12-26"));
    await t.sale("i1");
    await t.sale("i2", "2026-12-26");
    await give(t, "B");
    await undo(t);
    expect(openRow(t)).toBeUndefined();
    expect(held(t)).toEqual({ ...nobody, C: 100 });
  });

  it("an old page ends B after A was given again: refused with the name, nothing written", async () => {
    const t = setup();
    await give(t, "A");
    await give(t, "B");
    const row = openRow(t);
    await give(t, "A");
    const writes = t.db.writes();
    await expect(undo(t, row)).rejects.toMatchObject({ response: { agentName: "Ann" } });
    expect(t.db.writes()).toBe(writes);
  });

  it("only for this customer", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-01"), day(TODAY));
    const other = { ...t.db.rows("agentAssignment")[0]!, id: "other", customerId: "c2" };
    t.db.rows("agentAssignment").push(other);
    await t.assign("B", day(TODAY));
    await undo(t);
    expect(t.db.rows("agentAssignment")[0]!.effectiveTo).toEqual(new Date(lastMs(TODAY)));
    expect(t.db.rows("agentAssignment").find((r) => r.id === "other")!.effectiveTo).toEqual(
      day(TODAY),
    );
  });

  it.each([
    ["back to A, then ended", ["B", "A"]],
    ["B, then C ended", ["B", "C"]],
  ])("to B, the last one before it: %s", async (_n, moves) => {
    const t = setup();
    addCal(t);
    await t.assign("A", day("2026-12-01"));
    await t.sale("i1");
    for (const agent of moves) await give(t, agent);
    await undo(t);
    expect(held(t)).toEqual({ ...nobody, B: 100 });
  });

  it.each([
    ["Chicago noon", "America/Chicago", "2026-12-25T18:00:00.000Z", TODAY],
    ["Chicago 8 PM", "America/Chicago", CHICAGO_EVENING, TODAY],
    ["Sydney 9 AM", "Australia/Sydney", SYDNEY_MORNING, "2026-12-26"],
  ])("to the agent before, worked out at once (%s)", async (_n, zone, now, today) => {
    const t = setup(zone, now);
    await t.assign("A", day("2026-12-01"));
    await give(t, "B");
    await t.sale("i1", today);
    await undo(t);
    expect(held(t)).toEqual({ ...nobody, A: 100 });
  });

  it("confirmed just after midnight: B holds neither day, A keeps the first", async () => {
    const t = setup("America/Chicago", "2026-12-26T05:50:00.000Z"); // 11:50 PM Dec 25
    await t.assign("A", day("2026-12-01"));
    await give(t, "B");
    clock("2026-12-26T06:05:00.000Z");
    await t.sale("i1");
    await t.sale("i2", "2026-12-26");
    await undo(t);
    expect(held(t)).toEqual({ ...nobody, A: 100 });
  });

  it("a start still ahead is a 400, nothing written", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-30"));
    const writes = t.db.writes();
    await expect(undo(t)).rejects.toBeInstanceOf(BadRequestException);
    expect(t.db.writes()).toBe(writes);
  });

  it("confirmed days later: a plain End, the agent keeps today", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-23"));
    await t.sale("i1");
    await expect(undo(t)).resolves.toMatchObject({ closed: 1 });
    expect(t.assignments()).toEqual([["A", at("2026-12-23"), lastMs(TODAY)]]);
    expect(held(t)).toEqual({ ...nobody, A: 100 });
  });

  it("the same agent given back from tomorrow, which UTC has reached: saved", async () => {
    const t = setup();
    const row = await t.assign("A", day(TODAY));
    await give(t, "B");
    await t.service.addAssignment("A", { customerId: "c1", effectiveFrom: "2026-12-26" }, user);
    await expect(undo(t, row as any)).resolves.toMatchObject({ closed: 1 });
    expect(openRow(t)).toBeUndefined();
  });

  it.each([
    ["the same evening", CHICAGO_EVENING, "2026-12-24", { ...nobody, A: 100 }],
    ["after midnight", "2026-12-26T06:05:00.000Z", "2026-12-24", { ...nobody, A: 100 }],
    ["three days later", "2026-12-28T18:00:00.000Z", "2026-12-20", { ...nobody, A: 200 }],
  ])("the same agent given back from an earlier day, old page %s", async (_n, now, from, want) => {
    const t = setup();
    const row = await t.assign("A", day(TODAY));
    await undo(t, row as any);
    clock(now);
    await t.assign("A", day(from));
    await t.sale("i1", "2026-12-24");
    await t.sale("i2");
    await expect(undo(t, row as any)).resolves.toMatchObject({ closed: 1 });
    expect(held(t)).toEqual(want);
  });

  it("a plan replaced the evening before, the agent before it also given today: the same", async () => {
    const t = setup();
    addCal(t);
    await t.assign("C", day(TODAY), day("2026-12-26"));
    await t.assign("A", day("2026-12-26"));
    await give(t, "B");
    await t.service.closeAssignment({ customerId: "c1", assignmentId: openRow(t).id });
    clock("2026-12-26T18:00:00.000Z");
    await give(t, "A");
    await t.sale("i1", "2026-12-26");
    await undo(t);
    expect(held(t)).toEqual(nobody);
  });

  it("ended from an old page, then another agent undone: today is nobody's", async () => {
    const t = setup();
    const row = await t.assign("A", day(TODAY));
    await undo(t, row as any);
    await t.assign("A", day("2026-12-24"));
    await undo(t, row as any);
    await give(t, "B");
    await t.sale("i1", "2026-12-24");
    await t.sale("i2");
    await undo(t);
    expect(held(t)).toEqual({ ...nobody, A: 100 });
  });

  it("a plan replaced the evening before: the agent before it holds none of that day", async () => {
    const t = setup();
    addCal(t);
    await t.assign("C", day("2026-12-01"), day("2026-12-26"));
    await t.assign("C", day("2026-12-01"), day("2026-12-26"), "c2");
    await t.assign("C", day("2026-11-01"), day("2026-11-20"));
    await t.assign("A", day("2026-12-26"));
    await give(t, "B");
    // Another customer's row and an older ended one stay as they are.
    const ends = t.db.rows("agentAssignment").slice(1, 3);
    expect(ends.map((r) => r.effectiveTo)).toEqual([day("2026-12-26"), day("2026-11-20")]);
    await t.service.closeAssignment({ customerId: "c1", assignmentId: openRow(t).id });
    clock("2026-12-26T18:00:00.000Z");
    await give(t, "A");
    await t.sale("i1", "2026-12-26");
    await undo(t);
    expect(held(t)).toEqual(nobody);
  });

  it("the same agent given back from an earlier day: today moves at once", async () => {
    const t = setup("Australia/Sydney", SYDNEY_MORNING);
    const row = await t.assign("A", day("2026-12-26"));
    await undo(t, row as any);
    await t.service.addAssignment("A", { customerId: "c1", effectiveFrom: "2026-12-20" }, user);
    await t.sale("i1", "2026-12-26");
    await expect(undo(t, row as any)).resolves.toMatchObject({ closed: 1 });
    expect(held(t)).toEqual(nobody);
  });

  it("no date on a same-day row (old page, the tick): B keeps today", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    await give(t, "B");
    await t.sale("i1");
    await t.service.closeAssignment({ customerId: "c1", assignmentId: openRow(t).id });
    expect(t.assignments()[1]).toEqual(["B", at(TODAY), lastMs(TODAY)]);
    expect(held(t)).toEqual({ ...nobody, B: 100 });
  });

  it("rows saved as last evening's moment: D to A and Dec 26 to nobody at once", async () => {
    const t = setup("America/Chicago", "2026-12-26T03:00:00.000Z"); // 9 PM
    await t.assign("A", day("2026-12-01"), new Date(CHICAGO_EVENING));
    await t.assign("B", new Date(CHICAGO_EVENING));
    await t.sale("i1");
    await t.sale("i2", "2026-12-26");
    await undo(t);
    expect(held(t)).toEqual({ ...nobody, A: 100 });
  });

  it.each(["pending", "paid"] as const)(
    "a %s statement is left as it is; the difference goes on the next one",
    async (stage) => {
      const t = setup();
      await t.assign("A", day("2026-12-01"));
      await t.sale("i1");
      await claim(t, stage); // A's claim
      await give(t, "B");
      await t.statements.generate({ agentId: "B" });
      const before = structuredClone(t.db.rows("commissionStatement"));
      await undo(t);
      expect(t.db.rows("commissionStatement")).toEqual(before);
      // A: -100 and the same 100 to claim again. B: -100.
      expect(t.ledger("A")).toMatchObject([{ payable: 100, claimed: 100, adjusted: -100 }]);
      expect(t.ledger("B")).toMatchObject([{ payable: 0, claimed: 100, adjusted: -100 }]);
    },
  );

  it("a second write that fails rolls the first back", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    await give(t, "B");
    const before = t.assignments();
    const real = t.db.prisma.tenantTransaction;
    t.db.prisma.tenantTransaction = (fn: any) =>
      real((tx: any) => {
        let calls = 0;
        const table = tx.agentAssignment;
        return fn({
          agentAssignment: {
            updateMany: async (args: any) => {
              if (++calls > 1) throw new Error("second write");
              return table.updateMany(args);
            },
          },
        });
      });
    await expect(undo(t)).rejects.toThrow("second write");
    expect(t.assignments()).toEqual(before);
  });
});

describe("End names the row the page shows", () => {
  const MOVED = "Ben is the agent now. Check, then try again.";
  /** Another request commits between this one's read and its close. */
  function meanwhile(t: T, change: () => unknown) {
    const real = t.db.prisma.forTenant();
    let done = false;
    t.db.prisma.forTenant = () =>
      new Proxy(real, {
        get: (client, key: string) =>
          key !== "agentAssignment"
            ? client[key]
            : {
                ...client.agentAssignment,
                findFirst: async (args: any) => {
                  const read = await client.agentAssignment.findFirst(args);
                  if (!done) {
                    done = true;
                    await change();
                  }
                  return read;
                },
              },
      });
  }
  const closeRow = (t: T) => () => {
    openRow(t).effectiveTo = new Date(lastMs(TODAY));
  };
  const replaceRow = (t: T) => async () => {
    closeRow(t)();
    await t.assign("B", day(TODAY));
  };

  it("already ended: closed 0, no error; without the id a 404 as before", async () => {
    const t = setup();
    const row = await t.assign("A", day("2026-12-01"), day("2026-12-20"));
    await expect(
      t.service.closeAssignment({ customerId: "c1", assignmentId: row.id }),
    ).resolves.toEqual({ closed: 0 });
    await expect(t.service.closeAssignment({ customerId: "c1" })).rejects.toThrow(
      NotFoundException,
    );
  });

  it("another agent holds the customer: the sentence, nothing written", async () => {
    const t = setup();
    const row = await t.assign("A", day(TODAY), day(TODAY));
    await t.assign("B", day(TODAY));
    const writes = t.db.writes();
    await expect(undo(t, row as any)).rejects.toMatchObject({
      status: 409,
      response: { message: MOVED, agentName: "Ben" },
    });
    expect(t.db.writes()).toBe(writes);
  });

  it("the same agent holds the customer again: that row is ended, as on master", async () => {
    const t = setup();
    await give(t, "A");
    const row = { ...openRow(t) };
    await give(t, "B");
    await give(t, "A");
    expect(openRow(t).id).not.toBe(row.id);
    await t.service.closeAssignment({ customerId: "c1", assignmentId: row.id });
    expect(openRow(t)).toBeUndefined();
  });

  it("the same agent again from the next day, the question confirmed after midnight: saved", async () => {
    const t = setup();
    await give(t, "A");
    const row = { ...openRow(t) };
    await give(t, "B");
    clock("2026-12-26T18:00:00.000Z");
    await give(t, "A");
    await t.sale("i1", "2026-12-26");
    expect(held(t)).toEqual({ ...nobody, A: 100 });
    await expect(undo(t, row)).resolves.toMatchObject({ closed: 1 });
    expect(openRow(t)).toBeUndefined();
    expect(held(t)).toEqual({ ...nobody, B: 100 }); // who had that day before
  });

  it("the same agent again, first saved as a moment (before this change): the day goes back", async () => {
    const t = setup();
    await t.assign("C", day("2026-12-01"), new Date("2026-12-25T15:00:00.000Z"));
    const row = await t.assign("A", new Date("2026-12-25T15:00:00.000Z"));
    await give(t, "B");
    await give(t, "A");
    await t.sale("i1");
    await expect(undo(t, row as any)).resolves.toMatchObject({ closed: 1 });
    expect(openRow(t)).toBeUndefined();
    expect(t.ledger("A").reduce((s, r) => s + r.payable, 0)).toBe(0);
  });

  it.each([
    ["ordinary", false],
    ["same-day", true],
  ])("%s End, row closed meanwhile: closed 0", async (_n, sameDay) => {
    const t = setup();
    const before = await t.assign("B", day("2026-12-01"), day(TODAY));
    await t.assign("A", day(TODAY));
    const row = { ...openRow(t) } as any;
    meanwhile(t, closeRow(t));
    const res = sameDay
      ? undo(t, row)
      : t.service.closeAssignment({ customerId: "c1", assignmentId: row.id });
    await expect(res).resolves.toEqual({ closed: 0 });
    const kept = t.db.rows("agentAssignment").find((r) => r.id === before.id)!;
    expect(kept.effectiveTo).toEqual(day(TODAY)); // the one who won decides about the day
  });

  it.each([
    ["ordinary", false],
    ["same-day", true],
  ])("%s End, row replaced meanwhile: the sentence, the new row open", async (_n, sameDay) => {
    const t = setup();
    await t.assign("A", day(TODAY));
    const row = { ...openRow(t) } as any;
    meanwhile(t, replaceRow(t));
    const res = sameDay ? undo(t, row) : t.service.closeAssignment({ customerId: "c1" });
    await expect(res).rejects.toThrow(new ConflictException(MOVED));
    expect(openRow(t).agentId).toBe("B");
  });

  it("closed meanwhile, no id sent: 404, not 'raced'", async () => {
    const t = setup();
    await t.assign("A", day(TODAY));
    meanwhile(t, closeRow(t));
    await expect(t.service.closeAssignment({ customerId: "c1" })).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe("W-3123: the customer page names who still gets today's sales", () => {
  /** The page's words (the ended agent, else the open one) against who the engine pays for a sale today. */
  const compare = async (t: ReturnType<typeof setup>, today = TODAY) => {
    await t.sale("INV-1", today);
    const paid = ["A", "B"].filter((id) => t.ledger(id).some((m) => m.payable > 0));
    const page = await t.service.currentAssignment("c1");
    const open = page.assignment && page.assignment.effectiveFrom <= day(today);
    const said = page.todayAgent ?? (open ? page.assignment!.agent.name : null);
    expect([said]).toEqual([paid.length ? { A: "Ann", B: "Ben" }[paid[0]] : null]);
    return page.todayAgent;
  };
  const end = (t: ReturnType<typeof setup>, effectiveTo?: string) =>
    t.service.closeAssignment({
      customerId: "c1",
      assignmentId: t.db.rows("agentAssignment").find((r) => !r.effectiveTo)!.id,
      effectiveTo,
    });

  it.each([
    ["America/Chicago", CHICAGO_EVENING, TODAY],
    ["Australia/Sydney", SYDNEY_MORNING, "2026-12-26"],
    ["UTC", "2026-12-25T15:00:00.000Z", TODAY],
  ])("ended today (%s): the agent; the day after: nobody", async (zone, now, today) => {
    const t = setup(zone, now);
    await t.assign("A", day("2026-12-01"));
    await end(t);
    expect(await compare(t, today)).toBe("Ann");
    jest.setSystemTime(new Date(new Date(now).getTime() + 86_400_000));
    expect((await t.service.currentAssignment("c1")).todayAgent).toBeNull();
  });

  it("never assigned, or still assigned: nobody extra", async () => {
    expect(await compare(setup())).toBeNull();
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    expect(await compare(t)).toBeNull();
  });

  it("taken over today, and the takeover undone: the one before", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    await t.service.addAssignment("B", { customerId: "c1", effectiveFrom: TODAY }, user);
    expect((await t.service.currentAssignment("c1")).todayAgent).toBeNull();
    await end(t, at(TODAY));
    expect(await compare(t)).toBe("Ann");
  });

  it("started today and undone, nobody before: nobody", async () => {
    const t = setup();
    await t.assign("A", day(TODAY));
    await end(t, at(TODAY));
    expect(await compare(t)).toBeNull();
  });

  it("given today, replaced today, the replacement undone: the first one again", async () => {
    const t = setup();
    await t.assign("A", day(TODAY));
    await t.service.addAssignment("B", { customerId: "c1", effectiveFrom: TODAY }, user);
    await end(t, at(TODAY));
    expect(await compare(t)).toBe("Ann");
  });

  it("ended today, then another agent from today: only the new one", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    await end(t);
    await t.service.addAssignment("B", { customerId: "c1", effectiveFrom: TODAY }, user);
    expect(await compare(t)).toBeNull();
  });

  it("ended today, then another agent from before that start: the ended one keeps today", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-15"));
    await end(t);
    await t.service.addAssignment("B", { customerId: "c1", effectiveFrom: "2026-12-10" }, user);
    expect(await compare(t)).toBe("Ann");
  });

  it("started today as a moment, not a day: the engine pays nobody, the page adds nobody", async () => {
    const t = setup();
    await t.assign("A", new Date("2026-12-25T20:00:00.000Z"));
    await end(t);
    expect(await compare(t)).toBeNull();
  });

  it("another agent from tomorrow: the page shows them and who has today", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-01"));
    await t.service.addAssignment("B", { customerId: "c1", effectiveFrom: "2026-12-26" }, user);
    expect(await compare(t)).toBe("Ann");
  });

  it("a plan for tomorrow that was replaced tonight never counts for today", async () => {
    const t = setup();
    await t.assign("A", day("2026-12-26"), day("2026-12-26"));
    expect(await compare(t)).toBeNull();
  });
});

describe("history", () => {
  it("an operator can't read an agent's lines through /audit/history", async () => {
    await expect(
      assertMayReadHistory({} as any, { ...user, role: "OPERATOR", tenantId: "t1" }, "SalesAgent"),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("names the platform admin behind a support session", async () => {
    const t = setup();
    await t.assign("A", day(TODAY));
    await t.service.addAssignment("B", { customerId: "c1" }, {
      ...user,
      impersonatedBy: "sa1",
    } as any);
    expect(t.history()).toMatchObject([{ userId: "u1", impersonatedBy: "sa1" }]);
  });

  it("a line that fails leaves the change saved", async () => {
    const t = setup();
    await t.assign("A", day(TODAY));
    const real = t.db.prisma.tenantTransaction;
    t.db.prisma.tenantTransaction = (fn: any) =>
      real((tx: any) =>
        fn(
          new Proxy(tx, {
            get: (target, key: string) =>
              key === "auditLog"
                ? {
                    create: async () => {
                      throw new Error("no line");
                    },
                  }
                : target[key],
          }),
        ),
      );
    await t.service.addAssignment("B", { customerId: "c1" }, user);
    expect(t.assignments()).toHaveLength(2);
  });
});
