/**
 * W-1504 PR-7a-2 (R13; T32), real Postgres over HTTP: History and Activity behind the real `RolesGuard` and the
 * handler's enforced read access. Only the JWT check is replaced (the token's claims come from test headers). The
 * global permissions mode is shadow, so the FINANCE refusal below can only come from the handler's own check.
 * Throwaway `qa-audit-*` tenants (`assertTestTenant` via the payment seeder). DB lane.
 */
import request from "supertest";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { createPaymentSeeder } from "../common/testing/payment-db-harness";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { writeAuditEvent } from "./audit-event";
import { AuditController } from "./audit.controller";

const FILE = "audit.controller.db.spec.ts";

describeDb("audit routes (real Postgres, real RolesGuard)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let seed: ReturnType<typeof createPaymentSeeder>;
  let tenantId: string;
  let invoiceId: string;
  let productId: string;
  const staff: Record<
    | "admin"
    | "opFinanceOff"
    | "opFinanceOn"
    | "opNoCost"
    | "opNoPrices"
    | "opNoCustomers"
    | "buyer",
    string
  > = {} as never;

  beforeAll(async () => {
    requireLocalDatabaseUrl(); // refuses a target that is not provably local, before any connection
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "auditr", FILE);
    tenantId = await seed.tenant("routes");
    invoiceId = await seed.invoice(tenantId, await seed.customer(tenantId), 40);
    const user = async (k: keyof typeof staff, role: string, denied: string[] = []) => {
      const u = await prisma.user.create({
        data: {
          email: `${k}-${tenantId.slice(0, 8)}@example.invalid`,
          username: `acme-${k}-${tenantId.slice(0, 8)}`,
          role,
          tenantId,
          deniedPermissionGroups: denied,
        } as never,
      });
      staff[k] = (u as { id: string }).id;
    };
    await user("admin", "TENANT_ADMIN");
    await user("opFinanceOff", "OPERATOR", ["FINANCE"]);
    await user("opFinanceOn", "OPERATOR", ["BAD_DEBT"]);
    await user("opNoCost", "OPERATOR", ["PRICING"]);
    await user("opNoPrices", "OPERATOR", ["CATALOG", "FINANCE"]);
    await user("opNoCustomers", "OPERATOR", ["CUSTOMERS"]);
    await user("buyer", "CUSTOMER");
    productId = (
      await prisma.product.create({
        data: {
          tenantId,
          name: `acme-cost-${tenantId.slice(0, 8)}`,
          unit: "each",
          pricePerUnit: 1,
        },
      })
    ).id;
    // AuditTx refuses the global client: the row goes through a transaction, as the writers do.
    await prisma.$transaction((tx) =>
      writeAuditEvent(tx, {
        tenantId,
        action: "invoice.voided",
        entity: { type: "invoice", id: invoiceId },
        actor: { userId: staff.admin, impersonatedBy: null, via: "STAFF" },
        before: { status: "SENT" },
        after: { status: "VOID" },
        refs: [],
      }),
    );
    await prisma.$transaction((tx) =>
      writeAuditEvent(tx, {
        tenantId,
        action: "product.cost-changed",
        entity: { type: "Product", id: productId },
        actor: { userId: staff.admin, impersonatedBy: null, via: "STAFF" },
        before: { standardCost: 3 },
        after: { standardCost: 5 },
        refs: [],
      }),
    );

    const moduleRef = await Test.createTestingModule({
      controllers: [AuditController],
      providers: [
        { provide: PrismaService, useValue: prisma },
        TenantContextService,
        OperatorPermissionsService,
        RolesGuard,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          const role = req.headers["x-test-role"];
          if (!role) return false; // no token
          req.user = { sub: req.headers["x-test-sub"], tenantId, role };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await listenOnLoopback(app);
  });

  afterAll(async () => {
    await app?.close();
    if (seed?.tenantIds.length) {
      const t = { in: seed.tenantIds };
      await prisma.auditLog.deleteMany({ where: { tenantId: t } });
      await prisma.invoice.deleteMany({ where: { tenantId: t } });
      await prisma.product.deleteMany({ where: { tenantId: t } });
      await prisma.customer.deleteMany({ where: { tenantId: t } });
      await prisma.user.deleteMany({ where: { tenantId: t } });
      await prisma.tenant.deleteMany({ where: { id: t } });
    }
    await prisma?.$disconnect();
  });

  const get = (path: string, who?: keyof typeof staff, role?: string) => {
    const r = request(app.getHttpServer()).get(path);
    return who ? r.set("x-test-role", role!).set("x-test-sub", staff[who]) : r;
  };
  const history = () => `/audit/history?entityType=invoice&entityId=${invoiceId}`;

  it("a tenant admin reads the invoice's history, with the actor's name", async () => {
    const res = await get(history(), "admin", "TENANT_ADMIN");
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(1);
    expect(res.body.entries[0]).toMatchObject({
      label: "Invoice voided",
      actor: { id: staff.admin },
    });
  });

  it("an operator with FINANCE on reads it", async () => {
    expect((await get(history(), "opFinanceOn", "OPERATOR")).status).toBe(200);
  });

  it("T32: an operator with FINANCE off gets 403 (enforced although the guard is in shadow)", async () => {
    const res = await get(history(), "opFinanceOff", "OPERATOR");
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "PERMISSION_DENIED", groups: ["FINANCE"] });
  });

  it("W-2963: an operator with FINANCE off reads no payment or email line", async () => {
    const { id } = await prisma.auditLog.create({
      data: {
        tenantId,
        userId: staff.admin,
        action: "invoice.emailed",
        entityType: "invoice",
        entityId: invoiceId,
        meta: { to: "buyer@acme.invalid", fp: null },
        createdAt: new Date(Date.now() - 60_000),
      },
    });
    try {
      for (const path of [history(), "/audit/history?entityType=payment&entityId=any"]) {
        const res = await get(path, "opFinanceOff", "OPERATOR");
        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain("buyer@acme.invalid");
      }
    } finally {
      await prisma.auditLog.delete({ where: { id } }); // the tenant is shared with the cases below
    }
  });

  it("W-3030: whoever opens customers reads the tier line there, and no price line", async () => {
    const customerId = "c-tier";
    const refs = [{ type: "Customer", id: customerId }];
    await prisma.$transaction((tx) =>
      writeAuditEvent(tx, {
        tenantId,
        action: "customer.price-tier-changed",
        entity: refs[0],
        actor: { userId: staff.admin, impersonatedBy: null, via: "STAFF" },
        before: { pricingTier: 1 },
        after: { pricingTier: 3 },
        refs,
      }),
    );
    const tier = `/audit/history?entityType=Customer&entityId=${customerId}`;
    try {
      const res = await get(tier, "opNoPrices", "OPERATOR");
      expect(res.status).toBe(200);
      expect(res.body.entries).toMatchObject([
        { label: "Price tier changed", before: { pricingTier: 1 }, after: { pricingTier: 3 } },
      ]);
      const prices = `/audit/history?entityType=Product&entityId=${productId}`;
      expect((await get(prices, "opNoPrices", "OPERATOR")).status).toBe(403);
      expect((await get("/audit/activity", "opNoPrices", "OPERATOR")).status).toBe(403);
      expect((await get(tier, "opNoCustomers", "OPERATOR")).status).toBe(403);
    } finally {
      await prisma.auditLog.deleteMany({ where: { tenantId, entityId: customerId } });
    }
  });

  it("T32: an operator asking for /audit/activity gets 403; the tenant admin gets 200", async () => {
    expect((await get("/audit/activity", "opFinanceOn", "OPERATOR")).status).toBe(403);
    const res = await get("/audit/activity", "admin", "TENANT_ADMIN");
    expect(res.status).toBe(200);
    // Newest first: the cost change was written after the void.
    expect(res.body.entries.map((e: { action: string }) => e.action)).toEqual([
      "product.cost-changed",
      "invoice.voided",
    ]);
  });

  it("SA-Q7: an activity range wider than 30 days is a 400 AUDIT_RANGE_TOO_WIDE; 30 days is read", async () => {
    const to = new Date();
    const back = (days: number) => new Date(to.getTime() - days * 86_400_000).toISOString();
    const wide = await get(
      `/audit/activity?from=${back(60)}&to=${to.toISOString()}`,
      "admin",
      "TENANT_ADMIN",
    );
    expect(wide.status).toBe(400);
    expect(wide.body).toMatchObject({ code: "AUDIT_RANGE_TOO_WIDE" });
    const ok = await get(
      `/audit/activity?from=${back(30)}&to=${to.toISOString()}`,
      "admin",
      "TENANT_ADMIN",
    );
    expect(ok.status).toBe(200);
  });

  it("R13: a cost-change row reaches only a caller who may see cost", async () => {
    const path = `/audit/history?entityType=Product&entityId=${productId}`;
    const actions = (r: { body: { entries: { action: string }[] } }) =>
      r.body.entries.map((e) => e.action);
    const admin = await get(path, "admin", "TENANT_ADMIN");
    expect(admin.status).toBe(200);
    expect(actions(admin)).toContain("product.cost-changed");
    const opWithPricing = await get(path, "opFinanceOn", "OPERATOR");
    expect(opWithPricing.status).toBe(200);
    expect(actions(opWithPricing)).toContain("product.cost-changed");
    const opNoCost = await get(path, "opNoCost", "OPERATOR");
    expect(opNoCost.status).toBe(200);
    expect(actions(opNoCost)).not.toContain("product.cost-changed");
    expect(JSON.stringify(opNoCost.body)).not.toMatch(/standardCost/);
  });

  it("T33a: a pre-v1 pack-size row shows cost figures, so it reaches only a caller who may see cost", async () => {
    // Written as the pre-v1 writer stored it (no envelope `v`); the legacy adapter maps its cost keys (COST area).
    await prisma.auditLog.create({
      data: {
        tenantId,
        userId: staff.admin,
        action: "product.pack_introduced",
        entityType: "Product",
        entityId: productId,
        meta: { from: null, to: 12, stockBefore: 24, stockAfter: 2, costBefore: 1, costAfter: 12 },
      },
    });
    const path = `/audit/history?entityType=Product&entityId=${productId}`;
    const packRow = (r: { body: { entries: { action: string }[] } }) =>
      r.body.entries.find((e) => e.action === "product.pack_introduced");

    const opNoCost = await get(path, "opNoCost", "OPERATOR");
    expect(opNoCost.status).toBe(200);
    expect(packRow(opNoCost)).toBeUndefined();

    const admin = await get(path, "admin", "TENANT_ADMIN");
    expect(admin.status).toBe(200);
    expect(packRow(admin)).toMatchObject({
      label: "Pack size introduced",
      area: "COST",
      before: { packSize: null, stock: 24, cost: 1 },
      after: { packSize: 12, stock: 2, cost: 12 },
    });
  });

  it("T32: a buyer token is refused on both routes; no token is refused", async () => {
    expect((await get(history(), "buyer", "CUSTOMER")).status).toBe(403);
    expect((await get("/audit/activity", "buyer", "CUSTOMER")).status).toBe(403);
    expect((await get(history())).status).toBe(403);
  });

  it("an operator never reads people history; an unknown entity type is a 400", async () => {
    expect(
      (
        await get(
          `/audit/history?entityType=User&entityId=${staff.admin}`,
          "opFinanceOn",
          "OPERATOR",
        )
      ).status,
    ).toBe(403);
    expect(
      (await get(`/audit/history?entityType=Order&entityId=x`, "admin", "TENANT_ADMIN")).status,
    ).toBe(400);
  });
});
