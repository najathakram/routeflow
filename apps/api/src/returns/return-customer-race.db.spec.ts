/**
 * W-1854 (W-1850 PR-2, T18) on REAL Postgres: a return that read the order before a customer move committed is never booked
 * to the old customer. The move writes Order.customerId under the Order row lock; `create` reads the order (and its
 * customer) BEFORE that lock, so without a re-read under the lock it inserts `Return.customerId` = the OLD customer on an
 * order now owned by the new one.
 *   master: the return is created with customerId A on the order now owned by B
 *   after : 409 ORDER_CUSTOMER_CHANGED and no Return row
 * Throwaway `qa-w1854-<run>-<n>` tenant (`assertTestTenant`), acme dummy data. Collected only by `jest.db.config.js`.
 */
import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { ReturnsService } from "./returns.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import {
  describeDb,
  requireLocalDatabaseUrl,
  waitForBlockedSession,
} from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-1854 a return racing a customer move (real Postgres)", () => {
  const run = randomUUID().slice(0, 8);
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let returns: ReturnsService;
  let tenantId: string;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue("CN-1854") },
        },
      ],
    }).compile();
    returns = mod.get(ReturnsService);
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    if (tenantId) {
      const where = { where: { tenantId } };
      await prisma.returnItem.deleteMany(where).catch(swallow);
      await prisma.return.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  }, 120_000);

  it("a return started before a move commits is never booked to the old customer", async () => {
    const slug = assertTestTenant(`qa-w1854-${run}-1-race`, "return-customer-race.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `w1854 ${slug}` } });
    tenantId = tenant.id;
    const mk = async (label: string, role = "CUSTOMER") => {
      const user = await prisma.user.create({
        data: {
          email: `${label}-${slug}@example.invalid`,
          username: `${label}-${slug}`,
          role,
          tenantId,
        } as any,
      });
      return prisma.customer.create({
        data: { userId: user.id, businessName: `acme ${label}`, contactName: label, tenantId },
      });
    };
    const a = await mk("a");
    const b = await mk("b");
    const staff = await prisma.user.create({
      data: {
        email: `op-${slug}@example.invalid`,
        username: `op-${slug}`,
        role: "OPERATOR",
        tenantId,
      } as any,
    });
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: "acme widget",
        unit: "each",
        pricePerUnit: 5,
        currentStock: 100,
      } as any,
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: a.id,
        orderNumber: `ORD-1854-${run}`,
        status: "DELIVERED",
        subtotal: 50,
        total: 50,
      } as any,
    });
    await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        position: 0,
        status: "DELIVERED",
        qty: 10,
        unitPrice: 5,
        subtotal: 50,
      } as any,
    });

    // The mover's side: it holds the Order row lock, the way the move does, and writes the new owner on commit.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const inTx = new Promise<void>((r) => (locked = r));
    const holder = prisma.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
      locked();
      await gate;
      await tx.order.update({ where: { id: order.id }, data: { customerId: b.id } });
    });
    await inTx;
    const racing = tenantCtx
      .run(tenantId, () =>
        returns.create(
          { orderId: order.id, reason: "EXCESS_ORDER", items: [{ productId: product.id, qty: 2 }] },
          staff.id,
          "OPERATOR",
        ),
      )
      .catch((e: unknown) => e);
    await waitForBlockedSession(prisma as never); // the return really waits on the Order row lock
    release();
    await holder;
    const outcome: any = await racing;
    const rows = await prisma.return.findMany({ where: { orderId: order.id } });
    expect({
      code: outcome?.response?.code,
      status: outcome?.getStatus?.(),
      returns: rows.map((r) => r.customerId),
    }).toEqual({
      code: "ORDER_CUSTOMER_CHANGED",
      status: 409,
      returns: [],
    });
  }, 60_000);
});
