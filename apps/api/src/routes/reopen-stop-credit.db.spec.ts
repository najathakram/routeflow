/**
 * W-2191: reopening a stop returns a REFUSED order to CONFIRMED with its full value, the same revival as Deliver again, so it is
 * the take site `stop.reopen`. Real Postgres, the real RoutesService. Limit 100.00, the refused order is 500.00 (or 50.00).
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
  compressImage: jest.fn(),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { RoutesService } from "./routes.service";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NotificationsService } from "../notifications/notifications.service";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { PolicyService } from "../policy/policy.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import type { JwtPayload } from "../auth/jwt-payload.interface";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-2191: reopening a stop is judged by the credit limit, real Postgres", () => {
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2191-${run}`, "reopen-stop-credit.db.spec.ts");
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let policies: PolicyService;
  let routes: RoutesService;
  let tenantId: string;
  let staff: JwtPayload;
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    policies = new PolicyService(prisma);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RoutesService,
        InvoicesService,
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: PolicyService, useValue: policies },
        {
          provide: RouteFlowGateway,
          useValue: { emitStopReopened: jest.fn(), emitRunUpdated: jest.fn() },
        },
        { provide: NotificationsService, useValue: { create: jest.fn(), notify: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
        { provide: FeatureConfigService, useValue: { get: jest.fn(), isEnabled: jest.fn() } },
        {
          provide: EmailService,
          useValue: { isEmailConfigured: jest.fn().mockResolvedValue(true) },
        },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: RegulatedLedgerService,
          useValue: {
            writeSaleEntries: jest.fn(),
            reverseInvoiceEntries: jest.fn(),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        {
          provide: AuthorizationGuardService,
          useValue: {
            assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
          },
        },
        {
          provide: CreditNotesService,
          useValue: {
            autoApplyOldestCreditsInTx: jest
              .fn()
              .mockResolvedValue({ applied: 0, invoiceStatus: null }),
            settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
            releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: MessagingService,
          useValue: {
            notify: jest.fn().mockResolvedValue([]),
            notifyEvent: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: StorageService,
          useValue: { upload: jest.fn(), presignedUrl: jest.fn(), delete: jest.fn() },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(true) } },
        entitlementAuthorityFromEntitlements,
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
            removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();
    routes = module.get(RoutesService);
    tenantId = (await prisma.tenant.create({ data: { slug, name: `W2191 ${slug}` } })).id;
    staff = {
      sub: `w2191-${run}`,
      username: `w2191-${run}`,
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
  }, 120_000);

  afterAll(async () => {
    const w = { where: { tenantId } };
    const swallow = () => undefined;
    if (tenantId) {
      await prisma.auditLog.deleteMany(w).catch(swallow);
      await prisma.deliveryMutation.deleteMany(w).catch(swallow);
      await prisma.orderItem.deleteMany(w).catch(swallow);
      await prisma.order.deleteMany(w).catch(swallow);
      await prisma.routeRunStop.deleteMany(w).catch(swallow);
      await prisma.routeRun.deleteMany(w).catch(swallow);
      await prisma.routeStop.deleteMany(w).catch(swallow);
      await prisma.route.deleteMany(w).catch(swallow);
      await prisma.customer.deleteMany(w).catch(swallow);
      await prisma.policyValue.deleteMany(w).catch(swallow);
      await prisma.user.deleteMany(w).catch(swallow);
      await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  }, 120_000);

  /** `null` stores nothing (an unset business); block is not writable through the API yet, so it is stored raw. */
  async function setMode(value: "block" | "watch" | null) {
    await prisma.policyValue.deleteMany({ where: { tenantId, key: "credit.limitMode" } });
    if (value)
      await prisma.policyValue.create({
        data: { tenantId, key: "credit.limitMode", scopeType: "TENANT", value, reason: "w2191" },
      });
    policies.invalidate(tenantId);
  }

  /** A COMPLETED stop of a customer with limit 100.00, holding one order of `total` in `status`. */
  async function stopWith(status: string, total: number) {
    seq += 1;
    const tag = `s${seq}-${run}`;
    const user = await prisma.user.create({
      data: { email: `${tag}@example.test`, username: tag, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `${tag} co`,
        contactName: "W2191",
        tenantId,
        creditLimit: "100.00",
      },
    });
    const route = await prisma.route.create({ data: { name: `W2191 ${tag}`, tenantId } });
    const routeStop = await prisma.routeStop.create({
      data: { routeId: route.id, customerId: customer.id, stopNumber: 1, tenantId },
    });
    const runRow = await prisma.routeRun.create({
      data: {
        routeId: route.id,
        status: "IN_PROGRESS",
        scheduledDate: new Date(),
        startedAt: new Date(),
        tenantId,
      },
    });
    const stop = await prisma.routeRunStop.create({
      data: {
        routeRunId: runRow.id,
        routeStopId: routeStop.id,
        customerId: customer.id,
        stopNumber: 1,
        status: "COMPLETED",
        completedAt: new Date(),
        tenantId,
      },
    });
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: status as never,
        subtotal: total.toFixed(2),
        total: total.toFixed(2),
        routeRunId: runRow.id,
        routeRunStopId: stop.id,
        tenantId,
      },
    });
    return { runId: runRow.id, stopId: stop.id, orderId: order.id };
  }

  /** A second order of the stop's customer on the same stop. */
  async function addOrder(stopId: string, status: string, total: number) {
    const stop = await prisma.routeRunStop.findUniqueOrThrow({ where: { id: stopId } });
    const o = await prisma.order.create({
      data: {
        customerId: stop.customerId!,
        status: status as never,
        subtotal: total.toFixed(2),
        total: total.toFixed(2),
        routeRunId: stop.routeRunId,
        routeRunStopId: stopId,
        tenantId,
      },
    });
    return o.id;
  }

  /** A second COMPLETED stop of the same customer and run, holding one order of `total` in `status`. */
  async function moreStop(first: { runId: string; stopId: string }, status: string, total: number) {
    const base = await prisma.routeRunStop.findUniqueOrThrow({
      where: { id: first.stopId },
      include: { routeStop: true },
    });
    const routeStop = await prisma.routeStop.create({
      data: {
        routeId: base.routeStop.routeId,
        customerId: base.customerId,
        stopNumber: 2,
        tenantId,
      },
    });
    const stop = await prisma.routeRunStop.create({
      data: {
        routeRunId: first.runId,
        routeStopId: routeStop.id,
        customerId: base.customerId,
        stopNumber: 2,
        status: "COMPLETED",
        completedAt: new Date(),
        tenantId,
      },
    });
    const order = await prisma.order.create({
      data: {
        customerId: base.customerId!,
        status: status as never,
        subtotal: total.toFixed(2),
        total: total.toFixed(2),
        routeRunId: first.runId,
        routeRunStopId: stop.id,
        tenantId,
      },
    });
    return { runId: first.runId, stopId: stop.id, orderId: order.id };
  }

  const reopen = (s: { runId: string; stopId: string }) =>
    tenantCtx.run(tenantId, () => routes.reopenStop(s.runId, s.stopId, staff));
  const statusOf = async (id: string) =>
    (await prisma.order.findUniqueOrThrow({ where: { id } })).status;
  const stopStatusOf = async (id: string) =>
    (await prisma.routeRunStop.findUniqueOrThrow({ where: { id } })).status;

  it("block: reopening over the limit is a 409 with figures and the order stays REFUSED", async () => {
    await setMode("block");
    const s = await stopWith("REFUSED", 500);
    await expect(reopen(s)).rejects.toMatchObject({
      status: 409,
      response: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100 },
    });
    expect(await statusOf(s.orderId)).toBe("REFUSED");
    expect(await stopStatusOf(s.stopId)).toBe("COMPLETED");
  });

  it("block: W-2900: an order a save took to 0.00 is judged at what comes back", async () => {
    await setMode("block");
    const s = await stopWith("REFUSED", 0);
    const line = await prisma.orderItem.create({
      data: {
        ...{ orderId: s.orderId, tenantId, name: "Acme Box", status: "CANCELLED" as const },
        ...{ qty: 0, unitPrice: 5, subtotal: 0, invoicedQty: 100 },
      },
    });
    const kept = { id: line.id, qty: 100, seen: 0, used: false };
    await prisma.deliveryMutation.create({
      data: {
        ...{ tenantId, orderId: s.orderId, orderItemId: line.id, routeRunStopId: s.stopId },
        ...{ type: "REFUSED", qty: 100, quantityDelivered: 0 },
      },
    });
    await prisma.auditLog.create({
      data: {
        ...{ tenantId, entityType: "Order", entityId: s.orderId, action: "order.counts-kept" },
        meta: { n: 1, taxRate: 0, lines: [kept] },
      },
    });
    await expect(reopen(s)).rejects.toMatchObject({
      status: 409,
      response: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100 },
    });
    expect(await statusOf(s.orderId)).toBe("REFUSED");
  });

  it("block: reopening inside the limit revives the order to CONFIRMED", async () => {
    await setMode("block");
    const s = await stopWith("REFUSED", 50);
    await reopen(s);
    expect(await statusOf(s.orderId)).toBe("CONFIRMED");
    expect(await stopStatusOf(s.stopId)).toBe("PENDING");
  });

  it("block: a stop with no REFUSED order judges nothing, whatever it is worth", async () => {
    await setMode("block");
    const s = await stopWith("DELIVERED", 500);
    await reopen(s);
    expect(await statusOf(s.orderId)).toBe("CONFIRMED");
  });

  it("watch: the over-limit reopen goes through and one watch row is written", async () => {
    await setMode("watch");
    const s = await stopWith("REFUSED", 500);
    await reopen(s);
    expect(await statusOf(s.orderId)).toBe("CONFIRMED");
    const rows = await prisma.auditLog.findMany({
      where: { action: "credit-limit.watch", entityType: "Order", entityId: s.orderId },
    });
    expect(rows).toHaveLength(1);
  });

  it("watch: two refused orders of one customer revive and write ONE watch row, naming both orders", async () => {
    await setMode("watch");
    const s = await stopWith("REFUSED", 60);
    const second = await addOrder(s.stopId, "REFUSED", 60);
    await reopen(s);
    expect(await statusOf(s.orderId)).toBe("CONFIRMED");
    expect(await statusOf(second)).toBe("CONFIRMED");
    const [first, other] = [s.orderId, second].sort();
    const rows = await prisma.auditLog.findMany({
      where: {
        action: "credit-limit.watch",
        entityType: "Order",
        entityId: { in: [first, other] },
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].entityId).toBe(first);
    expect(rows[0].meta).toMatchObject({ site: "stop.reopen", orderIds: [other] });
  });

  it("watch: a group reopen is not hidden by an earlier single reopen of its first order", async () => {
    await setMode("watch");
    const s = await stopWith("REFUSED", 500);
    const b = await addOrder(s.stopId, "DELIVERED", 500);
    const [first, other] = [s.orderId, b].sort();
    // Only `first` is REFUSED the first time, so that reopen is a single-order one (no ref in its key).
    await prisma.order.updateMany({ where: { id: other }, data: { status: "DELIVERED" } });
    await prisma.order.updateMany({ where: { id: first }, data: { status: "REFUSED" } });
    await reopen(s);
    const watchRows = (id: string) =>
      prisma.auditLog.findMany({
        where: { action: "credit-limit.watch", entityType: "Order", entityId: id },
      });
    const single = await watchRows(first);
    expect(single).toHaveLength(1);
    expect(single[0].meta).toMatchObject({ key: "stop.reopen" });
    // Both refused again on a completed stop, then reopened together.
    await prisma.order.updateMany({
      where: { id: { in: [first, other] } },
      data: { status: "REFUSED" },
    });
    await prisma.routeRunStop.update({ where: { id: s.stopId }, data: { status: "COMPLETED" } });
    await reopen(s);
    const rows = await watchRows(first);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => (r.meta as { key: string }).key).sort()).toEqual([
      "stop.reopen",
      `stop.reopen:${first},${other}`,
    ]);
    const group = rows.find((r) => (r.meta as { key: string }).key !== "stop.reopen")!;
    expect((group.meta as { orderIds: string[] }).orderIds).toContain(other);
  });

  it("unset: the over-limit reopen is not judged, exactly as today", async () => {
    await setMode(null);
    const s = await stopWith("REFUSED", 500);
    await reopen(s);
    expect(await statusOf(s.orderId)).toBe("CONFIRMED");
  });

  it("block: two refused orders whose sum is over the limit (each alone under it) are a 409 and both stay REFUSED", async () => {
    await setMode("block");
    const s = await stopWith("REFUSED", 60);
    const second = await addOrder(s.stopId, "REFUSED", 60);
    await expect(reopen(s)).rejects.toMatchObject({
      status: 409,
      response: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100 },
    });
    expect(await statusOf(s.orderId)).toBe("REFUSED");
    expect(await statusOf(second)).toBe("REFUSED");
    expect(await stopStatusOf(s.stopId)).toBe("COMPLETED");
  });

  it("block: two refused orders whose sum fits both come back CONFIRMED", async () => {
    await setMode("block");
    const s = await stopWith("REFUSED", 40);
    const second = await addOrder(s.stopId, "REFUSED", 40);
    await reopen(s);
    expect(await statusOf(s.orderId)).toBe("CONFIRMED");
    expect(await statusOf(second)).toBe("CONFIRMED");
  });

  it("block: of two stop reopens that pass the early check, only one lands under the limit", async () => {
    await setMode("block");
    const a = await stopWith("REFUSED", 60);
    const b = await moreStop(a, "REFUSED", 60);
    // Both writers pass the early check before either opens its transaction: only the in-tx lock and re-judge can then hold the limit.
    const open = prisma.tenantTransaction.bind(prisma);
    let arrived = 0;
    let release: () => void = () => undefined;
    const both = new Promise<void>((r) => (release = r));
    prisma.tenantTransaction = (async (...args: Parameters<typeof open>) => {
      arrived += 1;
      if (arrived >= 2) release();
      await both;
      return open(...args);
    }) as typeof prisma.tenantTransaction;
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([reopen(a), reopen(b)]);
    } finally {
      prisma.tenantTransaction = open;
    }
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({
      status: 409,
      response: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100 },
    });
    expect([await statusOf(a.orderId), await statusOf(b.orderId)].sort()).toEqual([
      "CONFIRMED",
      "REFUSED",
    ]);
  });
});
