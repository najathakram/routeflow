/**
 * W-3418 (G4 "The stock file"), real Postgres, through the requests the import page sends: multipart `file` and `page`, first
 * `?dryRun=true` when the file is chosen, then the import. Each case also runs a plain import (no `page`, as an old page and
 * the API send it) on a twin product and pins today's figure for it.
 */
import { randomUUID } from "crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { InventoryImportResult } from "@routeflow/types";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { CustomersService } from "../customers/customers.service";
import { applyStockMovements } from "../inventory/stock-movements";
import { PrismaService } from "../prisma/prisma.service";
import { ProductsService } from "../products/products.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { ExternalRefService } from "./external-ref.service";
import { ImportController } from "./import.controller";
import { ImportService } from "./import.service";
import { NumberingService } from "./numbering.service";
import { ProductImportJobService } from "./product-import-job.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ZONE = "America/New_York";

/** What the page puts in `page`: when the file is chosen. */
const chosen = (saved: Date) => JSON.stringify({ clock: Date.now(), saved: saved.getTime() });

describeDb("W-3418 the stock file and the time it was saved (real Postgres)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let tenantId: string;
  let userId: string;
  let customerId: string;
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const slug = assertTestTenant(`qa-w3418-${RUN}`, "stock-file-time.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: "Acme" } })).id;
    await prisma.tenantConfig.create({ data: { tenantId, timezone: ZONE } });
    const user = (role: "TENANT_ADMIN" | "CUSTOMER") =>
      prisma.user.create({
        data: {
          email: `${role}-${RUN}@example.invalid`.toLowerCase(),
          username: `${role}_${RUN}`.toLowerCase(),
          role,
          tenantId,
        } as any,
      });
    userId = (await user("TENANT_ADMIN")).id;
    const buyer = await user("CUSTOMER");
    customerId = (
      await prisma.customer.create({
        data: { tenantId, userId: buyer.id, businessName: "Acme Shop", contactName: "A" },
      })
    ).id;
    const none = [CustomersService, ProductsService, SellingRestrictionsService];
    const module = await Test.createTestingModule({
      controllers: [ImportController],
      providers: [
        ImportService,
        NumberingService,
        ExternalRefService,
        { provide: PrismaService, useValue: prisma },
        { provide: VendorBillsService, useValue: {} },
        { provide: ProductImportJobService, useValue: {} },
        ...none.map((provide) => ({ provide, useValue: {} })),
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (c: any) => {
          c.switchToHttp().getRequest().user = { sub: userId, tenantId, role: "TENANT_ADMIN" };
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.use(
      (_req: unknown, _res: unknown, next: () => void) => void ctx.run(tenantId, next as any),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    const where = { where: { tenantId } };
    await prisma.invoice.deleteMany(where).catch(() => {});
    await prisma.stockMovement.deleteMany(where).catch(() => {});
    await prisma.order.deleteMany(where).catch(() => {});
    await prisma.auditLog.deleteMany(where).catch(() => {});
    await prisma.product.deleteMany(where).catch(() => {});
    await prisma.customer.deleteMany(where).catch(() => {});
    await prisma.user.deleteMany(where).catch(() => {});
    await prisma.tenantConfig.deleteMany(where).catch(() => {});
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    await prisma.$disconnect();
  });

  type Row = Parameters<typeof applyStockMovements>[2] extends infer R
    ? Extract<R, unknown[]>[number]
    : never;
  const move = (row: Row) =>
    prisma.$transaction((tx) => applyStockMovements(tx as never, tenantId, [row]));

  /** A product whose stock came in three days ago, like every other row through the one stock writer. */
  async function product(stock: number) {
    const sku = `W3418-${RUN}-${++seq}`;
    const { id } = await prisma.product.create({
      data: {
        tenantId,
        name: `Cherry ${seq}`,
        sku,
        unit: "unit",
        pricePerUnit: 5,
        currentStock: 0,
      },
    });
    const at = new Date(Date.now() - 3 * DAY);
    await move({
      productId: id,
      type: "PURCHASE",
      quantity: stock,
      createdAt: at,
      effectiveAt: at,
    });
    return { id, sku };
  }
  type P = Awaited<ReturnType<typeof product>>;

  /** A sale the way an order books it; `orderDate` is stored as the house stamp of the day. */
  async function sell(p: P, qty: number, invoiceNumber: string, day?: string) {
    const orderDate = day ? new Date(`${day}T00:00:00.000Z`) : undefined;
    const order = await prisma.order.create({ data: { tenantId, customerId, orderDate } });
    await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: order.id,
        invoiceNumber: `${invoiceNumber}-${seq}`,
        subtotal: 0,
        total: 0,
      },
    });
    await move({
      productId: p.id,
      type: "SALE",
      quantity: -qty,
      reference: `ORDER:${order.id}`,
      notes: "CREATE",
    });
    return `${invoiceNumber}-${seq}`;
  }
  const count = (p: P, target: number) =>
    move({
      productId: p.id,
      type: "ADJUSTMENT",
      target,
      reference: "PRODUCT_COUNT",
      notes: `mode=REPLACE counted=${target}`,
      reason: "DAMAGED", // a person picks the reason: it must not decide
    });

  const plainFile = (p: P, figure: number) => `SKU,Closing Stock\n${p.sku},${figure}\n`;
  async function send(csv: string, page?: string, query = ""): Promise<InventoryImportResult> {
    const req = request(app.getHttpServer())
      .post(`/import/inventory${query}`)
      .attach("file", Buffer.from(csv), "stock.csv");
    if (page !== undefined) req.field("page", page);
    const res = await req;
    expect({ status: res.status, message: res.body.message }).toEqual({ status: 200 });
    return res.body;
  }
  const check = (csv: string, saved: Date) => send(csv, chosen(saved), "?dryRun=true");
  const stockOf = async (p: P) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).currentStock);
  /** The second, plain import of every comparison: today's result, the file's figure. */
  async function plainGives(csv: string, p: P, figure: number) {
    const res = await send(csv);
    expect(res.rows[0]).not.toHaveProperty("file");
    expect(await stockOf(p)).toBe(figure);
  }
  const ago = (ms: number) => new Date(Date.now() - ms);
  const clockOf = (d: Date) =>
    d
      .toLocaleString("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" })
      .replace(/\u202f/g, " ");
  const dayIn = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: ZONE });

  describe("before Import", () => {
    it("both figures and the sales behind them; the check writes nothing", async () => {
      const p = await product(1000);
      const saved = ago(10 * MIN);
      const a = await sell(p, 10, "1040");
      const b = await sell(p, 5, "1041");
      const { rows } = await check(plainFile(p, 1000), saved);
      expect(rows[0]).toMatchObject({ fromPieces: 985, toPieces: 1000, status: "set" });
      expect(rows[0].file?.figure).toBe(985);
      const [says] = rows[0].file?.says ?? [];
      expect(says).toMatch(/^With the time: 985, 15 sold since /);
      expect(says).toContain(`${clockOf(saved)} on invoices ${a} and ${b}.`);
      expect(await stockOf(p)).toBe(985);
      await plainGives(plainFile(p, 1000), p, 1000);
    });

    it("a check without `page` (an old page, the API) answers exactly as before", async () => {
      const p = await product(50);
      await sell(p, 5, "1042");
      const res = await send(plainFile(p, 50), undefined, "?dryRun=true");
      expect(res.rows[0]).not.toHaveProperty("file");
      for (const junk of ["", "x", "{}", "[]", "null"]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await send(plainFile(p, 50), junk, "?dryRun=true")).toEqual(res);
      }
      await plainGives(plainFile(p, 50), p, 50);
    });

    it("a wrong clock on the computer doesn't shift the time", async () => {
      const p = await product(100);
      await sell(p, 5, "1043");
      const wrong = Date.now() - 400 * DAY;
      const page = JSON.stringify({ clock: wrong, saved: wrong - 10 * MIN });
      const { rows } = await send(plainFile(p, 90), page, "?dryRun=true");
      expect(rows[0].file?.figure).toBe(85);
    });

    it("sale dated yesterday, entered after the file: named, not taken off", async () => {
      const p = await product(1000);
      const no = await sell(p, 5, "1039", dayIn(ago(DAY)));
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0].file?.figure).toBe(1000);
      expect(rows[0].file?.says.join(" ")).toMatch(
        new RegExp(
          `Invoice ${no}, dated \\w+ \\d+, was entered after .+\\. Its 5 pieces aren't taken off again\\.`,
        ),
      );
    });

    it("order dated today, entered after the file: taken off and listed", async () => {
      const p = await product(1000);
      const no = await sell(p, 5, "1044", dayIn(new Date()));
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0].file?.figure).toBe(995);
      expect(rows[0].file?.says[0]).toContain(`5 sold since`);
      expect(rows[0].file?.says[0]).toContain(`on invoice ${no}.`);
    });

    it("receipt dated yesterday isn't added, and its bill is named", async () => {
      const p = await product(1000);
      await move({
        productId: p.id,
        type: "PURCHASE",
        quantity: 200,
        reference: "BILL-7",
        effectiveAt: ago(DAY),
      });
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0].file?.figure).toBe(1000);
      expect(rows[0].file?.says.join(" ")).toMatch(
        /BILL-7, dated \w+ \d+, was entered after .+ Its 200 pieces aren't added again\./,
      );
    });

    it("counted 880 after the file: the check says the count stays", async () => {
      const p = await product(1000);
      await count(p, 880);
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0].file?.figure).toBe(880);
      expect(rows[0].file?.says[0]).toMatch(/^Counted after .+: stock stays 880\.$/);
    });
  });
});
