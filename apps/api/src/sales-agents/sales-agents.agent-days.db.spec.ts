/**
 * W-3037 on real Postgres: two assignment changes at once, A to B and back with a paid sale, and the
 * one-open-row index. Runs only under `npm run local:test:db`. Every tenant is a throwaway
 * `qa-3037-<run>-<n>` slug approved by `assertTestTenant`, deleted in afterAll. Only the
 * `flag.sales_agents` entitlement is stubbed.
 */
import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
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
});
