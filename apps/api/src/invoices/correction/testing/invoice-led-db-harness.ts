import { Logger } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { MovementType } from "@prisma/client";
import { InvoicesService } from "../../invoices.service";
import { InvoicePdfService } from "../../invoice-pdf.service";
import { PrismaService } from "../../../prisma/prisma.service";
import { TenantContextService } from "../../../tenant/tenant-context.service";
import { RouteFlowGateway } from "../../../gateways/routeflow.gateway";
import { EmailService } from "../../../email/email.service";
import { SystemConfigService } from "../../../system-config/system-config.service";
import { RegulatedLedgerService } from "../../../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../../../authorizations/authorization-guard.service";
import { CreditNotesService } from "../../../credit-notes/credit-notes.service";
import { MessagingService } from "../../../messaging/messaging.service";
import { StorageService } from "../../../storage/storage.service";
import { EntitlementsService } from "../../../billing/entitlements.service";
import { EntitlementAuthority } from "../../../billing/entitlement-authority.service";
import { CommissionEngineService } from "../../../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../../../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../../../estimates/estimates.service";
import { NumberingService } from "../../../import/numbering.service";
import { ReturnsService } from "../../../returns/returns.service";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../../invoice-led";
import { applyStockMovements } from "../../../inventory/stock-movements";
import { requireLocalDatabaseUrl } from "../../../common/testing/db-spec";
import { OrdersService } from "../../../orders/orders.service";
import { saveNotesAlone, type NotesEdit } from "../../../orders/note-alone";
import { orderStockReference } from "../../../orders/order-stock";
import { InvoiceSaleEditor } from "../invoice-line-to-order-edit";

/**
 * IF-1S PR 3: the DB-lane harness for invoice-led sale edits. A REAL InvoicesService (with its sale editor attached, as
 * OrdersModule's `InvoiceSaleEditor` does at boot) over a REAL OrdersService, so a PATCH /invoices line edit runs the
 * translator, the order engine, the stock settle and the in-transaction restatement for real; only network and
 * after-commit collaborators are stand-ins. The switch reads "on" for the tenants in `switchOn` and "unset" for every
 * other tenant (what every live tenant reads today).
 *
 * The caller jest.mock()s invoice-pdf.service, storage/compress.util and notifications.service before importing this
 * file (ESM-only chains), as orders/invoice-led-edit.db.spec.ts does.
 */
export async function buildInvoiceLedHarness() {
  requireLocalDatabaseUrl();
  const tenantCtx = new TenantContextService();
  const prisma = new PrismaService(tenantCtx);
  await prisma.$connect();
  const anyMethod = new Proxy(
    {},
    { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
  );
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      InvoicesService,
      ReturnsService,
      {
        provide: SellingRestrictionsService,
        useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
      },
      EstimatesService,
      NumberingService,
      { provide: PrismaService, useValue: prisma },
      { provide: RouteFlowGateway, useValue: anyMethod },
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
      {
        provide: CreditNotesService,
        useValue: {
          autoApplyOldestCreditsInTx: jest
            .fn()
            .mockResolvedValue({ applied: 0, invoiceStatus: null }),
          settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
          putVoidedMoneyBackInTx: jest.fn().mockResolvedValue(null),
          releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
          previewOrderCreditRelease: jest.fn().mockResolvedValue([]),
          releaseOrderCreditsInTx: jest.fn().mockResolvedValue(undefined),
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
        useValue: {
          upload: jest.fn().mockResolvedValue("stored"),
          presignedUrl: jest.fn().mockResolvedValue("https://signed/url"),
          delete: jest.fn().mockResolvedValue(undefined),
        },
      },
      { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(false) } },
      { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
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
  const invoicesService = module.get(InvoicesService);
  const switchOn = new Set<string>();
  const featureConfig = {
    getEffectiveMode: async (tenantId: string, key: string) =>
      key === INVOICE_EDIT_MOVES_STOCK_KEY && switchOn.has(tenantId) ? "on" : "unset",
  };
  const orders: any = Object.assign(Object.create(OrdersService.prototype), {
    prisma,
    gateway: anyMethod,
    systemConfig: { get: async () => null, getAll: async () => ({}) },
    entitlements: { hasFlag: async () => true },
    sellingRestrictions: {
      getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
      assertLinesSellable: async () => undefined,
    },
    authGuard: { assertAuthorizedOrThrow: async () => undefined },
    promotionsService: { activeForCatalog: async () => [] },
    tenantCtx,
    invoicesService,
    logger: new Logger("if1s-pr3-orders"),
    saveNotesAlone: (edit: NotesEdit) => saveNotesAlone(prisma, edit), // a field, so not on the prototype
    inlineReturns: {},
    creditNotes: {
      settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
      previewOrderCreditRelease: async () => [],
      releaseOrderCreditsInTx: async () => undefined,
    },
    notifications: {
      sendToCustomer: jest.fn().mockResolvedValue(undefined),
      sendToUser: jest.fn().mockResolvedValue(1),
    },
    messaging: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
    oversellReader: { read: async () => false },
    ledger: module.get(RegulatedLedgerService), // the real one: a draft's promote books through it (W-3776)
    featureConfig,
  });
  (invoicesService as any).featureConfig = featureConfig; // both services read the one switch, as in the app
  const editor = new InvoiceSaleEditor(prisma, invoicesService, orders, featureConfig as any);
  editor.onModuleInit(); // what Nest does at boot: InvoicesService routes an invoice-led line edit to it

  /** The create settle's SALE rows (`ORDER:<orderId>`) through the one writer, as a real sale's creation books them. */
  const bookSale = (
    tenantId: string,
    orderId: string,
    lines: { productId: string; qty: number }[],
  ) =>
    tenantCtx.run(tenantId, () =>
      prisma.$transaction((tx) =>
        applyStockMovements(
          tx,
          tenantId,
          lines.map((l) => ({
            productId: l.productId,
            type: MovementType.SALE,
            quantity: -l.qty,
            reference: orderStockReference(orderId),
            notes: "CREATE",
          })),
        ),
      ),
    );

  return { prisma, tenantCtx, invoicesService, orders, switchOn, bookSale, module };
}

/** Deletes every row of the test businesses a run created, in FK order; one that stays behind is named, never thrown. */
export async function deleteTestTenants(prisma: any, tenantIds: readonly string[]): Promise<void> {
  for (const tenantId of tenantIds) {
    const w = { where: { tenantId } };
    try {
      for (const model of [
        "returnItem",
        "return",
        "orderCreditNote",
        "creditNoteItem",
        "creditNote",
        "auditLog",
        "changeRequest",
        "regulatedFiling",
        "regulatedSalesLedger",
        "stockMovement",
        "deliveryMutation",
        "invoicePayment",
        "invoiceWriteOffEvent",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "routeRunStop",
        "routeRun",
        "routeStop",
        "route",
        "driver",
        "advancePayment",
        "customer",
        "productUnit",
        "product",
        "trackedCategory",
        "tenantFeatureConfig",
        "systemConfig",
        "user",
      ])
        // eslint-disable-next-line no-await-in-loop
        await prisma[model].deleteMany(w);
      // eslint-disable-next-line no-await-in-loop
      await prisma.tenant.delete({ where: { id: tenantId } });
    } catch (e) {
      console.warn(`left behind: ${tenantId}: ${String(e).slice(0, 400)}`);
    }
  }
}
