/**
 * W-2005 PR-1 tests 12 to 15: the payables reader on real Postgres (CI only: no Docker on the laptop lane).
 * Fixture M (decision record): the business day is 2026-12-12 (America/Chicago). Throwaway `qa-ap-*` tenants.
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). Harness mirrors vendor-bills.move-to-credit.db.spec.ts.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "../inventory/inventory.service";
import { VendorBillsService } from "./vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { ProductAliasService } from "../import/product-alias.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { readPayables } from "./payables-reader";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
const NOW = new Date("2026-12-12T20:00:00Z");
const ZONE = "America/Chicago";
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

const A = (o: object) => ({
  current: 0,
  b1: 0,
  b2: 0,
  b3: 0,
  b4: 0,
  noDueDate: 0,
  owed: 0,
  late: 0,
  draft: 0,
  fromExpenses: 0,
  overpaid: 0,
  unusedCredit: 0,
  ...o,
});
const EXPECTED_ROWS = [
  [
    "Bolt Wholesale",
    A({ b1: 10.2, b2: 10.35, b3: 33.45, b4: 250.05, owed: 304.05, late: 304.05, overpaid: 12 }),
  ],
  [
    "Acme Supply",
    A({
      current: 160,
      b1: 300,
      noDueDate: 60.1,
      owed: 520.1,
      late: 300,
      draft: 50,
      fromExpenses: 4000,
      unusedCredit: 20,
    }),
  ],
  [null, A({ noDueDate: 75, owed: 75, draft: 75 })],
  ["Cargo Foods", A({ unusedCredit: 45 })],
] as const;
const EXPECTED_TOTALS = A({
  current: 160,
  b1: 310.2,
  b2: 10.35,
  b3: 33.45,
  b4: 250.05,
  noDueDate: 135.1,
  owed: 899.15,
  late: 604.05,
  draft: 125,
  fromExpenses: 4000,
  overpaid: 12,
  unusedCredit: 65,
});

describeDb("Payables reader — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let bills: VendorBillsService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VendorBillsService,
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        { provide: StockAlertService, useValue: { fireForProducts: jest.fn() } },
        {
          provide: PlatformConfigService,
          useValue: {
            prepareAiCall: jest.fn(),
            requireAiTenant: jest.fn(),
            recordAiUsage: jest.fn(),
          },
        },
        { provide: SystemConfigService, useValue: { get: jest.fn(), getAll: jest.fn() } },
        { provide: DuplicateMatchService, useValue: { normalizeNumber: (s: string) => s } },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        {
          provide: ProductAliasService,
          useValue: { resolveMany: jest.fn(), learn: jest.fn(), unlearn: jest.fn() },
        },
      ],
    }).compile();
    bills = module.get(VendorBillsService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        const vb = await prisma.vendorBill.findMany({ where: { tenantId }, select: { id: true } });
        await prisma.expense.deleteMany({ where: { tenantId } });
        await prisma.billPayment.deleteMany({
          where: { vendorBillId: { in: vb.map((b) => b.id) } },
        });
        await prisma.vendorBill.deleteMany({ where: { tenantId } });
        await prisma.supplierCredit.deleteMany({ where: { tenantId } });
        await prisma.supplier.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`payables cleanup failed for tenant ${tenantId}:`, e);
      });
    }
    await prisma?.$disconnect();
  });

  async function tenant(label: string) {
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-ap-${RUN_SUFFIX}-${tenantSeq}-${label}`, "payables-reader");
    const t = await prisma.tenant.create({ data: { slug, name: `Payables ${slug}` } });
    createdTenantIds.push(t.id);
    return t.id;
  }

  /** One bill. `rows` are the payment rows; `column` is the stored totalPaid (right unless a test says otherwise). */
  async function addBill(
    tenantId: string,
    n: string,
    supplierId: string | null,
    status: "DRAFT" | "RECEIVED" | "PARTIAL" | "PAID" | "VOID",
    due: string | null,
    total: number,
    rows: Array<{ amount: number; creditId?: string }> = [],
    column?: number,
  ) {
    const bill = await prisma.vendorBill.create({
      data: {
        billNumber: n,
        supplierId,
        status,
        totalOwed: total,
        totalPaid: column ?? rows.reduce((s, r) => s + r.amount, 0),
        dueDate: due ? day(due) : null,
        billDate: day("2026-08-01"),
        tenantId,
      },
    });
    for (const r of rows)
      await prisma.billPayment.create({
        data: {
          vendorBillId: bill.id,
          amount: r.amount,
          method: "CASH",
          paidAt: day("2026-11-01"),
          supplierCreditId: r.creditId ?? null,
          tenantId,
        },
      });
    return bill.id;
  }

  /** Fixture M. B5's stored column says 11.00 while its rows say 40.00. */
  async function seedM(label: string) {
    const tenantId = await tenant(label);
    const sup = async (name: string) =>
      (await prisma.supplier.create({ data: { name, tenantId } })).id;
    const [acme, bolt, cargo] = [
      await sup("Acme Supply"),
      await sup("Bolt Wholesale"),
      await sup("Cargo Foods"),
    ];
    const acmeCredit = await prisma.supplierCredit.create({
      data: { supplierId: acme, amount: 50, balance: 20, method: "CASH", tenantId },
    });
    await prisma.supplierCredit.create({
      data: { supplierId: cargo, amount: 45, balance: 45, method: "CASH", tenantId },
    });
    await addBill(tenantId, "B1", acme, "RECEIVED", "2026-12-20", 110);
    await addBill(tenantId, "B2", acme, "PARTIAL", "2026-12-02", 500, [{ amount: 200 }]);
    await addBill(tenantId, "B3", acme, "DRAFT", "2026-12-12", 80, [
      { amount: 30, creditId: acmeCredit.id },
    ]);
    await addBill(tenantId, "B4", acme, "RECEIVED", null, 60.1);
    await addBill(tenantId, "B5", acme, "PAID", "2026-08-01", 40, [{ amount: 40 }], 11);
    await addBill(tenantId, "B6", acme, "VOID", "2026-08-01", 999);
    const b12 = await addBill(tenantId, "B12", acme, "DRAFT", null, 4000);
    const expense = await prisma.expense.create({
      data: {
        amount: 4000,
        date: day("2026-12-01"),
        vendorBillId: b12,
        supplierId: acme,
        tenantId,
      },
    });
    await addBill(tenantId, "B7", bolt, "RECEIVED", "2026-09-12", 250.05);
    await addBill(tenantId, "B8", bolt, "PAID", "2026-10-01", 95, [{ amount: 107 }]);
    await addBill(tenantId, "B10", bolt, "RECEIVED", "2026-11-12", 10.2);
    await addBill(tenantId, "B11", bolt, "RECEIVED", "2026-11-11", 10.35);
    await addBill(tenantId, "B13", bolt, "RECEIVED", "2026-09-13", 33.45);
    await addBill(tenantId, "B9", null, "DRAFT", null, 75);
    return { tenantId, acme, bolt, cargo, expenseId: expense.id };
  }

  const read = (tenantId: string) =>
    readPayables(prisma, {
      tenantId,
      now: NOW,
      zone: ZONE,
      tenantContext: { getOrNull: () => tenantId },
    });

  it("12: fixture M from real rows gives the same answer (the paid column is never read)", async () => {
    const w = await seedM("m");
    const r = await read(w.tenantId);
    expect(
      r.rows.map((x) => [x.supplierName, { ...x, supplierId: undefined, supplierName: undefined }]),
    ).toEqual(
      EXPECTED_ROWS.map(([n, a]) => [n, { ...a, supplierId: undefined, supplierName: undefined }]),
    );
    expect(r.totals).toEqual(EXPECTED_TOTALS);
  });

  it("13: expense-made bill, with the expense live and then soft-deleted", async () => {
    const w = await seedM("exp");
    for (const step of ["live", "deleted"]) {
      if (step === "deleted")
        await prisma.expense.update({
          where: { id: w.expenseId },
          data: { deletedAt: new Date() },
        });
      const r = await read(w.tenantId);
      expect(r.totals.fromExpenses).toBe(4000);
      expect(r.rows.find((x) => x.supplierName === "Acme Supply")?.owed).toBe(520.1);
    }
  });

  it("14: ties to the real supplier statement", async () => {
    const w = await seedM("tie");
    const r = await read(w.tenantId);
    const cases: Array<[string, string, number, number]> = [
      ["Acme Supply", w.acme, 4520.1, 20],
      ["Bolt Wholesale", w.bolt, 292.05, 0],
      ["Cargo Foods", w.cargo, 0, 45],
    ];
    for (const [name, id, outstanding, credit] of cases) {
      const s = await tenantCtx.run(w.tenantId, () => bills.getSupplierStatement(id));
      const row = r.rows.find((x) => x.supplierName === name)!;
      const tie = Math.round((row.owed + row.fromExpenses - row.overpaid) * 100) / 100;
      expect(s.outstanding).toBe(outstanding);
      expect(s.creditBalance).toBe(credit);
      expect(tie).toBe(outstanding);
      expect(row.unusedCredit).toBe(credit);
    }
  });

  it("15: another business's rows never enter, and a supplier that does not resolve has no name", async () => {
    const w = await seedM("one");
    const other = await tenant("two");
    const otherSupplier = (
      await prisma.supplier.create({ data: { name: "Other Supply", tenantId: other } })
    ).id;
    await addBill(other, "X1", otherSupplier, "RECEIVED", null, 43.21);
    await prisma.supplierCredit.create({
      data: {
        supplierId: otherSupplier,
        amount: 6.54,
        balance: 6.54,
        method: "CASH",
        tenantId: other,
      },
    });
    const r = await read(w.tenantId);
    expect(r.totals.owed).toBe(899.15);
    expect(r.totals.unusedCredit).toBe(65);

    const third = await tenant("three");
    await addBill(third, "Y1", otherSupplier, "RECEIVED", null, 9.99); // its supplier belongs to another business
    const t = await read(third);
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0].supplierId).toBe(otherSupplier);
    expect(t.rows[0].supplierName).toBeNull();
  });
});
