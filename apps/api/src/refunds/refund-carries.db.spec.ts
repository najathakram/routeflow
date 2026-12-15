/**
 * SA-1552 PR1, real Postgres: the R-3004 carries and the W-1899 rule that touch other modules. A refund row exists in each:
 *  - the customer merge re-points it to the primary (the secondary can then be deleted; a RESTRICT FK would abort it);
 *  - the tenant's financial-data wipe deletes it before the invoices and credit notes it points at;
 *  - a kept credit paid out in cash is a refund row the kept-credit set reader knows, and the receipt's void then refuses
 *    (KEPT_CREDIT_UNRECONCILED's own reconciliation) instead of reversing what is left as if nothing had left;
 *  - the credit of a bounced or unconfirmed receipt can never be paid out.
 * Every tenant is a throwaway `qa-1546c-<run>-<n>` slug (`assertTestTenant`).
 */
import { randomUUID } from "crypto";
import { ConfigService } from "@nestjs/config";
import { ConflictException, Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { CustomersService } from "../customers/customers.service";
import { readKeptCreditFacts, readKeptCreditSet } from "../invoices/kept-credit-undo";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { SettingsController } from "../system-config/settings.controller";
import { SystemConfigService } from "../system-config/system-config.service";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";
import { TenantContextService } from "../tenant/tenant-context.service";
import { recordRefund, type RecordRefundInput } from "./refund-writer";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("SA-1552 PR1: the carries that touch other modules (real Postgres)", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let svc: PrismaService;
  let ctx: TenantContextService;
  let customers: CustomersService;
  let settings: SettingsController;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    ctx = new TenantContextService();
    svc = new PrismaService(ctx);
    await svc.$connect();
    customers = Object.assign(Object.create(CustomersService.prototype), {
      prisma: svc,
      logger: new Logger("w1546-customers"),
    });
    const mod = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: svc },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    settings = mod.get(SettingsController);
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const w = { where: { tenantId } };
      await raw.$executeRaw`DELETE FROM "CustomerRefund" WHERE "tenantId" = ${tenantId}`.catch(
        swallow,
      );
      await raw.auditLog.deleteMany(w).catch(swallow);
      await raw.invoicePayment.deleteMany({ where: { invoice: { tenantId } } }).catch(swallow);
      await raw.advancePayment.deleteMany(w).catch(swallow);
      await raw.creditNote.deleteMany(w).catch(swallow);
      await raw.invoice.deleteMany(w).catch(swallow);
      await raw.customer.deleteMany(w).catch(swallow);
      await raw.user.deleteMany(w).catch(swallow);
      await raw.tenant.deleteMany({ where: { id: tenantId } }).catch(swallow);
    }
    await svc?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  async function world() {
    seq += 1;
    const slug = assertTestTenant(`qa-1546c-${RUN}-${seq}`, "refund-carries.db.spec.ts");
    const tenantId = (await raw.tenant.create({ data: { slug, name: `1546c ${slug}` } })).id;
    tenantIds.push(tenantId);
    const mk = async (tag: string) => {
      const user = await raw.user.create({
        data: {
          email: `${tag}-${slug}@example.invalid`,
          username: `${tag}-${slug}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      return (
        await raw.customer.create({
          data: { userId: user.id, businessName: `acme ${tag}`, contactName: tag, tenantId },
        })
      ).id;
    };
    return { tenantId, customerId: await mk("a"), otherId: await mk("b") };
  }
  type World = Awaited<ReturnType<typeof world>>;
  const ask = (
    w: World,
    kind: "ADVANCE" | "CREDIT_NOTE",
    sourceId: string,
    amount: number,
    customerId = w.customerId,
  ): RecordRefundInput => ({
    tenantId: w.tenantId,
    customerId,
    sourceKind: kind,
    sourceId,
    amount,
    tender: "CHECK",
    reference: "1042",
    reason: "Customer left the trade",
    registerKey: null,
    idempotencyKey: randomUUID(),
    requestedById: "user-admin",
    threshold: 0,
    selfApprove: true,
  });
  const pay = (w: World, input: RecordRefundInput) =>
    ctx.run(w.tenantId, () => recordRefund(svc, input));
  const refunds = (tenantId: string) =>
    raw.$queryRaw<any[]>`SELECT * FROM "CustomerRefund" WHERE "tenantId" = ${tenantId}`;
  const invoice = (w: World, status = "PAID") =>
    raw.invoice.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        invoiceNumber: `INV-1546c-${RUN}-${++seq}`,
        status,
        issueDate: new Date(),
        subtotal: 100,
        total: 100,
      } as any,
    });

  it("carry 2: a customer merge re-points the secondary's refund row to the primary, and the merge completes", async () => {
    const w = await world();
    const ap = await raw.advancePayment.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.otherId,
        amount: 100,
        balance: 100,
        method: "CASH",
      },
    });
    const secondary = w.otherId;
    const r = await pay(w, ask(w, "ADVANCE", ap.id, 25, secondary));
    await ctx.run(w.tenantId, () => customers.mergeCustomers(w.customerId, secondary));
    const row = (await refunds(w.tenantId)).find((x) => x.id === r.id);
    expect(row.customerId).toBe(w.customerId);
    expect(await raw.customer.findUnique({ where: { id: secondary } })).toBeNull();
  }, 60_000);

  it("carry 1: the financial-data wipe deletes the tenant's refund rows (a note refund and an advance refund) and completes", async () => {
    const w = await world();
    const cn = await raw.creditNote.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        creditNoteNumber: `CN-1546c-${RUN}-${++seq}`,
        amount: 50,
      } as any,
    });
    const ap = await raw.advancePayment.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        amount: 100,
        balance: 100,
        method: "CASH",
      },
    });
    await pay(w, { ...ask(w, "CREDIT_NOTE", cn.id, 10), idempotencyKey: randomUUID() });
    await pay(w, ask(w, "ADVANCE", ap.id, 10));
    expect(await refunds(w.tenantId)).toHaveLength(2);
    await ctx.run(w.tenantId, () =>
      settings.clearFinancialData({ confirmTenantId: w.tenantId } as any),
    );
    expect(await refunds(w.tenantId)).toHaveLength(0);
    expect(await raw.creditNote.count({ where: { tenantId: w.tenantId } })).toBe(0);
  }, 60_000);

  it("W-1899: a kept credit paid out in cash is a refund row the receipt's set reader lists, and its void then refuses to reconcile", async () => {
    const w = await world();
    const inv = await invoice(w);
    const src = await raw.invoicePayment.create({
      data: {
        tenantId: w.tenantId,
        invoiceId: inv.id,
        amount: 150,
        method: "CHECK",
        status: "PAID",
        paidAt: new Date(),
      } as any,
    });
    const kept = await raw.advancePayment.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        amount: 50,
        balance: 50,
        method: "CHECK",
        sourcePaymentId: src.id,
      },
    });
    const db = svc.forTenant();
    const before: any = await ctx.run(w.tenantId, () => readKeptCreditSet(db, src.id));
    expect(before.refundIds).toEqual([]);
    expect(
      (await ctx.run(w.tenantId, async () => readKeptCreditFacts(db, before))).reconciled,
    ).toBe(true);
    const r = await pay(w, ask(w, "ADVANCE", kept.id, 20));
    const after: any = await ctx.run(w.tenantId, () => readKeptCreditSet(db, src.id));
    expect(after.refundIds).toEqual([r.id]); // the lock re-read sees a refund that lands in between
    const facts = await ctx.run(w.tenantId, () => readKeptCreditFacts(db, after));
    expect(facts.reconciled).toBe(false); // 50 kept, nothing used, 30 left: the void's STAFF_VOID rule refuses it
    expect(facts.advances[0]).toMatchObject({ amount: 50, balance: 30 });
  });

  it("a kept credit whose receipt bounced, is still unconfirmed, or was voided can never be paid out", async () => {
    const w = await world();
    const inv = await invoice(w);
    const group = randomUUID();
    const mkPay = (status: string, checkStatus: string | null) =>
      raw.invoicePayment.create({
        data: {
          tenantId: w.tenantId,
          invoiceId: inv.id,
          amount: 100,
          method: "CHECK",
          status,
          checkStatus,
          paymentGroupId: group,
          paidAt: new Date(),
        } as any,
      });
    const bounced = await mkPay("VOID", "BOUNCED");
    const ok = await mkPay("PAID", null);
    const viaGroup = await raw.advancePayment.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        amount: 100,
        balance: 100,
        method: "CHECK",
        sourcePaymentId: ok.id,
      },
    });
    const pending = await mkPay("PENDING", null).then((p) =>
      raw.advancePayment.create({
        data: {
          tenantId: w.tenantId,
          customerId: w.customerId,
          amount: 100,
          balance: 100,
          method: "CHECK",
          sourcePaymentId: p.id,
        },
      }),
    );
    expect(bounced.id).not.toBe(ok.id);
    for (const ap of [viaGroup, pending]) {
      const e: any = await pay(w, ask(w, "ADVANCE", ap.id, 10)).then(
        () => null,
        (x) => x,
      );
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.REFUND_NOT_AVAILABLE });
    }
    expect(await refunds(w.tenantId)).toHaveLength(0);
    expect(
      String((await raw.advancePayment.findUniqueOrThrow({ where: { id: viaGroup.id } })).balance),
    ).toBe("100");
  });
});
