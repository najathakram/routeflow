// SA-434: these driver cases pin OTHER behaviour; ownership is pinned in driver-edit-access*.spec.ts.
jest.mock("./driver-edit-access", () => ({
  ...jest.requireActual("./driver-edit-access"),
  assertDriverMayEditOrder: jest.fn(),
  confirmPendingAsDriver: jest.fn(async (_p: unknown, id: string, _u: unknown, data: object) => ({
    id,
    ...data,
  })),
}));
// Mock InvoicesService / NotificationsService before they are imported: they pull ESM-only modules
// (@react-pdf/renderer, expo-server-sdk) that Jest's CommonJS transform cannot parse.
jest.mock("../invoices/invoices.service", () => ({ InvoicesService: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({ NotificationsService: jest.fn() }));

import { oversellReaderOffProvider } from "./testing/policy-reader-provider";
import * as fs from "fs";
import { from, lastValueFrom } from "rxjs";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { CreditWatchInterceptor } from "./credit-watch-response";
import * as path from "path";
import { Test } from "@nestjs/testing";
import { Logger } from "@nestjs/common";
import { getQueueToken } from "@nestjs/bull";
import { ConfigService } from "@nestjs/config";
import { OrdersService } from "./orders.service";
import { InvoicesService } from "../invoices/invoices.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { createMockPrisma } from "../testing/prisma-mock";
import { NotificationsService } from "../notifications/notifications.service";
import { InventoryService } from "../inventory/inventory.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { PromotionsService } from "../promotions/promotions.service";
import { MessagingService } from "../messaging/messaging.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";

/**
 * B585 / W-1963 — the credit check when an order goes OUT for delivery (operator `changeStatus` to OUT_FOR_DELIVERY, or a
 * counter hand-over CONFIRMED -> DELIVERED). The delivery switch is retired: a delivery is never held in v1, whatever the
 * business's credit limit mode; under Watch and Block it leaves a `credit` block and one `CREDIT_LIMIT_WATCH` row per order
 * (C2, Q3). The driver's stop completion (`RoutesService`) is deliberately NOT gated.
 */
describe("OrdersService.changeStatus — B585 credit check at delivery", () => {
  const operator = { sub: "u-op", username: "op", role: "OPERATOR", tenantId: "t-1" } as never;
  const tenantAdmin = {
    sub: "u-ta",
    username: "ta",
    role: "TENANT_ADMIN",
    tenantId: "t-1",
  } as never;
  const driver = { sub: "u-dr", username: "dr", role: "DRIVER", tenantId: "t-1" } as never;
  const ORDER = {
    id: "ord-1",
    customerId: "cust-1",
    tenantId: "t-1",
    orderNumber: "ORD-1",
    status: "CONFIRMED",
    total: 50,
    routeRunId: null,
    routeRunStopId: null,
    customer: { businessName: "Acme" },
    lineItems: [],
  };
  const sent = (total: number) => ({
    total,
    status: "SENT",
    orderId: null,
    order: null,
    payments: [],
  });

  let service: OrdersService;
  let prisma: ReturnType<typeof createMockPrisma>;
  // The credit-exposure derivation reads the CUSTOMER's invoices (where.customerId). Mark Delivered's
  // own SA-687 remainder check also lists the ORDER's invoices (where.orderId), which is not a credit read.
  const creditExposureReads = () =>
    prisma.invoice.findMany.mock.calls.filter(
      ([args]: any[]) => args?.where?.customerId !== undefined,
    );
  let warn: jest.SpyInstance;

  const out = (user = operator, status = "OUT_FOR_DELIVERY") =>
    service.changeStatus("ord-1", { status: status as never }, user);
  /** limit 100; the customer already owes 60 on a sent invoice; this order is 50 => 110 (over). */
  const overLimit = () => {
    prisma.customer.findFirst.mockResolvedValue({ creditLimit: 100 });
    prisma.invoice.findMany.mockResolvedValue([sent(60)]);
    prisma.order.findMany.mockResolvedValue([]);
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    // A permissive stub: every method is a resolved jest.fn. `then` / symbols answer undefined, else
    // Nest would await the proxy as a thenable that never settles.
    const perm = () =>
      new Proxy(
        {},
        {
          get: (_t, k) =>
            k === "then" || typeof k === "symbol"
              ? undefined
              : jest.fn().mockResolvedValue(undefined),
        },
      );
    const module = await Test.createTestingModule({
      providers: [
        oversellReaderOffProvider,
        OrdersService,
        {
          provide: TenantContextService,
          useValue: { run: (_t: unknown, fn: () => unknown) => fn() },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: getQueueToken("invoices"), useValue: { add: jest.fn() } },
        { provide: RouteFlowGateway, useValue: perm() },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(0.1) } },
        { provide: InvoicesService, useValue: perm() },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: NotificationsService, useValue: perm() },
        { provide: InventoryService, useValue: perm() },
        { provide: SellingRestrictionsService, useValue: perm() },
        { provide: AuthorizationGuardService, useValue: perm() },
        { provide: PromotionsService, useValue: perm() },
        { provide: MessagingService, useValue: perm() },
        { provide: CreditNotesService, useValue: perm() },
        { provide: CommissionEngineService, useValue: perm() },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(true) } },
        { provide: RegulatedLedgerService, useValue: perm() },
      ],
    }).compile();
    service = module.get(OrdersService);
    prisma.order.findUnique.mockResolvedValue({ ...ORDER });
    prisma.order.update.mockResolvedValue({ ...ORDER, status: "OUT_FOR_DELIVERY" });
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  /**
   * W-1963 C1a: the delivery switch (`credit_limit.enforce_delivery`) is retired and a delivery is never held in v1, so the
   * delivery point never refuses whatever `credit.limitMode` holds. C2 adds the record a dispatch leaves under Watch and Block.
   */
  const setMode = (mode: "off" | "watch" | "block" | null) => {
    const policies = { resolve: jest.fn().mockResolvedValue(mode) };
    (service as any).policies = policies;
    return policies;
  };
  const handOver = (from = "CONFIRMED", user = operator) => {
    prisma.order.findUnique.mockResolvedValue({ ...ORDER, status: from });
    prisma.order.update.mockResolvedValue({ ...ORDER, status: "DELIVERED" });
    return out(user, "DELIVERED");
  };

  /** The audit rows the (stateful) mock keeps: the record's lock -> findFirst -> create runs against it. */
  const keepAudits = () => {
    const rows: Record<string, any>[] = [];
    prisma.auditLog.findFirst.mockImplementation(
      async ({ where }: any) =>
        rows.find(
          (r) =>
            r.entityId === where.entityId &&
            r.action === where.action &&
            r.meta.key === where.meta.equals,
        ) ?? null,
    );
    prisma.auditLog.create.mockImplementation(async ({ data }: any) => (rows.push(data), data));
    return rows;
  };
  /** The response the caller reads: run through the interceptor that merges the `credit` block. */
  const answered = <T>(run: () => Promise<T>) =>
    lastValueFrom(
      new CreditWatchInterceptor().intercept({} as never, { handle: () => from(run()) } as never),
    ) as Promise<T & { credit?: unknown }>;

  it.each([null, "off"] as const)(
    "mode %s: an over-limit order goes out (OUT_FOR_DELIVERY and a counter hand-over to DELIVERED): no exposure derivation, no row, no block",
    async (mode) => {
      setMode(mode);
      const rows = keepAudits();
      overLimit();
      const first = await answered(() => out());
      await expect(handOver()).resolves.toMatchObject({ status: "DELIVERED" });
      expect(first).toMatchObject({ status: "OUT_FOR_DELIVERY" });
      expect(first.credit).toBeUndefined();
      expect(creditExposureReads()).toHaveLength(0);
      expect(prisma.systemConfig.findFirst).not.toHaveBeenCalled(); // the old delivery switch is never read
      expect(prisma.order.update).toHaveBeenCalledTimes(2);
      expect(rows).toHaveLength(0);
    },
  );

  // W-1963 C2 (Q3): goods out are never held, and each delivery leaves a line and a record under Watch AND Block.
  // FLIPPED from C1a, which pinned "never held, no mode read, no exposure derivation, no warning line" for watch and block.
  it.each(["watch", "block"] as const)(
    "%s: dispatching an over-limit customer's order goes out and records one row",
    async (mode) => {
      const policies = setMode(mode);
      const rows = keepAudits();
      overLimit();
      const body = await answered(() => out());
      expect(body).toMatchObject({ status: "OUT_FOR_DELIVERY" });
      expect(body.credit).toEqual({ state: "over", limit: 100, counted: 110 });
      expect(policies.resolve).toHaveBeenCalled();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: AUDIT_ACTIONS.CREDIT_LIMIT_WATCH,
        entityType: "Order",
        entityId: "ord-1",
        meta: { site: "order.dispatch", customerId: "cust-1", limit: 100, counted: 110 },
      });
      // a counter hand-over of the same order is the same site: still one row
      await expect(handOver()).resolves.toMatchObject({ status: "DELIVERED" });
      expect(rows).toHaveLength(1);
    },
  );

  it("a driver's and a buyer's principal never see the figures of a dispatch record", async () => {
    setMode("watch");
    keepAudits();
    overLimit();
    const body = await answered(() => out(tenantAdmin));
    expect(body.credit).toEqual({ state: "over", limit: 100, counted: 110 }); // a tenant admin is office staff
  });

  // Restored (C1a deleted these with the old delivery switch): an order already out is not judged again.
  it.each([
    ["OUT_FOR_DELIVERY", "DELIVERED"],
    ["PARTIALLY_DELIVERED", "DELIVERED"],
  ] as const)(
    "re-dispatch: an order already %s going to %s is not judged again (no mode read, no exposure, no row)",
    async (from_, to) => {
      const policies = setMode("block");
      const rows = keepAudits();
      overLimit();
      prisma.order.findUnique.mockResolvedValue({ ...ORDER, status: from_ });
      prisma.order.update.mockResolvedValue({ ...ORDER, status: to });
      await expect(out(operator, to)).resolves.toMatchObject({ status: to });
      expect(policies.resolve).not.toHaveBeenCalled();
      expect(creditExposureReads()).toHaveLength(0);
      expect(rows).toHaveLength(0);
    },
  );

  it("a stored old delivery switch ('true') changes nothing: the order still goes out", async () => {
    prisma.systemConfig.findFirst.mockResolvedValue({ value: "true" });
    overLimit();
    await expect(out(tenantAdmin)).resolves.toMatchObject({ status: "OUT_FOR_DELIVERY" });
    expect(prisma.systemConfig.findFirst).not.toHaveBeenCalled();
  });

  it("a DRIVER still cannot reach a hand-over: refused by the role gate before anything is read", async () => {
    setMode("block");
    overLimit();
    await expect(handOver("CONFIRMED", driver)).rejects.toThrow(/Drivers can only confirm/);
    expect(prisma.order.update).not.toHaveBeenCalled();
  });

  // RoutesService may only OBSERVE credit (`observeRunCredit`, which never throws): any other credit
  // import, or a gate reached THROUGH the observation module, would enforce at a stop completion.
  it("the driver's route-stop completion is NOT gated: RoutesService only observes credit", () => {
    const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), "utf8");
    const routes = read("../routes/routes.service.ts");
    expect(routes).not.toMatch(/creditGate|assertCreditAtEnforcementPoint|credit_limit\.enforce/);
    const creditImports = [...routes.matchAll(/import\s*\{([^}]*)\}\s*from\s*"([^"]*)"/g)]
      .filter(([, names, from]) => /credit|exposure/i.test(`${names} ${from}`))
      .map(([, names]) => names.replace(/\s+/g, " ").trim());
    // W-2191: only reopenStop's revival of a REFUSED order is judged; a completion still only observes
    expect(creditImports).toEqual(["observeRunCredit", "reopenStopCredit"]);
    const code = read("../routes/run-credit-observation.ts").replace(
      /\/\*[\s\S]*?\*\/|\/\/.*/g,
      "",
    );
    expect(code).not.toMatch(
      /ConflictException|assertWithinCreditLimit|assertCreditAtEnforcementPoint|creditGate|\bthrow\b/,
    );
  });
});
