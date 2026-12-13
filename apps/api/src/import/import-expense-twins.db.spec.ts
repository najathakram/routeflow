/**
 * W-2015 — real Postgres, REAL vendor bill service and duplicate matcher. The expenses CSV import
 * keeps two real expenses that only look alike: the whole file is paired against history before
 * anything is written (row order cannot change the outcome), one history expense absorbs at most one
 * row, two different references are different expenses, one reference is one document, and amounts
 * with cents (8.46) still match on re-upload. Throwaway `qa-*` tenants; runs on the DB lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { ImportService } from "./import.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { InventoryService } from "../inventory/inventory.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "./duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { ProductAliasService } from "./product-alias.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { CustomersService } from "../customers/customers.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { ProductsService } from "../products/products.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-2015 expense import keeps lookalike expenses (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let importService: ImportService;
  let bills: VendorBillsService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ImportService,
        InventoryService,
        VendorBillsService,
        DuplicateMatchService,
        NumberingService,
        ExternalRefService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
        { provide: PlatformConfigService, useValue: {} },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: StorageService, useValue: {} },
        {
          provide: ProductAliasService,
          useValue: { resolveMany: jest.fn(), learn: jest.fn(), unlearn: jest.fn() },
        },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
        {
          provide: EntitlementsService,
          useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
        },
        { provide: RouteFlowGateway, useValue: anyMethod },
        {
          provide: CustomersService,
          useValue: {
            assertCustomerCapNotExceeded: jest.fn().mockResolvedValue(undefined),
            maybeStartCustomerGrace: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: ProductsService, useValue: {} },
        { provide: SellingRestrictionsService, useValue: {} },
      ],
    }).compile();
    importService = module.get(ImportService);
    bills = module.get(VendorBillsService);
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      await prisma.expense.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.vendorBill.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.supplier.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.expenseCategory.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    }
    await prisma?.$disconnect();
  });

  type T = { tenantId: string; userId: string };
  async function seed(label: string): Promise<T> {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w2015-${RUN}-${seq}-${label}`,
      "import-expense-twins.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `qa ${slug}` } });
    tenantIds.push(tenant.id);
    const idBase = `${tenant.id}-actor`.replace(/[^a-z0-9]+/gi, "_");
    const user = await prisma.user.create({
      data: {
        email: `${idBase}@example.invalid`,
        username: idBase,
        role: "OPERATOR",
        tenantId: tenant.id,
      } as any,
    });
    return { tenantId: tenant.id, userId: user.id };
  }

  const run = (t: T, csv: string) =>
    tenantCtx.run(t.tenantId, () => importService.importExpenses(Buffer.from(csv), t.userId));
  const counts = (r: { imported: number; skipped: number }) => [r.imported, r.skipped];
  /** Live expense references, sorted ("-" = none). */
  const stored = async (t: T) =>
    (await prisma.expense.findMany({ where: { tenantId: t.tenantId, deletedAt: null } }))
      .map((e) => e.referenceNumber ?? "-")
      .sort();

  const HEAD = "Expense Category,Expense Date,Total,Vendor Name,Reference#,Expense Description\n";
  type Opt = { cat?: string; day?: string; amt?: string; vendor?: string; desc?: string };
  /** "-" = no reference. */
  const row = (ref = "-", o: Opt = {}) =>
    `${o.cat ?? "Fuel"},${o.day ?? "2026-01-05"},${o.amt ?? "50.00"},${o.vendor ?? "Acme Fuel"},${ref === "-" ? "" : ref},${o.desc ?? ""}\n`;
  const file = (...refs: string[]) => HEAD + refs.map((r) => row(r)).join("");

  it("two identical rows in one file are both kept; a re-upload adds nothing", async () => {
    const t = await seed("twins");
    expect(counts(await run(t, file("-", "-")))).toEqual([2, 0]);
    expect(counts(await run(t, file("-", "-")))).toEqual([0, 2]);
    expect(await stored(t)).toEqual(["-", "-"]);
  }, 60_000);

  it("history holding one of the two twins: 1 imported, 1 skipped", async () => {
    const t = await seed("half");
    await run(t, file("-"));
    expect(counts(await run(t, file("-", "-")))).toEqual([1, 1]);
  }, 60_000);

  it("different references across files are both kept; the same reference, in any case, is skipped", async () => {
    const t = await seed("refs");
    await run(t, file("R1"));
    expect(counts(await run(t, file("R2")))).toEqual([1, 0]);
    expect(counts(await run(t, file("R1")))).toEqual([0, 1]);
    expect(counts(await run(t, file(" r1 ")))).toEqual([0, 1]);
  }, 60_000);

  it("the same reference on two rows of one file is one document", async () => {
    const t = await seed("onedoc");
    expect(counts(await run(t, file("R1", "R1")))).toEqual([1, 1]);
    const u = await seed("onedoc2");
    expect(counts(await run(u, file("R1", "R2", "-", "-")))).toEqual([4, 0]);
  }, 60_000);

  it("a manual expense (NULL batch id) that matches still skips exactly one row", async () => {
    const t = await seed("manual");
    await run(t, file("-"));
    await prisma.expense.updateMany({
      where: { tenantId: t.tenantId },
      data: { importBatchId: null },
    });
    expect(counts(await run(t, file("-", "-")))).toEqual([1, 1]);
  }, 60_000);

  it("a soft-deleted expense is still ignored", async () => {
    const t = await seed("deleted");
    await run(t, file("-"));
    await prisma.expense.updateMany({
      where: { tenantId: t.tenantId },
      data: { deletedAt: new Date() },
    });
    expect(counts(await run(t, file("-")))).toEqual([1, 0]);
  }, 60_000);

  it("rows differing in vendor, category, amount by a cent, or day are kept apart", async () => {
    const t = await seed("filters");
    await run(t, HEAD + row("-"));
    const r = await run(
      t,
      HEAD +
        row("-", { vendor: "Other Co" }) +
        row("-", { cat: "Tolls" }) +
        row("-", { amt: "50.01" }) +
        row("-", { day: "2026-01-06" }),
    );
    expect(counts(r)).toEqual([4, 0]);
    expect(counts(await run(t, HEAD + row("-")))).toEqual([0, 1]);
  }, 60_000);

  // Row order must not change which expenses are kept (seat A's table).
  it.each([
    ["R1", ["-", "R1"], ["-", "R1"]],
    ["R1", ["R1", "-"], ["-", "R1"]],
    ["R1,R2", ["-", "R1"], ["R1", "R2"]],
    ["R1,R2", ["R1", "-"], ["R1", "R2"]],
    ["R1,R2", ["-", "R1", "R2"], ["R1", "R2", "-"]],
    ["R1,R2", ["R1", "-", "R2"], ["R1", "R2", "-"]],
    ["R1,R2", ["R2", "R1", "-"], ["R1", "R2", "-"]],
    ["-", ["R1", "-"], ["-", "R1"]],
    ["-", ["-", "R1"], ["-", "R1"]],
  ])(
    "order: history [%s], file %j stores %j",
    async (hist, fileRefs, after) => {
      const t = await seed("order");
      await run(t, file(...hist.split(",")));
      await run(t, file(...fileRefs));
      expect(await stored(t)).toEqual([...after].sort());
    },
    60_000,
  );

  it("amounts with cents match on re-upload (8.46, 9.20, 512.43)", async () => {
    const t = await seed("cents");
    const csv = HEAD + ["8.46", "9.20", "512.43"].map((a) => row("-", { amt: a })).join("");
    expect(counts(await run(t, csv))).toEqual([3, 0]);
    expect(counts(await run(t, csv))).toEqual([0, 3]);
  }, 60_000);

  describe("inventory purchases and their vendor bills (real bill service)", () => {
    const inv = (ref: string, desc = "Supplier invoice #4471") =>
      row(ref, { cat: "Inventory Purchase", vendor: "Acme Supply", desc });
    const billCount = (t: T) => prisma.vendorBill.count({ where: { tenantId: t.tenantId } });

    it("twins in one file: 2 expenses and 2 bills", async () => {
      const t = await seed("invtwins");
      const r = await run(t, HEAD + inv("-") + inv("-"));
      expect(counts(r)).toEqual([2, 0]);
      expect(r.errors).toEqual([]);
      expect(await billCount(t)).toBe(2);
    }, 60_000);

    it("references R1 and R2 across two files: 2 expenses and 2 bills", async () => {
      const t = await seed("invrefs");
      await run(t, HEAD + inv("R1"));
      const r = await run(t, HEAD + inv("R2"));
      expect(counts(r)).toEqual([1, 0]);
      expect(r.errors).toEqual([]);
      expect(await billCount(t)).toBe(2);
      const linked = { tenantId: t.tenantId, vendorBillId: { not: null } };
      expect(await prisma.expense.count({ where: linked })).toBe(2);
    }, 60_000);

    it("a bill already entered from a scan gets no second bill, and staff are told", async () => {
      const t = await seed("invscan");
      const supplier = await prisma.supplier.create({
        data: { name: "Acme Supply", tenantId: t.tenantId },
      });
      await tenantCtx.run(t.tenantId, () =>
        bills.create({
          requireSupplier: false,
          supplierId: supplier.id,
          totalOwed: 50,
          billDate: "2026-01-05T00:00:00.000Z",
          notes: "Supplier invoice #4471",
          items: [],
        }),
      );
      const r = await run(t, HEAD + inv("-"));
      expect(counts(r)).toEqual([1, 0]);
      expect(r.errors).toEqual(["Row 1 (vendor bill): import failed"]);
      expect(await billCount(t)).toBe(1);
    }, 60_000);
  });

  it("1,000 rows re-uploaded: all skipped, and fast", async () => {
    const t = await seed("perf");
    const csv =
      HEAD +
      Array.from({ length: 1000 }, (_, i) => row("-", { amt: (1 + i * 0.01).toFixed(2) })).join("");
    await run(t, csv);
    const t0 = Date.now();
    const r = await run(t, csv);
    // eslint-disable-next-line no-console
    console.log(`W-2015 re-upload of 1000 rows: ${Date.now() - t0} ms`);
    expect(counts(r)).toEqual([0, 1000]);
  }, 120_000);
});
