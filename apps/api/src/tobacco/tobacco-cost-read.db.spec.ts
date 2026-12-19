/**
 * W-2234 PR1, real Postgres over HTTP: the global CostReadInterceptor, registered as APP_INTERCEPTOR the way
 * `app.module.ts` registers it, on the REAL TobaccoController and services. Every unit spec calls the interceptor
 * with hand-written bodies; this one proves the redactors cover what the services actually emit, so a field
 * added later to a body cannot leak. The deny list comes from the real OperatorPermissionsService and the user's
 * `deniedPermissionGroups` row. Only the JWT check (token claims come from test headers) and the add-on gate (billing,
 * not under test) are replaced. Own `qa-` tenant, cleaned up after. DB lane.
 */
import { randomUUID } from "crypto";
import request from "supertest";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { AuditService } from "../audit/audit.service";
import { AddonGuard } from "../billing/addon.guard";
import { CostReadInterceptor } from "../common/cost-read.interceptor";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { TenantInterceptor } from "../tenant/tenant.interceptor";
import { TobaccoController } from "./tobacco.controller";
import { TobaccoReportService } from "./tobacco-report.service";
import { TobaccoService } from "./tobacco.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const SENTINEL = "7.7731"; // cost, averageCost, a purchase's unitCost and a report row's values
const VALUE = "7.77"; // the same cost as the money rounding writes it (stock and purchase value, report totals)
// A whole number token only: an ISO timestamp's "07.777Z" must not read as a leaked 7.77.
const hasValue = (text: string) => /(?<![\d.])7\.77(?!\d)/.test(text);

const ROUTES = [
  "/tobacco/overview",
  "/tobacco/inventory",
  "/tobacco/purchases",
  "/tobacco/monthly",
  "/tobacco/reports",
] as const;

describeDb("tobacco reads behind the real CostReadInterceptor (real Postgres)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let seedDb: PrismaClient;
  let pool: Pool;
  let tenantId = "";
  let reportId = "";
  const who: Record<"admin" | "hidden", string> = {} as never;

  beforeAll(async () => {
    const url = requireLocalDatabaseUrl(); // refuses a target that is not provably local, before any connection
    pool = new Pool({ connectionString: url });
    seedDb = new PrismaClient({ adapter: new PrismaPg(pool) });
    const slug = assertTestTenant(`qa-tobcost-${RUN}`, "tobacco-cost-read.db.spec.ts");
    tenantId = (await seedDb.tenant.create({ data: { slug, name: `tobcost ${slug}` } })).id;
    const user = async (
      k: keyof typeof who,
      role: "TENANT_ADMIN" | "OPERATOR",
      denied: string[],
    ) => {
      who[k] = (
        await seedDb.user.create({
          data: {
            email: `${k}-${RUN}@example.invalid`,
            username: `acme-${k}-${RUN}`,
            role,
            tenantId,
            deniedPermissionGroups: denied,
          } as never,
        })
      ).id;
    };
    await user("admin", "TENANT_ADMIN", []);
    await user("hidden", "OPERATOR", ["PRICING"]);
    const product = await seedDb.product.create({
      data: {
        tenantId,
        name: `acme-tobacco-${RUN}`,
        unit: "each",
        pricePerUnit: 1,
        isTobacco: true,
        currentStock: 1,
        averageCost: SENTINEL,
      } as never,
    });
    await seedDb.stockMovement.create({
      data: {
        tenantId,
        productId: product.id,
        type: "PURCHASE",
        quantity: 1,
        unitCost: SENTINEL,
        effectiveAt: new Date(Date.now() - 60_000),
      } as never,
    });
    reportId = (
      await seedDb.tobaccoReport.create({
        data: {
          tenantId,
          periodYear: 2026,
          periodMonth: 11,
          periodStart: new Date("2026-11-01T00:00:00.000Z"),
          periodEnd: new Date("2026-11-30T23:59:59.999Z"),
          totalPurchaseValue: VALUE,
          endingStockValue: VALUE,
          rows: [{ name: "acme", purchaseValue: 7.7731, endingStockValue: 7.7731 }],
        } as never,
      })
    ).id;

    // The app's own client shares the tenant context the TenantInterceptor fills, as in app.module.
    const ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      controllers: [TobaccoController],
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: TenantContextService, useValue: ctx },
        OperatorPermissionsService,
        RolesGuard,
        TobaccoService,
        TobaccoReportService,
        // Not read by the routes under test.
        { provide: SystemConfigService, useValue: {} },
        { provide: AuditService, useValue: {} },
        { provide: StorageService, useValue: {} },
        { provide: APP_INTERCEPTOR, useClass: TenantInterceptor },
        { provide: APP_INTERCEPTOR, useClass: CostReadInterceptor },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (c: any) => {
          const req = c.switchToHttp().getRequest();
          const role = req.headers["x-test-role"];
          if (!role) return false;
          req.user = { sub: req.headers["x-test-sub"], tenantId, role };
          return true;
        },
      })
      .overrideGuard(AddonGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await listenOnLoopback(app);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    if (tenantId) {
      await seedDb.stockMovement.deleteMany({ where: { tenantId } });
      await seedDb.tobaccoReport.deleteMany({ where: { tenantId } });
      await seedDb.product.deleteMany({ where: { tenantId } });
      await seedDb.user.deleteMany({ where: { tenantId } });
      await seedDb.tenant.deleteMany({ where: { id: tenantId } });
    }
    await seedDb?.$disconnect();
    await pool?.end();
  });

  const read = (path: string, k: keyof typeof who, role: string, method: "get" | "post" = "get") =>
    request(app.getHttpServer())[method](path).set("x-test-role", role).set("x-test-sub", who[k]);

  it("sentinel cost 7.7731 never appears in any tobacco or report-route body for a hidden caller", async () => {
    for (const path of ROUTES) {
      const res = await read(path, "hidden", "OPERATOR");
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      const text = JSON.stringify(res.body);
      expect({ path, leaked: text.includes(SENTINEL) || hasValue(text) }).toEqual({
        path,
        leaked: false,
      });
    }
    // The three file routes refuse outright, with no value in the refusal.
    const refused = [
      await read(`/tobacco/reports/${reportId}/csv`, "hidden", "OPERATOR"),
      await read(`/tobacco/reports/${reportId}/pdf`, "hidden", "OPERATOR"),
      await read("/tobacco/reports/generate", "hidden", "OPERATOR", "post").send({
        year: 2026,
        month: 11,
      }),
    ];
    for (const res of refused) {
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
    }
  });

  it("the admin sees 7.7731 on the same routes", async () => {
    const seen: Record<string, string> = {};
    for (const path of ROUTES) {
      const res = await read(path, "admin", "TENANT_ADMIN");
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      seen[path] = JSON.stringify(res.body);
    }
    // Rows keep the raw cost: inventory averageCost, purchase unitCost, the report row's values.
    for (const path of ["/tobacco/inventory", "/tobacco/purchases", "/tobacco/reports"]) {
      expect({ path, sees: seen[path].includes(SENTINEL) }).toEqual({ path, sees: true });
    }
    // Totals are rounded to cents: overview and monthly carry 7.77.
    for (const path of ["/tobacco/overview", "/tobacco/monthly"]) {
      expect({ path, sees: hasValue(seen[path]) }).toEqual({ path, sees: true });
    }
  });
});
