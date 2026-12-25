/**
 * W-3037: a second change on the same day replaces the first, and agent dates are the business's day.
 * The REAL sales-agents service, commission engine and statements service over one in-memory db.
 */
import { BadRequestException, ConflictException } from "@nestjs/common";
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
      expect([a.effectiveTo, b.effectiveFrom, b.effectiveTo]).toEqual([evening, day(TODAY), null]);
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
        ["A", at("2026-12-26"), at("2026-12-26")],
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
    expect(t.assignments()).toEqual([["A", at("2026-12-01"), at(tomorrow)]]);
    expect(t.ledger("A")).toMatchObject([{ payable: 100 }]);
  });

  it("assigned and ended the same day still saves", async () => {
    const t = setup();
    await t.service.addAssignment("A", { customerId: "c1" }, user);
    await t.service.closeAssignment({ customerId: "c1" });
    expect(t.assignments()).toEqual([["A", at(TODAY), at("2026-12-26")]]);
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
