/**
 * W-3037 on real Postgres: two assignment changes at once, A to B and back with a paid sale, and the
 * one-open-row index. Runs only under `npm run local:test:db`. Every tenant is a throwaway
 * `qa-3037-<run>-<n>` slug approved by `assertTestTenant`, deleted in afterAll. Only the
 * `flag.sales_agents` entitlement is stubbed.
 */
import { randomUUID } from "crypto";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { AuditService } from "../audit/audit.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { startOfCalendarDay } from "../common/calendar-date";
import { CommissionEngineService } from "./commission-engine.service";
import { CommissionStatementsService } from "./commission-statements.service";
import { SalesAgentsService } from "./sales-agents.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const SENTENCE = "Another assignment change raced this one — reload and retry.";

describeDb("same-day agent changes — real Postgres (W-3037)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let engine: CommissionEngineService;
  let service: SalesAgentsService;
  let statements: CommissionStatementsService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const audit = new AuditService(prisma);
    engine = new CommissionEngineService(prisma, { hasFlag: async () => true } as any, audit);
    service = new SalesAgentsService(prisma, engine, audit);
    statements = new CommissionStatementsService(prisma);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.commissionStatementLine.deleteMany(where).catch(swallow);
      await prisma.commissionStatement.deleteMany(where).catch(swallow);
      await prisma.commissionAdjustment.deleteMany(where).catch(swallow);
      await prisma.commissionAccrual.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.agentAssignment.deleteMany(where).catch(swallow);
      await prisma.salesAgentRate.deleteMany(where).catch(swallow);
      await prisma.salesAgent.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A tenant with agents Ann and Ben (10%) and two customers. */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-3037-${RUN}-${seq}-${label}`,
      "sales-agents.agent-days.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `W-3037 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customers: string[] = [];
    for (const n of [1, 2]) {
      const u =
        n === 1
          ? user
          : await prisma.user.create({
              data: {
                email: `${slug}-${n}@example.invalid`,
                username: `${slug}-${n}`,
                role: "CUSTOMER",
                tenantId,
              },
            });
      const c = await prisma.customer.create({
        data: { userId: u.id, businessName: `acme ${n}`, contactName: "acme", tenantId },
      });
      customers.push(c.id);
    }
    const agents: string[] = [];
    for (const name of ["Ann", "Ben"]) {
      const a = await prisma.salesAgent.create({ data: { name, tenantId } });
      await prisma.salesAgentRate.create({
        data: {
          agentId: a.id,
          ratePct: 10,
          effectiveFrom: new Date("2020-01-01T00:00:00.000Z"),
          tenantId,
        },
      });
      agents.push(a.id);
    }
    const actor = { sub: user.id, role: "TENANT_ADMIN" } as any;
    return { tenantId, customers, agents, actor, today: startOfCalendarDay(new Date(), "UTC") };
  }

  const inTenant = <T>(tenantId: string, fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const open = (tenantId: string) =>
    prisma.agentAssignment.findMany({ where: { tenantId, effectiveTo: null } });

  /** Runs `save` while another transaction holds an uncommitted close of the open row. */
  async function against(tenantId: string, rowId: string, save: () => Promise<unknown>) {
    let pending: Promise<unknown> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.agentAssignment.update({
          where: { id: rowId },
          data: { effectiveTo: new Date() },
        });
        pending = inTenant(tenantId, save).then(
          () => "saved",
          (err) => err,
        );
        // Long enough for `save` to read the still-open row and block on it.
        await new Promise((r) => setTimeout(r, 1500));
      },
      { timeout: 20000 },
    );
    return pending;
  }

  it.each(["single", "bulk"])(
    "%s: a racing close gets the sentence, nothing saved",
    async (form) => {
      const s = await seed(`race-${form}`);
      const [c1, c2] = s.customers;
      const [ann, ben] = s.agents;
      const row = await prisma.agentAssignment.create({
        data: { customerId: c2, agentId: ann, effectiveFrom: s.today, tenantId: s.tenantId },
      });
      const outcome = await against(s.tenantId, row.id, () =>
        form === "single"
          ? service.addAssignment(ben, { customerId: c2 }, s.actor)
          : service.addAssignmentsBulk(ben, { customerIds: [c1, c2] }, s.actor),
      );
      expect(outcome).toBeInstanceOf(ConflictException);
      expect((outcome as Error).message).toBe(SENTENCE);
      expect(await open(s.tenantId)).toEqual([]);
      expect(await prisma.agentAssignment.count({ where: { tenantId: s.tenantId } })).toBe(1);
    },
  );

  it("the partial unique index refuses a second open row", async () => {
    const s = await seed("index");
    const data = {
      customerId: s.customers[0],
      agentId: s.agents[0],
      effectiveFrom: s.today,
      tenantId: s.tenantId,
    };
    await prisma.agentAssignment.create({ data });
    await expect(prisma.agentAssignment.create({ data })).rejects.toMatchObject({ code: "P2002" });
  });

  it("A to B and back to A with a paid sale nets to zero", async () => {
    const s = await seed("aba");
    const [c1] = s.customers;
    const [ann, ben] = s.agents;
    await prisma.agentAssignment.create({
      data: {
        customerId: c1,
        agentId: ann,
        effectiveFrom: new Date("2020-01-01T00:00:00.000Z"),
        tenantId: s.tenantId,
      },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: c1,
        invoiceNumber: `INV-3037-${RUN}`,
        status: "SENT",
        subtotal: 1000,
        taxAmount: 0,
        total: 1000,
        issueDate: s.today,
      },
    });
    await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: invoice.id,
        amount: 1000,
        method: "CASH",
        status: "PAID",
      },
    });
    const move = (agent: string) =>
      inTenant(s.tenantId, () => service.addAssignment(agent, { customerId: c1 }, s.actor));
    await inTenant(s.tenantId, () => engine.syncInvoiceCommission(invoice.id));
    await inTenant(s.tenantId, () => statements.generate({ agentId: ann }));
    await move(ben);
    await move(ann);
    await move(ann);

    const accruals = await prisma.commissionAccrual.findMany({
      where: { tenantId: s.tenantId },
      include: { adjustments: true },
    });
    expect(accruals.map((a) => a.agentId)).toEqual([ann]);
    expect(Number(accruals[0].payableAmount)).toBe(100);
    expect(Number(accruals[0].claimedAmount)).toBe(100);
    expect(accruals[0].adjustments.map((a) => Number(a.amount))).toEqual([-100]);
    expect(
      await prisma.auditLog.count({
        where: { tenantId: s.tenantId, action: "sales-agent.customer-moved" },
      }),
    ).toBe(1);
  });

  // ── Ending a same-day start. Only the clock is faked (timers stay real, so Postgres answers).
  const clock = (iso: string) => {
    jest.useFakeTimers({
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
    jest.setSystemTime(new Date(iso));
  };
  afterEach(() => jest.useRealTimers());

  const D = "2026-12-25";
  const NEXT = "2026-12-26";
  const EVENING = "2026-12-26T02:00:00.000Z"; // 8 PM on D in Chicago
  const at = (d: string) => new Date(`${d}T00:00:00.000Z`);
  const lastMs = (d: string) => new Date(`${d}T23:59:59.999Z`);

  /** A seeded tenant in `zone`, a third agent Cal, and helpers for its first customer. */
  async function scene(label: string, now = EVENING, zone = "America/Chicago") {
    clock(now);
    const s = await seed(label);
    const { tenantId } = s;
    await prisma.tenantConfig.create({ data: { tenantId, timezone: zone } });
    const cal = await prisma.salesAgent.create({ data: { name: "Cal", tenantId } });
    await prisma.salesAgentRate.create({
      data: { agentId: cal.id, ratePct: 10, effectiveFrom: at("2020-01-01"), tenantId },
    });
    const c1 = s.customers[0];
    const [A, B] = s.agents;
    const C = cal.id;
    const row = (agentId: string, from: Date, to: Date | null = null) =>
      prisma.agentAssignment.create({
        data: { customerId: c1, agentId, effectiveFrom: from, effectiveTo: to, tenantId },
      });
    const give = (agentId: string) =>
      inTenant(tenantId, () => service.addAssignment(agentId, { customerId: c1 }, s.actor));
    const openRow = async () => (await open(tenantId))[0];
    const end = (assignmentId?: string, effectiveTo?: Date) =>
      inTenant(tenantId, () =>
        service.closeAssignment({
          customerId: c1,
          assignmentId,
          effectiveTo: effectiveTo?.toISOString(),
        }),
      );
    /** What the page sends for a row that started today, the tick off. */
    const undo = async () => {
      const r = await openRow();
      return end(r.id, r.effectiveFrom);
    };
    let n = 0;
    const sale = async (day = D) => {
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: c1,
          invoiceNumber: `INV-3037-${label}-${(n += 1)}`,
          status: "SENT",
          subtotal: 1000,
          taxAmount: 0,
          total: 1000,
          issueDate: at(day),
        },
      });
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: invoice.id, amount: 1000, method: "CASH", status: "PAID" },
      });
      await inTenant(tenantId, () => engine.syncInvoiceCommission(invoice.id));
    };
    /** Payable commission held by Ann, Ben and Cal. */
    const held = async () => {
      const accruals = await prisma.commissionAccrual.findMany({ where: { tenantId } });
      return [A, B, C].map((id) =>
        accruals.filter((a) => a.agentId === id).reduce((t, a) => t + Number(a.payableAmount), 0),
      );
    };
    return { ...s, c1, A, B, C, row, give, openRow, end, undo, sale, held };
  }
  type Scene = Awaited<ReturnType<typeof scene>>;

  it("A ended the day before, B given and undone: nobody", async () => {
    const t = await scene("end-1", "2026-12-24T18:00:00.000Z");
    await t.row(t.A, at("2026-12-01"));
    await t.end();
    clock(EVENING);
    await t.give(t.B);
    await t.sale();
    await t.undo();
    expect(await t.held()).toEqual([0, 0, 0]);
  });

  it("A today, changed to B, B undone: nobody", async () => {
    const t = await scene("end-2");
    await t.give(t.A);
    await t.give(t.B);
    await t.sale();
    await t.undo();
    expect(await t.held()).toEqual([0, 0, 0]);
  });

  it.each([
    ["back", (t: Scene) => [t.B, t.A]],
    ["third", (t: Scene) => [t.B, t.C]],
  ])("A long, two changes today, the last undone (%s): A", async (label, moves) => {
    const t = await scene(`end-3-${label}`);
    await t.row(t.A, at("2026-12-01"));
    await t.sale();
    for (const agent of moves(t)) await t.give(agent);
    await t.undo();
    expect(await t.held()).toEqual([100, 0, 0]);
  });

  it.each([
    ["noon", "America/Chicago", "2026-12-25T18:00:00.000Z", D],
    ["evening", "America/Chicago", EVENING, D],
    ["sydney", "Australia/Sydney", "2026-12-25T22:00:00.000Z", NEXT],
  ])("A long, B undone: A, worked out at once (%s)", async (label, zone, now, today) => {
    const t = await scene(`end-4-${label}`, now, zone);
    await t.row(t.A, at("2026-12-01"));
    await t.give(t.B);
    await t.sale(today);
    await t.undo();
    expect(await t.held()).toEqual([100, 0, 0]);
  });

  it("the start sent just after midnight: B holds neither day", async () => {
    const t = await scene("end-5", "2026-12-26T05:50:00.000Z");
    await t.row(t.A, at("2026-12-01"));
    await t.give(t.B);
    clock("2026-12-26T06:05:00.000Z");
    await t.sale(D);
    await t.sale(NEXT);
    await t.undo();
    expect(await t.held()).toEqual([100, 0, 0]);
  });

  it("a start still ahead sent as the end: 400", async () => {
    const t = await scene("end-5b-30");
    await t.row(t.A, at("2026-12-30"));
    await expect(t.undo()).rejects.toBeInstanceOf(BadRequestException);
    expect((await t.openRow()).effectiveTo).toBeNull();
  });

  it("the start sent days later: a plain End, the agent keeps today", async () => {
    const t = await scene("end-5b-23");
    await t.row(t.A, at("2026-12-23"));
    const { id } = await t.openRow();
    await t.undo();
    const ended = await prisma.agentAssignment.findFirstOrThrow({ where: { id } });
    expect(ended.effectiveTo).toEqual(lastMs(D));
  });

  it("no date on a same-day row: ends at the day's last millisecond, B keeps today", async () => {
    const t = await scene("end-6");
    await t.row(t.A, at("2026-12-01"));
    await t.give(t.B);
    await t.sale();
    const r = await t.openRow();
    await t.end(r.id);
    const ended = await prisma.agentAssignment.findFirstOrThrow({ where: { id: r.id } });
    expect(ended.effectiveTo).toEqual(lastMs(D));
    expect(await t.held()).toEqual([0, 100, 0]);
  });

  it("moments saved before: D to A, the next day to nobody at once", async () => {
    const t = await scene("end-7", "2026-12-26T03:00:00.000Z");
    await t.row(t.A, at("2026-12-01"), new Date(EVENING));
    await t.row(t.B, new Date(EVENING));
    await t.sale(D);
    await t.sale(NEXT);
    await t.undo();
    expect(await t.held()).toEqual([100, 0, 0]);
  });

  it.each(["pending", "paid"])(
    "a %s statement is unchanged; the difference waits for the next one",
    async (stage) => {
      const t = await scene(`end-8-${stage}`);
      const { tenantId } = t;
      await t.row(t.A, at("2026-12-01"));
      await t.sale();
      const claim = async (agentId: string) => {
        await inTenant(tenantId, () => statements.generate({ agentId }));
        if (stage === "paid") {
          await prisma.commissionStatement.updateMany({
            where: { tenantId, agentId },
            data: { status: "PAID" },
          });
        }
      };
      await claim(t.A);
      await t.give(t.B);
      await claim(t.B);
      const read = () =>
        prisma.commissionStatement.findMany({ where: { tenantId }, orderBy: { id: "asc" } });
      const before = await read();
      await t.undo();
      expect(await read()).toEqual(before);
      const accruals = await prisma.commissionAccrual.findMany({
        where: { tenantId },
        include: { adjustments: true },
      });
      const net = (agentId: string) => {
        const a = accruals.find((x) => x.agentId === agentId)!;
        const adjusted = a.adjustments.reduce((sum, x) => sum + Number(x.amount), 0);
        return [Number(a.payableAmount), Number(a.claimedAmount), adjusted];
      };
      expect(net(t.A)).toEqual([100, 100, -100]);
      expect(net(t.B)).toEqual([0, 100, -100]);
    },
  );

  it("End then give another agent the same day; an ordinary End leaves tomorrow out", async () => {
    const t = await scene("end-10");
    await t.give(t.A);
    await t.end();
    jest.setSystemTime(Date.now() + 1000); // both rows start today: the newer one wins
    await t.give(t.B);
    await t.sale(D);
    await t.end();
    await t.sale(NEXT);
    expect(await t.held()).toEqual([0, 100, 0]);
  });

  it("two Ends at once: one closes, the other says it is already ended", async () => {
    const t = await scene("end-end");
    await t.row(t.A, at("2026-12-01"));
    await t.give(t.B);
    const r = await t.openRow();
    const results = await Promise.all([t.end(r.id, r.effectiveFrom), t.end(r.id, r.effectiveFrom)]);
    expect(results.map((x) => x.closed).sort()).toEqual([0, 1]);
    expect(await open(t.tenantId)).toEqual([]);
  });

  it("End against an assign: the new agent's row is never closed", async () => {
    const t = await scene("end-assign");
    await t.row(t.A, at("2026-12-01"));
    const r = await t.openRow();
    const [ended, given] = await Promise.allSettled([t.end(r.id), t.give(t.B)]);
    const rows = await open(t.tenantId);
    // Either End won (A closed, B's save raced or followed) or the assign did (End is told who).
    if (given.status === "fulfilled") expect(rows.map((x) => x.agentId)).toEqual([t.B]);
    else expect(rows).toEqual([]);
    if (ended.status === "rejected") {
      expect((ended.reason as Error).message).toBe("Ben is the agent now. Check, then try again.");
    }
  });
});
