/**
 * B1659 PR-B (panel 2026-12-04, test list B-2 .. B-5, B-10, B-14): invoice-line provenance on a real Postgres, through
 * the real InvoicesService over invoices written by the real `createInvoiceFromOrder`. Dummy figures only; every tenant
 * is a throwaway `qa-b1659b-<run>-<n>` slug approved by `assertTestTenant`, deleted in FK order in afterAll.
 *
 *   B-10  an invoice that lost its links, then an item added to the order: the edit reaches the invoice, links restored
 *   B-14  the restore moves no amount (invoice and order totals are identical before and after)
 *   B-2   the back-sync stamps the one invoice line it matched to an existing order line
 *   B-3   the back-sync stamps the one invoice line whose order line it created
 *   B-4   two invoice lines on one order line: neither stamped
 *   B-5   a second back-sync changes nothing (no extra order line, no extra write)
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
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
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { assertTestTenant } from "../../../../scripts/lib/test-tenants.cjs";

const RUN = randomUUID().slice(0, 8);
const n = (v: unknown) => Number(v ?? 0);

describeDb("Invoice-line provenance (B1659 PR-B)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let svc: InvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const stub = (o: object) => ({ useValue: o });
    const mod = await Test.createTestingModule({
      providers: [
        InvoicesService,
        EstimatesService,
        NumberingService,
        RegulatedLedgerService,
        entitlementAuthorityFromEntitlements,
        { provide: PrismaService, useValue: prisma },
        { provide: SellingRestrictionsService, ...stub({ assertLinesSellable: jest.fn() }) },
        {
          provide: RouteFlowGateway,
          ...stub({ emitInvoiceUpdated: jest.fn(), emitOrderStatusChanged: jest.fn() }),
        },
        {
          provide: EmailService,
          ...stub({ sendInvoice: jest.fn(), isEmailConfigured: jest.fn() }),
        },
        { provide: InvoicePdfService, ...stub({ getOrGenerate: jest.fn() }) },
        {
          provide: SystemConfigService,
          ...stub({
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          }),
        },
        {
          provide: AuthorizationGuardService,
          ...stub({
            assertAuthorizedOrThrow: jest.fn(),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
          }),
        },
        {
          provide: CreditNotesService,
          ...stub({
            settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
          }),
        },
        { provide: MessagingService, ...stub({ notify: jest.fn().mockResolvedValue([]) }) },
        { provide: StorageService, ...stub({ upload: jest.fn() }) },
        { provide: EntitlementsService, ...stub({ hasFlag: jest.fn().mockResolvedValue(false) }) },
        {
          provide: CommissionEngineService,
          ...stub({ syncInvoiceCommissionSafe: jest.fn(), syncOrderInvoices: jest.fn() }),
        },
      ],
    }).compile();
    svc = mod.get(InvoicesService);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      for (const m of [
        "regulatedSalesLedger",
        "stockMovement",
        "invoicePayment",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "product",
        "customer",
        "user",
        "auditLog",
      ])
        await (prisma as any)[m].deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A CONFIRMED order of `prices.length` one-unit product lines, billed by the real createInvoiceFromOrder. */
  async function seed(label: string, prices: number[] = [5, 7]) {
    seq += 1;
    const slug = assertTestTenant(`qa-b1659b-${RUN}-${seq}`, "provenance-relink.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `B ${label}` } });
    const tenantId = tenant.id;
    tenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "acme", contactName: "acme", tenantId },
    });
    const total = prices.reduce((s, p) => s + p, 0);
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        status: "CONFIRMED",
        subtotal: total,
        tax: 0,
        total,
      },
    });
    const s = { tenantId, orderId: order.id, customerId: customer.id, lines: [] as string[] };
    for (const [i, p] of prices.entries()) s.lines.push(await addLine(s, `p${i + 1}`, p));
    const [inv] = (await in_(s, () => svc.createInvoiceFromOrder(s.orderId))) as any[];
    return { ...s, invoiceId: inv.id as string };
  }
  type S = Awaited<ReturnType<typeof seed>>;
  const in_ = <T>(s: { tenantId: string }, fn: () => Promise<T>) => ctx.run(s.tenantId, fn);

  async function addLine(s: { tenantId: string; orderId: string }, name: string, price: number) {
    const product = await prisma.product.create({
      data: { tenantId: s.tenantId, name, unit: "each", pricePerUnit: price },
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        productId: product.id,
        qty: 1,
        unitPrice: price,
        subtotal: price,
      },
    });
    return line.id;
  }
  const items = (s: S) =>
    prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId }, orderBy: { id: "asc" } });
  const money = async (s: S) => {
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    const ord = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    return { invoice: n(inv.total), order: n(ord.total) };
  };
  const unlinkAll = (s: S) =>
    prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoiceId },
      data: { orderItemId: null },
    });

  it("B-10/B-14: lost links, then an item added to the order: the edit reaches the invoice and every line is linked again", async () => {
    const s = await seed("relink");
    const before = await money(s);
    await unlinkAll(s);
    const added = await addLine(s, "p3", 9);
    await prisma.order.update({ where: { id: s.orderId }, data: { subtotal: 21, total: 21 } });
    const out = await in_(s, () => svc.resyncOrderInvoicesForEdit(s.orderId));
    expect(out).not.toBeNull(); // before B1659 the unlinked lines made the partition bail
    const rows = await items(s);
    expect(rows.map((r) => r.orderItemId).sort()).toEqual([...s.lines, added].sort());
    expect((await money(s)).invoice).toBe(before.invoice + 9);
  });

  it("B-14: restoring links alone moves no amount", async () => {
    const s = await seed("links-only");
    const before = await money(s);
    const rowsBefore = (await items(s)).map((r) => [r.id, n(r.subtotal)]);
    await unlinkAll(s);
    await in_(s, () => svc.resyncOrderInvoicesForEdit(s.orderId));
    expect(await money(s)).toEqual(before);
    expect((await items(s)).map((r) => r.id).sort()).toEqual(rowsBefore.map((r) => r[0]).sort());
    expect((await items(s)).every((r) => r.orderItemId)).toBe(true);
  });

  it("B-2: the back-sync stamps the one unlinked invoice line that matched an existing order line", async () => {
    const s = await seed("stamp-existing", [5]);
    await unlinkAll(s);
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    expect((await items(s)).map((r) => r.orderItemId)).toEqual([s.lines[0]]);
  });

  it("B-3/B-5: an invoice line with no order line creates one and is stamped with it; a second back-sync adds nothing", async () => {
    const s = await seed("stamp-created", [5]);
    const product = await prisma.product.create({
      data: { tenantId: s.tenantId, name: "extra", unit: "each", pricePerUnit: 4 },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoiceId,
        productId: product.id,
        description: "extra",
        qty: 1,
        unitPrice: 4,
        subtotal: 4,
      },
    });
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    const lines = await prisma.orderItem.findMany({ where: { orderId: s.orderId } });
    const made = lines.find((l) => l.productId === product.id)!;
    expect(made).toBeDefined();
    expect((await items(s)).find((r) => r.productId === product.id)!.orderItemId).toBe(made.id);
    const stamped = (await items(s)).map((r) => [r.id, r.orderItemId]);
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    expect(await prisma.orderItem.count({ where: { orderId: s.orderId } })).toBe(lines.length);
    expect((await items(s)).map((r) => [r.id, r.orderItemId])).toEqual(stamped);
  });

  it("B-4: two invoice lines on one new product are not stamped (L-426)", async () => {
    const s = await seed("two-lines", [5]);
    const product = await prisma.product.create({
      data: { tenantId: s.tenantId, name: "twice", unit: "each", pricePerUnit: 4 },
    });
    for (const qty of [1, 2])
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.invoiceId,
          productId: product.id,
          description: "twice",
          qty,
          unitPrice: 4,
          subtotal: 4 * qty,
        },
      });
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    const rows = (await items(s)).filter((r) => r.productId === product.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.orderItemId === null)).toBe(true);
  });
});
