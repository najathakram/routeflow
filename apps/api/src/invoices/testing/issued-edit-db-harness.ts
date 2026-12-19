/**
 * The DB-lane harness for an admin's in-place edit of an issued invoice, shared by `issued-edit.gate.db.spec.ts`
 * (SA-1508) and `issued-invoice-edit.paid.db.spec.ts` (IF-2a). A REAL InvoicesService over a real Postgres, with
 * the outward services stubbed (mail, storage, sockets, credit-note side effects, the commission engine).
 *
 * Call it inside the spec's `describeDb` body: it registers its own `beforeAll` / `afterAll`, so a spec that needs
 * `prisma` or the service reads them from `h.ctx` in a later `beforeAll`. The caller registers the
 * `invoice-pdf.service` and `storage/compress.util` mocks itself (jest.mock is hoisted per spec file).
 *
 * Every tenant is a throwaway `qa-<tag>-<run>-<n>-<label>` slug approved by `assertTestTenant`; `afterAll` deletes
 * only the tenants THIS run created. Dummy, acme-style data only.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InvoicesService } from "../invoices.service";
import { InvoicePdfService } from "../invoice-pdf.service";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { EmailService } from "../../email/email.service";
import { SystemConfigService } from "../../system-config/system-config.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../../authorizations/authorization-guard.service";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { MessagingService } from "../../messaging/messaging.service";
import { StorageService } from "../../storage/storage.service";
import { EntitlementsService } from "../../billing/entitlements.service";
import { EntitlementAuthority } from "../../billing/entitlement-authority.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../../estimates/estimates.service";
import { NumberingService } from "../../import/numbering.service";
import { requireLocalDatabaseUrl } from "../../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

export type LineSeed = {
  qty: number;
  unitPrice: number;
  subtotal: number;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
  unitLabel?: string | null;
  promoFreeUnits?: number | null;
  taxRate?: number;
};

export interface IssuedEditDbContext {
  prisma: PrismaService;
  tenantCtx: TenantContextService;
  invoicesService: InvoicesService;
  commission: {
    syncInvoiceCommissionSafe: jest.Mock;
    syncOrderInvoices: jest.Mock;
    removeInvoiceCommission: jest.Mock;
  };
}

/**
 * @param tag  the slug and document-number tag (`sa1508` gives `qa-sa1508-...` and `INV-SA1508-...`)
 * @param file the spec file name, for `assertTestTenant`'s message
 * @param opts.extraCleanup rows a spec seeds beyond the invoice world (routes, deliveries), deleted first
 */
export function issuedEditDbHarness(
  tag: string,
  file: string,
  opts: { extraCleanup?: (p: PrismaService, tenantId: string) => Promise<void> } = {},
) {
  const RUN_SUFFIX = randomUUID().slice(0, 8);
  const TAG = tag.toUpperCase();
  let tenantSeq = 0;
  const createdTenantIds: string[] = [];
  const ctx = {} as IssuedEditDbContext;

  const freshTenantSlug = (label: string): string => {
    tenantSeq += 1;
    return assertTestTenant(`qa-${tag}-${RUN_SUFFIX}-${tenantSeq}-${label}`, file);
  };

  const creditNotes = {
    autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, invoiceStatus: null }),
    settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
    releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
  };

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx.tenantCtx = new TenantContextService();
    ctx.prisma = new PrismaService(ctx.tenantCtx);
    await ctx.prisma.$connect();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: ctx.prisma },
        {
          provide: RouteFlowGateway,
          useValue: {
            emitInvoiceUpdated: jest.fn(),
            emitOrderCreated: jest.fn(),
            emitOrderStatusChanged: jest.fn(),
            emitLowStock: jest.fn(),
            emitStopCompleted: jest.fn(),
            emitUrgentOrder: jest.fn(),
          },
        },
        {
          provide: EmailService,
          useValue: {
            sendInvoice: jest.fn().mockResolvedValue({ delivered: true, transport: "resend" }),
            isEmailConfigured: jest.fn().mockResolvedValue(true),
          },
        },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
            set: jest.fn().mockResolvedValue(undefined),
          },
        },
        RegulatedLedgerService,
        {
          provide: AuthorizationGuardService,
          useValue: {
            assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
          },
        },
        { provide: CreditNotesService, useValue: creditNotes },
        {
          provide: MessagingService,
          useValue: {
            notify: jest.fn().mockResolvedValue([]),
            notifyEvent: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: StorageService,
          useValue: {
            upload: jest.fn().mockResolvedValue("stored"),
            presignedUrl: jest.fn().mockResolvedValue("https://signed/url"),
            delete: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: EntitlementAuthority,
          inject: [EntitlementsService],
          useFactory: (e: { hasFlag?: (t: string, k: string) => Promise<boolean> }) => ({
            can: (t: string, k: string) => e.hasFlag?.(t, k) ?? Promise.resolve(false),
          }),
        },
        {
          provide: EntitlementsService,
          useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
        },
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
            removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    ctx.invoicesService = module.get(InvoicesService);
    ctx.commission = module.get(CommissionEngineService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => {
        // Best-effort: a failed cleanup must never mask a test's own pass/fail result.
      });
    }
    await ctx.prisma?.$disconnect();
  });

  /** Child rows first. Tables a spec never wrote to delete nothing. */
  async function cleanupTenant(tenantId: string): Promise<void> {
    const p = ctx.prisma;
    await opts.extraCleanup?.(p, tenantId);
    await p.regulatedSalesLedger.deleteMany({ where: { tenantId } });
    await p.regulatedFiling.deleteMany({ where: { tenantId } });
    await p.commissionAdjustment.deleteMany({ where: { tenantId } });
    await p.commissionAccrual.deleteMany({ where: { tenantId } });
    await p.agentAssignment.deleteMany({ where: { tenantId } });
    await p.salesAgentRate.deleteMany({ where: { tenantId } });
    await p.salesAgent.deleteMany({ where: { tenantId } });
    await p.auditLog.deleteMany({ where: { tenantId } });
    // SA-1050 A-1 WIPE: the write-off events go before the invoices they point at (ON DELETE RESTRICT).
    await p.invoiceWriteOffEvent.deleteMany({ where: { tenantId } });
    await p.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
    await p.creditNoteItem.deleteMany({ where: { tenantId } });
    await p.creditNote.deleteMany({ where: { tenantId } });
    await p.systemConfig.deleteMany({ where: { tenantId } });
    await p.buyerPaymentRequest.deleteMany({ where: { tenantId } });
    await p.returnItem.deleteMany({ where: { tenantId } });
    await p.return.deleteMany({ where: { tenantId } });
    await p.invoiceItem.deleteMany({ where: { OR: [{ tenantId }, { invoice: { tenantId } }] } });
    // W-2375: the tenant is wiped (customers too), so its collections rows go first (RESTRICT FKs).
    await p.collectionEntry.deleteMany({ where: { tenantId } });
    await p.invoiceFollowUpState.deleteMany({ where: { tenantId } });
    await p.customerCollectionState.deleteMany({ where: { tenantId } });
    await p.invoice.deleteMany({ where: { tenantId } });
    await p.orderItem.deleteMany({ where: { tenantId } });
    await p.order.deleteMany({ where: { tenantId } });
    await p.customer.deleteMany({ where: { tenantId } });
    await p.product.deleteMany({ where: { tenantId } });
    await p.trackedCategory.deleteMany({ where: { tenantId } });
    await p.user.deleteMany({ where: { tenantId } });
    await p.tenant.delete({ where: { id: tenantId } });
  }

  /** A throwaway test tenant, deleted in `afterAll`. */
  async function newTenant(label: string): Promise<string> {
    const slug = freshTenantSlug(label);
    const tenant = await ctx.prisma.tenant.create({ data: { slug, name: `${tag} ${slug}` } });
    createdTenantIds.push(tenant.id);
    return tenant.id;
  }

  /** A standalone invoice (or an order-linked one) in `status`, with its lines. */
  async function seed(
    label: string,
    opts: {
      status?: string;
      lines?: LineSeed[];
      withOrder?: boolean;
      /** Stored header figures that the lines do not explain (an imported file total, an older tax). */
      header?: { taxAmount: number; total: number };
    } = {},
  ) {
    const prisma = ctx.prisma;
    const tenantId = await newTenant(label);
    const idBase = `${tenantId}-${label}`;
    const user = await prisma.user.create({
      data: { email: `${idBase}@example.invalid`, username: idBase, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `customer ${label}`, contactName: label, tenantId },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: `widget ${label}`, unit: "each", pricePerUnit: 50 },
    });
    const lines = opts.lines ?? [{ qty: 2, unitPrice: 50, subtotal: 100 }];
    const total = lines.reduce((a, l) => a + l.subtotal, 0);
    let orderId: string | null = null;
    if (opts.withOrder) {
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderNumber: `ORD-${TAG}-${RUN_SUFFIX}-${label}`,
          status: "DELIVERED",
          subtotal: total,
          total,
        },
      });
      orderId = order.id;
    }
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId,
        invoiceNumber: `INV-${TAG}-${RUN_SUFFIX}-${label}`,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a test seed's free status string
        status: (opts.status ?? "SENT") as any,
        subtotal: total,
        taxAmount: opts.header?.taxAmount ?? 0,
        total: opts.header?.total ?? total,
      },
    });
    const rows: Array<Awaited<ReturnType<typeof prisma.invoiceItem.create>>> = [];
    for (const [i, l] of lines.entries()) {
      rows.push(
        // eslint-disable-next-line no-await-in-loop -- positions in order
        await prisma.invoiceItem.create({
          data: {
            tenantId,
            invoiceId: inv.id,
            productId: product.id,
            description: `widget ${i}`,
            position: i,
            ...l,
          },
        }),
      );
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the JWT user shape
    const actor = (role: string) => ({ sub: user.id, role, tenantId }) as any;
    return { tenantId, customerId: customer.id, product, inv, rows, orderId, actor };
  }
  type S = Awaited<ReturnType<typeof seed>>;

  const run = <T>(tenantId: string, fn: () => Promise<T>) => ctx.tenantCtx.run(tenantId, fn);
  const snapshot = async (id: string) =>
    JSON.stringify(
      await ctx.prisma.invoice.findUnique({
        where: { id },
        include: { items: { orderBy: { id: "asc" } } },
      }),
    );
  const token = async (id: string) =>
    (await ctx.prisma.invoice.findUnique({ where: { id } }))!.updatedAt.toISOString();

  /** The edit screen's payload: every stored line back as stored, nothing changed. */
  const screen = (s: S, over: Partial<Record<string, unknown>> = {}) =>
    s.rows.map((r) => ({
      id: r.id,
      productId: r.productId,
      description: r.description,
      qty: Number(r.qty),
      boxes: r.boxes,
      pieces: r.pieces,
      unitPrice: Number(r.unitPrice),
      discount: 0,
      taxRate: 0,
      promoFreeUnits: 0,
      ...over,
    }));
  const save = async (
    s: S,
    dto: Record<string, unknown>,
    role = "TENANT_ADMIN",
    withToken = true,
  ) =>
    run(s.tenantId, async () =>
      ctx.invoicesService.update(
        s.inv.id,
        { ...(withToken ? { expectedUpdatedAt: await token(s.inv.id) } : {}), ...dto } as never,
        s.actor(role),
      ),
    );
  const refusedUntouched = async (
    s: S,
    dto: Record<string, unknown>,
    expected: object,
    role?: string,
  ) => {
    const before = await snapshot(s.inv.id);
    await expect(save(s, dto, role)).rejects.toMatchObject({ response: expected });
    expect(await snapshot(s.inv.id)).toBe(before);
  };

  return {
    ctx,
    runSuffix: RUN_SUFFIX,
    newTenant,
    seed,
    run,
    snapshot,
    token,
    screen,
    save,
    refusedUntouched,
  };
}

export type IssuedEditSeed = Awaited<ReturnType<ReturnType<typeof issuedEditDbHarness>["seed"]>>;
