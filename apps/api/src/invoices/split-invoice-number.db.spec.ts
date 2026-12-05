/**
 * Split-invoice numbering, real Postgres: a later invoice of an order takes `<root>-<n>` and consumes nothing from the
 * tenant's NumberingSequence (owner 12-05: "if we split the invoice, it should follow a next level of numbering for each
 * split"). Fixtures come from the real writers (createPartialFromOrder, createInvoiceFromOrder, duplicate). Runs only
 * under `npm run local:test:db`; tenants are throwaway `qa-splitnum-<run>-<n>` slugs approved by `assertTestTenant`.
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
function freshTenantSlug(): string {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-splitnum-${RUN_SUFFIX}-${tenantSeq}`,
    "split-invoice-number.db.spec.ts",
  );
}

describeDb("split invoices take the next level of their parent's number", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoicesService: InvoicesService;
  let numbering: NumberingService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
        { provide: EmailService, useValue: { sendInvoice: jest.fn() } },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
            set: jest.fn(),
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
            autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0 }),
            settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
            releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: MessagingService,
          useValue: { notify: jest.fn().mockResolvedValue([]), notifyEvent: jest.fn() },
        },
        { provide: StorageService, useValue: { upload: jest.fn() } },
        {
          provide: EntitlementsService,
          useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
        },
        entitlementAuthorityFromEntitlements,
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn(),
            syncOrderInvoices: jest.fn(),
            removeInvoiceCommission: jest.fn(),
          },
        },
      ],
    }).compile();
    invoicesService = module.get(InvoicesService);
    numbering = module.get(NumberingService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      const where = { tenantId };
      await (async () => {
        await prisma.invoiceItem.deleteMany({ where });
        await prisma.invoice.deleteMany({ where });
        await prisma.orderItem.deleteMany({ where: { order: { tenantId } } });
        await prisma.order.deleteMany({ where });
        await prisma.product.deleteMany({ where });
        await prisma.customer.deleteMany({ where });
        await prisma.user.deleteMany({ where });
        await prisma.tenant.deleteMany({ where: { id: tenantId } });
      })().catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  /** A CONFIRMED order of ONE boxed line: 10 boxes x 12 pieces @ 2.35 (120 pieces). */
  async function seedBoxedOrder(existingTenantId?: string) {
    const slug = existingTenantId ? `x-${randomUUID().slice(0, 6)}` : freshTenantSlug();
    const tenantId =
      existingTenantId ??
      (await prisma.tenant.create({ data: { slug, name: `splitnum ${slug}` } })).id;
    if (!existingTenantId) createdTenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "sn", contactName: "sn", tenantId } as any,
    });
    const product = await prisma.product.create({
      data: {
        name: `sn ${slug}`,
        unit: "ea",
        pricePerUnit: 2.35,
        unitsPerBox: 12,
        tenantId,
      } as any,
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-SN-${slug}`,
        status: "CONFIRMED",
        subtotal: 282,
        tax: 23.27,
        total: 305.27,
      } as any,
    });
    const item = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: product.id,
        qty: 120,
        boxes: 10,
        pieces: 0,
        unitsPerBox: 12,
        unitPrice: 2.35,
        subtotal: 282,
        status: "CONFIRMED",
        tenantId,
      } as any,
    });
    return { tenantId, orderId: order.id, orderItemId: item.id, customerId: customer.id };
  }
  type Seed = Awaited<ReturnType<typeof seedBoxedOrder>>;

  /** One box (12 pieces) per call, so an order of 10 boxes allows ten splits. */
  const bill = (s: Seed, qty = 12) =>
    tenantCtx.run(s.tenantId, () =>
      invoicesService.createPartialFromOrder(s.orderId, {
        items: [{ orderItemId: s.orderItemId, qty }],
      } as any),
    );
  const numbersOf = async (orderId: string) =>
    (await prisma.invoice.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } })).map(
      (i) => i.invoiceNumber,
    );
  const voidIt = (s: Seed, id: string) =>
    tenantCtx.run(s.tenantId, () =>
      invoicesService.voidInvoice(
        id,
        { sub: randomUUID(), role: "TENANT_ADMIN", tenantId: s.tenantId } as any,
        undefined,
      ),
    );
  const seq = (n: string) => Number(/-(\d+)$/.exec(n)![1]);

  it("T1: bill 6 of 10, then the remaining 4: the second is <root>-1", async () => {
    const s = await seedBoxedOrder();
    const a = await bill(s, 72);
    const b = await bill(s, 48);
    expect(b.invoiceNumber).toBe(`${a.invoiceNumber}-1`);
  });

  it("T2: a third bill is <root>-2", async () => {
    const s = await seedBoxedOrder();
    const a = await bill(s);
    await bill(s);
    const c = await bill(s);
    expect(c.invoiceNumber).toBe(`${a.invoiceNumber}-2`);
  });

  it("T3: splits consume nothing: another customer's invoice is the next base number", async () => {
    const s = await seedBoxedOrder();
    const a = await bill(s);
    await bill(s);
    await bill(s);
    const other = await seedBoxedOrder(s.tenantId);
    const o = await bill(other);
    expect(o.invoiceNumber).toBe(
      a.invoiceNumber.replace(/\d+$/, (m) => String(Number(m) + 1).padStart(m.length, "0")),
    );
  });

  it("T4: a legacy order with two base numbers splits off the oldest: INV-…-0005-1, the old two untouched", async () => {
    const s = await seedBoxedOrder();
    const year = new Date().getFullYear();
    for (const n of ["0005", "0009"]) {
      await prisma.invoice.create({
        data: {
          invoiceNumber: `INV-${year}-${n}`,
          customerId: s.customerId,
          orderId: s.orderId,
          status: "SENT",
          subtotal: 1,
          total: 1,
          tenantId: s.tenantId,
        } as any,
      });
      await new Promise((r) => setTimeout(r, 15));
    }
    const c = await bill(s);
    expect(c.invoiceNumber).toBe(`INV-${year}-0005-1`);
    expect(await numbersOf(s.orderId)).toEqual([
      `INV-${year}-0005`,
      `INV-${year}-0009`,
      `INV-${year}-0005-1`,
    ]);
  });

  it("T5: the root is VOID and -1 is live: the next is <root>-2", async () => {
    const s = await seedBoxedOrder();
    const a = await bill(s);
    await bill(s);
    await voidIt(s, a.id);
    const c = await bill(s);
    expect(c.invoiceNumber).toBe(`${a.invoiceNumber}-2`);
  });

  it("T6: every invoice of the order is VOID: a re-issue takes a fresh base number", async () => {
    const s = await seedBoxedOrder();
    const a = await bill(s);
    await voidIt(s, a.id);
    const b = await bill(s);
    expect(b.invoiceNumber).not.toMatch(/-\d{4}-\d+-\d+$/);
    expect(seq(b.invoiceNumber)).toBeGreaterThan(seq(a.invoiceNumber));
  });

  it("T8: two bills of one order at once get -1 and -2, neither fails", async () => {
    const s = await seedBoxedOrder();
    const first = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.orderItemId } });
    const { id: _omit, ...rest } = first as any;
    const second = await prisma.orderItem.create({ data: { ...rest, invoicedQty: 0 } as any });
    const a = await bill(s);
    const both = await Promise.all([
      bill(s),
      tenantCtx.run(s.tenantId, () =>
        invoicesService.createPartialFromOrder(s.orderId, {
          items: [{ orderItemId: second.id, qty: 12 }],
        } as any),
      ),
    ]);
    expect(both.map((i) => i.invoiceNumber).sort()).toEqual([
      `${a.invoiceNumber}-1`,
      `${a.invoiceNumber}-2`,
    ]);
  });

  it("T9: the numbering settings preview is the root + 1 after splits (the max scan ignores sub-numbers)", async () => {
    const s = await seedBoxedOrder();
    const a = await bill(s);
    await bill(s);
    await bill(s);
    const preview = await tenantCtx.run(s.tenantId, () => numbering.peekNext("INVOICE" as any));
    expect(preview).toBe(
      a.invoiceNumber.replace(/\d+$/, (m) => String(Number(m) + 1).padStart(m.length, "0")),
    );
  });

  it("T7: a regulated sibling after a split keeps its -R suffix after the split number (<root>-1, <root>-1-R1)", async () => {
    const s = await seedBoxedOrder();
    const a = await bill(s);
    const cat = await prisma.trackedCategory.create({
      data: {
        tenantId: s.tenantId,
        name: `sn reg ${randomUUID().slice(0, 6)}`,
        invoiceTreatment: "SEPARATE_INVOICE",
      } as any,
    });
    const first = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.orderItemId } });
    const product = await prisma.product.create({
      data: {
        name: `sn reg ${randomUUID().slice(0, 6)}`,
        unit: "ea",
        pricePerUnit: 5,
        unitsPerBox: 1,
        tenantId: s.tenantId,
        trackedCategoryId: cat.id,
      } as any,
    });
    await prisma.orderItem.create({
      data: {
        orderId: s.orderId,
        productId: product.id,
        qty: 2,
        boxes: 0,
        pieces: 2,
        unitsPerBox: 1,
        unitPrice: 5,
        subtotal: 10,
        status: "CONFIRMED",
        tenantId: s.tenantId,
        trackedCategoryId: cat.id,
      } as any,
    });
    await prisma.orderItem.update({ where: { id: first.id }, data: { invoicedQty: 12 } });
    await tenantCtx.run(s.tenantId, () => invoicesService.createInvoiceFromOrder(s.orderId));
    const nums = (await numbersOf(s.orderId)).slice(1).sort();
    expect(nums.length).toBeGreaterThanOrEqual(2);
    expect(nums).toEqual([`${a.invoiceNumber}-1`, `${a.invoiceNumber}-1-R1`]);
  });

  // T10 (duplicate) stays unbuilt: duplicate() refuses an order-linked invoice, so it can never mint a sub-number.
  it("T11: a root minted last year keeps its year when split this year", async () => {
    const s = await seedBoxedOrder();
    await prisma.invoice.create({
      data: {
        invoiceNumber: "INV-2025-0001",
        customerId: s.customerId,
        orderId: s.orderId,
        status: "SENT",
        subtotal: 1,
        total: 1,
        tenantId: s.tenantId,
      } as any,
    });
    const c = await bill(s);
    expect(c.invoiceNumber).toBe("INV-2025-0001-1");
  });
});
