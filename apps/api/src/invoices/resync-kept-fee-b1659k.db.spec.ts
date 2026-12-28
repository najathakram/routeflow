/**
 * B1659 PR-K (quick-1430, tests K-4 to K-9): the in-place restate (`resyncOrderInvoicesForEdit`) KEEPS a hand-added
 * fee line on a DRAFT, with its OWN tax from `sumInvoiceTotals` (the call the invoice editor's save makes), instead of
 * bailing on it. NSF rows keep their exact amounts, untaxed; a fee on an issued sibling stays loud.
 *
 * Real: PrismaService, InvoicesService, RegulatedLedgerService (the resync-nsf-2268.db.spec.ts harness).
 * Runs only under `npm run local:test:db` (jest.db.config.js). Every tenant is a throwaway `qa-b1659k-<run>-<n>` slug
 * approved by `assertTestTenant`, deleted in FK order in afterAll. Dummy figures only.
 */

// W-989: the mock owns the cutover here, so both modes run whatever the real constant is (K-4..K-9 twins run LEGACY and PRE_TAX).
let mockPreTaxFrom: Date | null = null; // W-989: the PRE_TAX block sets a past instant (the real constant is dark on this base)
jest.mock("@routeflow/pricing", () => ({
  ...jest.requireActual("@routeflow/pricing"),
  get DISCOUNT_PRE_TAX_FROM() {
    return mockPreTaxFrom;
  },
}));
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { spawnSync } from "child_process";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import type { OrderItem } from "@prisma/client";
import { orderInvoiceMismatch, sumInvoiceTotals } from "@routeflow/pricing";
import { InvoicesService } from "./invoices.service";
import { isOrderInStep } from "./invoice-order-match";
import { UpdateFromOrderService } from "./update-from-order";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { OrdersService } from "../orders/orders.service";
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
import { draftInvoiceFirstSale } from "../orders/invoice-first-sale";
import { buildInvoiceLedHarness } from "./correction/testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "B1659 PR-K: a post-delivery restate keeps a hand-added fee line on a DRAFT with its own tax",
  () => {
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let invoices: InvoicesService;
    let fromOrder: UpdateFromOrderService;
    const tenantIds: string[] = [];
    let seq = 0;

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      const mod = await Test.createTestingModule({
        providers: [
          InvoicesService,
          UpdateFromOrderService,
          {
            provide: SellingRestrictionsService,
            useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
          },
          EstimatesService,
          NumberingService,
          { provide: PrismaService, useValue: prisma },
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
              sendInvoice: jest.fn(),
              isEmailConfigured: jest.fn().mockResolvedValue(true),
            },
          },
          { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
          {
            provide: SystemConfigService,
            useValue: {
              get: jest.fn().mockResolvedValue(null),
              getAll: jest.fn().mockResolvedValue({}),
              set: jest.fn(),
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
              releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
            },
          },
          {
            provide: MessagingService,
            useValue: { notify: jest.fn().mockResolvedValue([]), notifyEvent: jest.fn() },
          },
          {
            provide: StorageService,
            useValue: { upload: jest.fn(), presignedUrl: jest.fn(), delete: jest.fn() },
          },
          {
            provide: EntitlementsService,
            useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
          },
          entitlementAuthorityFromEntitlements, // #2241: EntitlementAuthority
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
      invoices = mod.get(InvoicesService);
      fromOrder = mod.get(UpdateFromOrderService);
    });

    afterAll(async () => {
      const swallow = () => undefined; // a failed cleanup must never mask a test's result
      for (const tenantId of tenantIds) {
        const where = { where: { tenantId } };
        await prisma.regulatedSalesLedger.deleteMany(where).catch(swallow);
        await prisma.invoicePayment.deleteMany(where).catch(swallow);
        await prisma.paymentCounter.deleteMany(where).catch(swallow);
        await prisma.invoiceItem.deleteMany(where).catch(swallow);
        await prisma.invoice.deleteMany(where).catch(swallow);
        await prisma.deliveryMutation.deleteMany(where).catch(swallow);
        await prisma.orderItem.deleteMany(where).catch(swallow);
        await prisma.order.deleteMany(where).catch(swallow);
        await prisma.product.deleteMany(where).catch(swallow);
        await prisma.trackedCategory.deleteMany(where).catch(swallow);
        await prisma.customer.deleteMany(where).catch(swallow);
        await prisma.user.deleteMany(where).catch(swallow);
        await prisma.auditLog.deleteMany(where).catch(swallow);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
      await prisma?.$disconnect();
    });

    /**
     * A DELIVERED order, one line 10 x $10 taxed 8% (order tax 8.00), wholly invoiced by ONE invoice of `status`:
     * the goods line linked, plus a hand-added "Delivery fee" $10.00 at the stored 8% rate (tax 0.80). The invoice holds
     * 110.00 / 8.80 / 118.80.
     */
    /** The mode a document created at `at` (default now) reads: its own createdAt against the cutover, never the clock. */
    const modeOf = (at: Date = new Date()) =>
      mockPreTaxFrom && at >= mockPreTaxFrom ? "PRE_TAX" : "LEGACY_POST_TAX";

    async function seed(
      label: string,
      o: {
        status?: string;
        exempt?: boolean;
        orderStatus?: string;
        discount?: number;
        orderCreatedAt?: Date;
      } = {},
    ) {
      seq += 1;
      const slug = assertTestTenant(
        `qa-b1659k-${RUN}-${seq}-${label}`,
        "resync-kept-fee-b1659k.db.spec.ts",
      );
      const tenant = await prisma.tenant.create({ data: { slug, name: `K ${slug}` } });
      tenantIds.push(tenant.id);
      const tenantId = tenant.id;
      const user = await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
      });
      const customer = await prisma.customer.create({
        data: {
          userId: user.id,
          businessName: `c ${label}`,
          contactName: `c ${label}`,
          tenantId,
          isTaxExempt: o.exempt === true,
        },
      });
      const product = await prisma.product.create({
        data: { tenantId, name: `p ${label}`, unit: "each", pricePerUnit: 10 },
      });
      const exempt = o.exempt === true;
      const D = o.discount ?? 0;
      const mode = modeOf(o.orderCreatedAt);
      const head = sumInvoiceTotals(
        [
          { subtotal: 100, taxRate: 0.08 },
          { subtotal: 10, taxRate: 0.08 },
        ],
        { discount: D, shipping: 0, isTaxExempt: exempt, discountBase: mode },
      );
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          status: (o.orderStatus ?? "DELIVERED") as any,
          subtotal: 100,
          discountAmount: D,
          ...(o.orderCreatedAt ? { createdAt: o.orderCreatedAt } : {}),
          tax: exempt ? 0 : 8,
          total: exempt ? 100 : 108,
        },
      });
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          qty: 10,
          unitPrice: 10,
          subtotal: 100,
          invoicedQty: 10,
        },
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-K-${RUN}-${seq}`,
          status: (o.status ?? "DRAFT") as any,
          subtotal: 110,
          discount: D,
          taxAmount: head.tax,
          total: head.total,
        },
      });
      const goods = await prisma.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          orderItemId: li.id,
          productId: product.id,
          description: `p ${label}`,
          qty: 10,
          unitPrice: 10,
          subtotal: 100,
          taxRate: 0.08,
        },
      });
      const fee = await prisma.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          description: "Delivery fee",
          qty: 1,
          unitPrice: 10,
          subtotal: 10,
          taxRate: 0.08,
        },
      });
      return {
        tenantId,
        orderId: order.id,
        lineId: li.id,
        invoiceId: invoice.id,
        goods,
        fee,
        exempt,
        discount: D,
        orderCreatedAt: o.orderCreatedAt,
      };
    }

    /** The order side of an edit, 10 -> 12 units: subtotal 120, tax 9.60 (0 for an exempt customer). */
    async function editQtyTo12(s: {
      orderId: string;
      lineId: string;
      exempt: boolean;
      discount?: number;
      orderCreatedAt?: Date;
    }) {
      await prisma.orderItem.update({ where: { id: s.lineId }, data: { qty: 12, subtotal: 120 } });
      const D = s.discount ?? 0;
      const o = sumInvoiceTotals([{ subtotal: 120, taxRate: 0.08 }], {
        discount: D,
        shipping: 0,
        isTaxExempt: s.exempt,
        discountBase: modeOf(s.orderCreatedAt),
      });
      await prisma.order.update({
        where: { id: s.orderId },
        data: { subtotal: 120, discountAmount: D, tax: o.tax, total: o.total },
      });
    }

    const resync = (s: { tenantId: string; orderId: string }) =>
      tenantCtx.run(s.tenantId, () => invoices.resyncOrderInvoicesForEdit(s.orderId, 0));
    const figures = async (id: string) => {
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id } });
      return [inv.subtotal, inv.taxAmount, inv.total].map((v) => Number(v).toFixed(2));
    };

    for (const mode of ["LEGACY_POST_TAX", "PRE_TAX"] as const) {
      describe(`mode ${mode}`, () => {
        beforeEach(() => {
          mockPreTaxFrom = mode === "PRE_TAX" ? new Date(0) : null; // the mode is read off createdAt: now
        });
        afterEach(() => {
          mockPreTaxFrom = null;
        });
        it("K-4 (money) 100 at 8% plus a fee 10 at 8%, edited to 120: 130 / 10.40 / 140.40, the fee row kept", async () => {
          const s = await seed("k4");
          await editQtyTo12(s);
          const updated: any = await resync(s);
          // Wrong value today: null (the restate bails on the fee line, nothing is written). The NSF-path maths
          // would give 130.00 / 9.60 / 139.60: the fee's own tax lost.
          expect(updated?.map((i: any) => i.id)).toEqual([s.invoiceId]);
          expect(await figures(s.invoiceId)).toEqual(["130.00", "10.40", "140.40"]);
          const fee = await prisma.invoiceItem.findUnique({ where: { id: s.fee.id } });
          expect(fee).not.toBeNull(); // the SAME row, not deleted and re-created
          expect(Number(fee!.subtotal)).toBe(10);
          const goods = await prisma.invoiceItem.findFirstOrThrow({
            where: { invoiceId: s.invoiceId, orderItemId: s.lineId },
          });
          expect(Number(goods.subtotal)).toBe(120);
          const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.lineId } });
          expect(Number(line.invoicedQty)).toBe(12);
        }, 60_000);

        it("K-5 a tax-exempt customer: the fee's tax is 0, the same as the editor's own save", async () => {
          const s = await seed("k5", { exempt: true });
          await editQtyTo12(s);
          const updated: any = await resync(s);
          expect(updated?.map((i: any) => i.id)).toEqual([s.invoiceId]); // today: null
          expect(await figures(s.invoiceId)).toEqual(["130.00", "0.00", "130.00"]);
          expect(await prisma.invoiceItem.findUnique({ where: { id: s.fee.id } })).not.toBeNull();
        }, 60_000);

        it("K-6 idempotence: an unchanged order with a fee is rebuilt to sumInvoiceTotals over the final rows", async () => {
          const s = await seed("k6");
          const updated: any = await resync(s);
          expect(updated?.map((i: any) => i.id)).toEqual([s.invoiceId]); // today: null
          const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId } });
          const sum = sumInvoiceTotals(rows, {
            discount: 0,
            shipping: 0,
            discountBase: mode,
          });
          const [subtotal, tax, total] = await figures(s.invoiceId);
          expect(Math.abs(Number(subtotal) - sum.subtotal)).toBeLessThanOrEqual(0.01); // the B294 tolerance
          expect(Math.abs(Number(tax) - sum.tax)).toBeLessThanOrEqual(0.01);
          expect(Math.abs(Number(total) - sum.total)).toBeLessThanOrEqual(0.01);
          expect([subtotal, tax, total]).toEqual(["110.00", "8.80", "118.80"]); // no drift on an unchanged order
        }, 60_000);

        it("K-7 a 10.00 discount with a kept fee at the goods rate: the restate equals the editor's own save", async () => {
          const s = await seed("k7", { discount: 10 });
          await editQtyTo12(s);
          const updated: any = await resync(s);
          expect(updated?.map((i: any) => i.id)).toEqual([s.invoiceId]);
          const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId } });
          const sum = sumInvoiceTotals(rows, { discount: 10, shipping: 0, discountBase: mode });
          const [subtotal, tax, total] = await figures(s.invoiceId);
          // Observed: LEGACY 130.00 / 10.40 / 130.40 (the discount never touches tax); PRE_TAX 130.00 / 9.60 / 129.60.
          expect([subtotal, tax, total]).toEqual(
            mode === "PRE_TAX" ? ["130.00", "9.60", "129.60"] : ["130.00", "10.40", "130.40"],
          );
          expect([sum.subtotal, sum.tax, sum.total]).toEqual([130, Number(tax), Number(total)]);
          expect(await prisma.invoiceItem.findUnique({ where: { id: s.fee.id } })).not.toBeNull();
        }, 60_000);

        it("K-7g fee 10 at 2% + goods 120 at 8% + discount 10: the restate writes the stale check's own figure (PRE_TAX 9.05, LEGACY 9.80)", async () => {
          // The restate takes the invoice tax from the same sum the stale check judges by (judgedTotalsOf), so it equals
          // the editor's own save: PRE_TAX spreads the discount over the fee line too (9.05). Whether a discount should
          // reduce a hand-added fee's base at all is an owner policy question (W-1780); both sides change together.
          const s = await seed("k7g", { discount: 10 });
          await prisma.invoiceItem.update({ where: { id: s.fee.id }, data: { taxRate: 0.02 } });
          await editQtyTo12(s);
          const updated: any = await resync(s);
          expect(updated?.map((i: any) => i.id)).toEqual([s.invoiceId]);
          const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId } });
          const editor = sumInvoiceTotals(rows, { discount: 10, shipping: 0, discountBase: mode });
          expect(await figures(s.invoiceId)).toEqual(
            mode === "PRE_TAX" ? ["130.00", "9.05", "129.05"] : ["130.00", "9.80", "129.80"],
          );
          expect(editor.tax).toBe(mode === "PRE_TAX" ? 9.05 : 9.8);
        }, 60_000);

        it("K-7h a HEADER-only save after the restate is not a 409 INVOICE_TAX_STATE_STALE (fee 2%, goods 8%, discount 10)", async () => {
          const s = await seed("k7h", { discount: 10 });
          await prisma.invoiceItem.update({ where: { id: s.fee.id }, data: { taxRate: 0.02 } });
          await editQtyTo12(s);
          await resync(s);
          await tenantCtx.run(s.tenantId, () =>
            invoices.update(s.invoiceId, { shippingFee: 2 } as any),
          );
          const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
          const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId } });
          const sum = sumInvoiceTotals(rows, { discount: 10, shipping: 2, discountBase: mode });
          expect(Number(inv.taxAmount)).toBe(sum.tax);
          expect(Number(inv.total)).toBe(sum.total);
          expect(await prisma.invoiceItem.findUnique({ where: { id: s.fee.id } })).not.toBeNull();
        }, 60_000);

        it("K-7i an ITEMS save after the restate is not a 409 either (fee 2%, goods 8%, discount 10)", async () => {
          const s = await seed("k7i", { discount: 10 });
          await prisma.invoiceItem.update({ where: { id: s.fee.id }, data: { taxRate: 0.02 } });
          await editQtyTo12(s);
          await resync(s);
          const rows = await prisma.invoiceItem.findMany({
            where: { invoiceId: s.invoiceId },
            orderBy: { position: "asc" },
          });
          await tenantCtx.run(s.tenantId, () =>
            invoices.update(s.invoiceId, {
              items: rows.map((r) => ({
                id: r.id,
                description: r.description,
                qty: Number(r.qty),
                unitPrice: Number(r.unitPrice),
                taxRate: Number(r.taxRate),
              })),
            } as any),
          );
          const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
          const after = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId } });
          const sum = sumInvoiceTotals(after, { discount: 10, shipping: 0, discountBase: mode });
          expect(Number(inv.taxAmount)).toBe(sum.tax);
          expect(await prisma.invoiceItem.findUnique({ where: { id: s.fee.id } })).not.toBeNull();
        }, 60_000);

        it("K-9 a PAID sibling with a fee, order unchanged: no restate of the fee, the total unchanged, no credit created", async () => {
          const s = await seed("k9", { status: "PAID" });
          const updated = await resync(s);
          expect(updated).toBeNull(); // rule (i): a fee on an issued invoice stays loud, nothing is written
          expect(await figures(s.invoiceId)).toEqual(["110.00", "8.80", "118.80"]);
          expect(await prisma.invoiceItem.count({ where: { invoiceId: s.invoiceId } })).toBe(2);
          expect(await prisma.creditNote.count({ where: { tenantId: s.tenantId } })).toBe(0);
        }, 60_000);

        it("K-8 the pre-delivery reconcile (B1661): a hand-added fee on the DRAFT is kept with its tax, not deleted", async () => {
          const s = await seed("k8", { orderStatus: "CONFIRMED" });
          await editQtyTo12(s);
          await tenantCtx.run(s.tenantId, () =>
            invoices.reconcileOrderDraftInvoice(s.orderId, { basis: "order" }),
          );
          // Wrong value today: the fee row is deleted; the invoice holds 120.00 / 9.60 / 129.60.
          expect(await prisma.invoiceItem.findUnique({ where: { id: s.fee.id } })).not.toBeNull();
          expect(await figures(s.invoiceId)).toEqual(["130.00", "10.40", "140.40"]);
        }, 60_000);
      });
    }

    /**
     * W-2743: the office edit (`updateOrderItems`, a real OrdersService over the real InvoicesService). An order of 10 x
     * $10 (plus optional extra unlisted lines) with a DRAFT holding the goods and a hand-typed "Delivery fee" $15.00.
     */
    describe("W-2743: an order edit keeps the fee typed on the invoice", () => {
      const FEE = 15;
      let orders: any;
      let taxSetting: string | null = null; // the tenant tax percent the order writer reads
      beforeAll(() => {
        orders = Object.assign(Object.create(OrdersService.prototype), {
          prisma,
          gateway: { emitOrderStatusChanged: jest.fn(), emitOrderCreated: jest.fn() },
          systemConfig: {
            get: async (k: string) => (k === "settings.taxRate" ? taxSetting : null),
            getAll: async () => ({}),
          },
          entitlements: { hasFlag: async () => true },
          sellingRestrictions: {
            getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
            assertLinesSellable: async () => undefined,
          },
          authGuard: { assertAuthorizedOrThrow: async () => undefined },
          promotionsService: { activeForCatalog: async () => [] },
          tenantCtx,
          invoicesService: invoices,
          logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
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
        });
      });

      async function world(
        o: {
          rate?: number;
          orderStatus?: string;
          invoiceStatus?: string;
          deposit?: number;
          unlisted?: Array<string | [name: string, price: number]>;
          split?: boolean;
        } = {},
      ) {
        seq += 1;
        const slug = assertTestTenant(
          `qa-b1659k-${RUN}-${seq}-w2743`,
          "resync-kept-fee-b1659k.db.spec.ts",
        );
        const tenantId = (await prisma.tenant.create({ data: { slug, name: `K ${slug}` } })).id;
        tenantIds.push(tenantId);
        const user = await prisma.user.create({
          data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
        });
        const customer = await prisma.customer.create({
          data: { userId: user.id, businessName: "acme", contactName: "acme", tenantId },
        });
        const cat = o.split
          ? await prisma.trackedCategory.create({
              data: { tenantId, name: "Regulated acme", invoiceTreatment: "SEPARATE_INVOICE" },
            })
          : null;
        const product = (name: string, trackedCategoryId?: string) =>
          prisma.product.create({
            data: {
              tenantId,
              name,
              unit: "each",
              pricePerUnit: 10,
              currentStock: 90,
              ...(trackedCategoryId ? { trackedCategoryId } : {}),
            },
          });
        const main = await product("acme cola");
        const goods = [
          {
            productId: main.id,
            name: null as string | null,
            qty: 10,
            price: 10,
            cat: null as string | null,
          },
        ];
        for (const u of o.unlisted ?? []) {
          const [name, price] = typeof u === "string" ? [u, 10] : u;
          goods.push({ productId: null as any, name, qty: 1, price, cat: null });
        }
        if (cat) {
          const reg = await product("acme regulated", cat.id);
          goods.push({ productId: reg.id, name: null, qty: 2, price: 10, cat: cat.id });
        }
        const rate = o.rate ?? 0;
        taxSetting = rate ? String(rate * 100) : null;
        const sum = goods.reduce((a, g) => a + g.qty * g.price, 0);
        const order = await prisma.order.create({
          data: {
            tenantId,
            customerId: customer.id,
            status: (o.orderStatus ?? "PENDING") as any,
            subtotal: sum,
            tax: sum * rate,
            total: sum * (1 + rate),
          },
        });
        const lines: OrderItem[] = [];
        for (const g of goods)
          lines.push(
            await prisma.orderItem.create({
              data: {
                tenantId,
                orderId: order.id,
                productId: g.productId,
                ...(g.name ? { name: g.name } : {}),
                ...(g.cat ? { trackedCategoryId: g.cat } : {}),
                qty: g.qty,
                unitPrice: g.price,
                subtotal: g.qty * g.price,
                invoicedQty: g.qty,
              },
            }),
          );
        const invoice = async (mine: typeof lines, withFee: boolean) => {
          const rows: any[] = mine.map((li) => ({
            tenantId,
            orderItemId: li.id,
            productId: li.productId,
            trackedCategoryId: li.trackedCategoryId,
            description: li.name ?? "acme cola",
            qty: li.qty,
            unitPrice: li.unitPrice,
            subtotal: li.subtotal,
            taxRate: rate,
          }));
          if (withFee)
            rows.push({
              tenantId,
              description: "Delivery fee",
              qty: 1,
              unitPrice: FEE,
              subtotal: FEE,
              taxRate: rate,
            });
          const sub = rows.reduce((a, r) => a + Number(r.subtotal), 0);
          return prisma.invoice.create({
            data: {
              tenantId,
              customerId: customer.id,
              orderId: order.id,
              invoiceNumber: `INV-W2743-${randomUUID().slice(0, 8)}`,
              status: (o.invoiceStatus ?? "DRAFT") as any,
              ...(o.deposit ? { depositPercent: o.deposit } : {}),
              subtotal: sub,
              taxAmount: sub * rate,
              total: sub * (1 + rate),
              items: { create: rows },
            },
          });
        };
        const invs = cat
          ? [
              await invoice(
                lines.filter((l) => !l.trackedCategoryId),
                false,
              ),
              await invoice(
                lines.filter((l) => l.trackedCategoryId),
                true,
              ),
            ]
          : [await invoice(lines, true)];
        const fee = await prisma.invoiceItem.findFirstOrThrow({
          where: { tenantId, description: "Delivery fee" },
        });
        const who = {
          sub: user.id,
          role: "OPERATOR",
          status: "ACTIVE",
          tenantId,
          tenantSlug: slug,
        };
        const edit = (dto: any) =>
          tenantCtx.run(tenantId, () => orders.updateOrderItems(order.id, dto, who));
        /** [the live invoices' total, the order total + the fee and its tax, the fee row still there] */
        const money = async () => {
          const all = await prisma.invoice.findMany({ where: { orderId: order.id } });
          const o2 = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
          const kept = await prisma.invoiceItem.findUnique({ where: { id: fee.id } });
          return [
            all.reduce((a, i) => a + Number(i.total), 0).toFixed(2),
            (Number(o2.total) + FEE * (1 + rate)).toFixed(2),
            kept !== null,
          ];
        };
        const inTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
        const status = (dto: any) => inTenant(() => orders.changeStatus(order.id, dto, who));
        return { tenantId, order, lines, invs, main, fee, edit, money, inTenant, status };
      }

      const setup = { replaceAll: false, items: [{ name: "Setup", qty: 1, unitPrice: 20 }] };

      it("a new unlisted line: 135.00, the same fee row", async () => {
        const w = await world();
        await w.edit(setup);
        expect(await w.money()).toEqual(["135.00", "135.00", true]);
      }, 60_000);

      it("the same with 8% on goods and fee", async () => {
        const w = await world({ rate: 0.08 });
        await w.edit(setup);
        const [inv, expected, kept] = await w.money();
        expect([inv, kept]).toEqual([expected, true]);
        expect(inv).toBe("145.80");
      }, 60_000);

      it("a split sale with the fee on the second draft keeps it there", async () => {
        const w = await world({ split: true });
        await w.edit(setup);
        expect(await w.money()).toEqual(["155.00", "155.00", true]);
        const fee = await prisma.invoiceItem.findUniqueOrThrow({ where: { id: w.fee.id } });
        expect(fee.invoiceId).toBe(w.invs[1].id);
      }, 60_000);

      it("a deposit invoice keeps the fee on a quantity change: 115.00, 10 to 12 = 135.00", async () => {
        const w = await world({ invoiceStatus: "SENT", deposit: 25 });
        await w.edit({ replaceAll: false, items: [{ id: w.lines[0].id, qty: 12 }] });
        expect(await w.money()).toEqual(["135.00", "135.00", true]);
      }, 60_000);

      it("a full replace that keeps the unlisted line (a merge) keeps the fee", async () => {
        const w = await world({ unlisted: ["Setup"] });
        await w.edit({
          replaceAll: true,
          items: [
            { productId: w.main.id, qty: 12 },
            { name: "Setup", qty: 1, unitPrice: 10 },
          ],
        });
        expect(await w.money()).toEqual(["145.00", "145.00", true]);
      }, 60_000);

      it("a full replace that renames the unlisted line never keeps its old row as a fee", async () => {
        const w = await world({ unlisted: ["Setup"] });
        await w.edit({
          replaceAll: true,
          items: [
            { productId: w.main.id, qty: 10 },
            { name: "Setup charge", qty: 1, unitPrice: 10 },
          ],
        });
        const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: w.invs[0].id } });
        expect(rows.map((r) => r.description).sort()).not.toContain("Setup");
        expect(Number((await w.money())[0])).toBe(110); // as before this change: the fee is dropped
      }, 60_000);

      it("a delivered order with the fee on a DRAFT: the new line is billed, the fee kept", async () => {
        const w = await world({ orderStatus: "DELIVERED" });
        await w.edit(setup);
        expect(await w.money()).toEqual(["135.00", "135.00", true]);
      }, 60_000);

      it("a delivered order with the fee on a SENT invoice is refused, nothing written", async () => {
        const w = await world({ orderStatus: "DELIVERED", invoiceStatus: "SENT" });
        await expect(w.edit(setup)).rejects.toMatchObject({
          response: { code: "ORDER_INVOICES_NEED_REVIEW" },
        });
        expect(await w.money()).toEqual(["115.00", "115.00", true]);
      }, 60_000);

      const asLine = (name: string) => ({
        replaceAll: false,
        items: [{ name, qty: 1, unitPrice: FEE }],
      });

      it.each([
        ["Delivery fee", "Delivery Fee"],
        [" Delivery fee ", "Delivery fee"],
      ])(
        "a loose row %j and a new line %j are one charge, billed once: 115.00",
        async (row, name) => {
          const w = await world();
          await prisma.invoiceItem.update({ where: { id: w.fee.id }, data: { description: row } });
          await w.edit(asLine(name));
          expect((await w.money())[0]).toBe("115.00");
        },
        60_000,
      );

      it("the same on a delivered order: 115.00", async () => {
        const w = await world({ orderStatus: "DELIVERED" });
        await w.edit(asLine("Delivery Fee"));
        expect((await w.money())[0]).toBe("115.00");
      }, 60_000);

      it.each(["PENDING", "DELIVERED"])(
        "%s: typed 'Delivery fee' 15, then ordered 'Delivery Fee' 20: the row is that line, 120.00",
        async (orderStatus) => {
          const w = await world({ orderStatus });
          await w.edit({
            replaceAll: false,
            items: [{ name: "Delivery Fee", qty: 1, unitPrice: 20 }],
          });
          expect((await w.money())[0]).toBe("120.00");
        },
        60_000,
      );

      // The full-replace cases in the PR body (no screen sends one); "right" there is the order plus the typed fee.
      const cola = (w: { main: { id: string } }) => ({ productId: w.main.id, qty: 10 });
      const unit = (name: string, unitPrice = 10) => ({ name, qty: 1, unitPrice });
      it.each([
        ["drops Extra, keeps Setup", { unlisted: ["Extra", "Setup"] }, [unit("Setup")], "135.00"],
        ["drops the only unlisted line", { unlisted: ["Setup"] }, [], "125.00"],
        [
          "the same on a sent deposit invoice",
          { unlisted: ["Setup"], invoiceStatus: "SENT", deposit: 25 },
          [],
          "125.00",
        ],
        [
          "Setup replaced by 'Delivery fee' 20",
          { unlisted: ["Setup"] },
          [unit("Delivery fee", 20)],
          "130.00",
        ],
      ])(
        "a full replace that %s",
        async (_label, options, kept, total) => {
          const w = await world(options);
          await w.edit({ replaceAll: true, items: [cola(w), ...kept] });
          expect((await w.money())[0]).toBe(total);
        },
        60_000,
      );

      it("two genuinely different names both stay: 135.00", async () => {
        const w = await world();
        await w.edit({
          replaceAll: false,
          items: [{ name: "Delivery fees", qty: 1, unitPrice: 20 }],
        });
        expect(await w.money()).toEqual(["135.00", "135.00", true]);
      }, 60_000);

      // The lead's full-replace case (no screen sends one): the dropped line's old row stays, whatever its name.
      it('"Setup" and "setup", a full replace drops one: its old row stays, 135.00', async () => {
        const w = await world({ unlisted: ["Setup", "setup"] });
        await w.edit({
          replaceAll: true,
          items: [
            { productId: w.main.id, qty: 10 },
            { name: "Setup", qty: 1, unitPrice: 10 },
          ],
        });
        expect((await w.money())[0]).toBe("135.00");
      }, 60_000);

      it("a pending order's draft still refuses a typed fee line (400), whatever its name", async () => {
        const w = await world();
        for (const description of ["Delivery fee", "ACME COLA "])
          await expect(
            w.inTenant(() =>
              invoices.update(w.invs[0].id, {
                items: [{ description, qty: 1, unitPrice: FEE }],
              } as any),
            ),
          ).rejects.toMatchObject({ response: { code: "INVOICE_SENDS_AFTER_DELIVERY" } });
      }, 60_000);

      it("deliver, add the fee to the draft, Reopen order, add Setup: 135.00, the same fee row", async () => {
        const w = await world({ orderStatus: "CONFIRMED" });
        const draftId = w.invs[0].id;
        await prisma.invoiceItem.delete({ where: { id: w.fee.id } });
        await prisma.invoice.update({
          where: { id: draftId },
          data: { subtotal: 100, total: 100 },
        });
        await w.status({ status: "DELIVERED" });
        const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: draftId } });
        await w.inTenant(() =>
          invoices.update(draftId, {
            items: [
              ...rows.map((r) => ({
                id: r.id,
                orderItemId: r.orderItemId!,
                productId: r.productId!,
                description: r.description,
                qty: Number(r.qty),
                unitPrice: Number(r.unitPrice),
                taxRate: Number(r.taxRate),
              })),
              { description: "Delivery fee", qty: 1, unitPrice: FEE },
            ],
          } as any),
        );
        const fee = await prisma.invoiceItem.findFirstOrThrow({
          where: { invoiceId: draftId, description: "Delivery fee" },
        });
        await w.status({ status: "CONFIRMED", reason: "acme reopen" });
        await w.edit(setup);
        const all = await prisma.invoice.findMany({ where: { orderId: w.order.id } });
        expect(all.reduce((a, i) => a + Number(i.total), 0).toFixed(2)).toBe("135.00");
        expect(await prisma.invoiceItem.findUnique({ where: { id: fee.id } })).not.toBeNull();
      }, 60_000);

      describe("a typed row is a line only while no linked row bills that line", () => {
        type World = Awaited<ReturnType<typeof world>>;
        const total = async (w: World) =>
          (await prisma.invoice.findMany({ where: { orderId: w.order.id } }))
            .filter((i) => i.status !== "VOID")
            .reduce((a, i) => a + Number(i.total), 0)
            .toFixed(2);
        const names = async (w: World) =>
          (await prisma.invoiceItem.findMany({ where: { invoiceId: w.invs[0].id } }))
            .map((r) => r.description)
            .sort();
        const retype = (w: World, description: string, price = FEE) =>
          prisma.invoiceItem.update({
            where: { id: w.fee.id },
            data: { description, unitPrice: price, subtotal: price },
          });
        const goodsUp = (w: World) => ({
          replaceAll: false,
          items: [{ id: w.lines[0].id, qty: 12 }],
        });
        /** The totals `retype` changes are not on the invoice header: the next save restates it. */
        const restate = async (w: World) => {
          const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: w.invs[0].id } });
          const sum = rows.reduce((a, r) => a + Number(r.subtotal), 0);
          await prisma.invoice.update({
            where: { id: w.invs[0].id },
            data: { subtotal: sum, total: sum },
          });
        };
        const mismatch = async (w: World) =>
          orderInvoiceMismatch(
            {
              id: w.order.id,
              status: (await prisma.order.findUniqueOrThrow({ where: { id: w.order.id } })).status,
              lines: await prisma.orderItem.findMany({ where: { orderId: w.order.id } }),
            } as any,
            (await prisma.invoice.findMany({
              where: { orderId: w.order.id, status: { not: "VOID" } },
              include: { items: true },
            })) as any,
          );
        /** The owner report's page for this order, from the script itself. */
        const ownerReport = (w: World) => {
          const api = path.resolve(__dirname, "../..");
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-w2743-"));
          const finder = path.join(dir, "finder.json");
          const listed = { tenantId: w.tenantId, orderId: w.order.id, reasons: [], invoices: [] };
          fs.writeFileSync(
            finder,
            JSON.stringify({ list: [{ ...listed, orderStatus: "PENDING" }] }),
          );
          const out = path.join(dir, "local-assets", "reports");
          const res = spawnSync(
            process.execPath,
            [
              path.join(api, "scripts/report-out-of-step-detail.mjs"),
              `--orders-from=${finder}`,
              `--out=${out}`,
              "--web-base=https://acme.example",
              "--include-test-tenants",
            ],
            {
              encoding: "utf8",
              cwd: api,
              env: { ...process.env, REPORT_DATABASE_URL: process.env.DATABASE_URL },
            },
          );
          expect(res.status).toBe(0);
          const md = fs
            .readdirSync(out)
            .filter((f) => f !== "INDEX.md")
            .map((f) => fs.readFileSync(path.join(out, f), "utf8"))
            .join("");
          fs.rmSync(dir, { recursive: true, force: true });
          return md;
        };
        const voidAndBack = async (w: World) => {
          await w.inTenant(() => invoices.voidInvoice(w.invs[0].id, undefined as any));
          await w.inTenant(() => invoices.unvoidInvoice(w.invs[0].id));
        };
        /** Goods 100, a linked "Delivery Fee" and a typed row of the fee's 15.00. */
        const twoCharges = async (typedName: string, linePrice = FEE, orderStatus = "PENDING") => {
          const w = await world({ unlisted: [["Delivery Fee", linePrice]], orderStatus });
          await retype(w, typedName);
          return w;
        };

        /** The order writer adds "Setup" (a MANUAL row), then: void, order save, un-void, goods 12, deliver. */
        it.each([
          ["Install replaces Setup", "Install", false, "140.00"],
          ["Install replaces Setup, typed fee", "Install", true, "155.00"],
          ["Setup is only removed", null, false, "120.00"],
          ["Setup is only removed, typed fee", null, true, "135.00"],
        ])(
          "R-4429 a removed order line never stays as a fee: %s",
          async (_label, added, typedFee, expected) => {
            const w = await world();
            if (!typedFee) {
              await prisma.invoiceItem.delete({ where: { id: w.fee.id } });
              await restate(w);
            }
            await w.edit(setup);
            await w.inTenant(() => invoices.voidInvoice(w.invs[0].id, undefined as any));
            const setupLine = await prisma.orderItem.findFirstOrThrow({
              where: { orderId: w.order.id, name: "Setup" },
            });
            await w.edit({
              replaceAll: false,
              items: [
                { id: setupLine.id, action: "DELETE" },
                ...(added ? [{ name: added, qty: 1, unitPrice: 20 }] : []),
              ],
            });
            await w.inTenant(() => invoices.unvoidInvoice(w.invs[0].id));
            await w.edit(goodsUp(w));
            expect(await total(w)).toBe(expected);
            expect(await names(w)).not.toContain("Setup");
            await w.status({ status: "CONFIRMED" });
            await w.status({ status: "DELIVERED" });
            expect(await total(w)).toBe(expected);
            expect(await mismatch(w)).toBeNull();
          },
          60_000,
        );

        /** The same full replaces as below, on rows the order writer made (MANUAL): nothing stale stays. */
        it.each([
          ["drops the only unlisted line", "Setup", [], "115.00"],
          ["drops Extra and keeps Setup", "Extra", [["Setup", 10]], "125.00"],
          [
            "replaces Setup by the typed fee's name at 20",
            "Setup",
            [["Delivery fee", 20]],
            "120.00",
          ],
        ] as Array<[string, string, Array<[string, number]>, string]>)(
          "R-4429 a full replace that %s bills only what the order holds, and the fee",
          async (_label, dropped, kept, expected) => {
            const w = await world();
            for (const name of [dropped, ...kept.map((k) => k[0]).filter((n) => n === "Setup")])
              await w.edit({ replaceAll: false, items: [{ name, qty: 1, unitPrice: 10 }] });
            await w.edit({
              replaceAll: true,
              items: [
                { productId: w.main.id, qty: 10 },
                ...kept.map(([name, unitPrice]) => ({ name, qty: 1, unitPrice })),
              ],
            });
            expect((await w.money())[0]).toBe(expected);
          },
          60_000,
        );

        /**
         * "Delivery Fee" 15 added by the order writer (its row is MANUAL) and a second one typed on the invoice
         * (STANDARD). A full replace that still holds the fee writes the lines again, so both rows are loose. Which row
         * is then read first is not fixed; `resync-plan.spec.ts` holds both orders.
         */
        const twins = async (typed: number) => {
          const w = await world();
          await prisma.invoiceItem.delete({ where: { id: w.fee.id } });
          await restate(w);
          await w.edit({
            replaceAll: false,
            items: [{ name: "Delivery Fee", qty: 1, unitPrice: FEE }],
          });
          await prisma.invoiceItem.create({
            data: {
              tenantId: w.tenantId,
              invoiceId: w.invs[0].id,
              description: "Delivery Fee",
              qty: 1,
              unitPrice: typed,
              subtotal: typed,
            },
          });
          return w;
        };

        it.each([
          ["goods 120", 12, FEE, FEE, "150.00"],
          ["goods 120, the order's fee re-priced to 20 beside a typed 20", 12, 20, 20, "160.00"],
          ["goods 140", 14, FEE, FEE, "170.00"],
        ] as Array<[string, number, number, number, string]>)(
          "two charges of one name through a full replace (%s): each billed once",
          async (_label, qty, price, typed, expected) => {
            const w = await twins(typed);
            await w.edit({
              replaceAll: true,
              items: [
                { productId: w.main.id, qty },
                { name: "Delivery Fee", qty: 1, unitPrice: price },
              ],
            });
            expect(await total(w)).toBe(expected);
          },
          60_000,
        );

        it("the line taken off, a typed twin beside its leftover row: 120.00 plus the typed fee", async () => {
          const w = await twins(20);
          await w.edit({
            replaceAll: true,
            items: [{ productId: w.main.id, qty: 12 }],
          });
          expect(await total(w)).toBe("140.00");
        }, 60_000);

        it.each(["delivery fee", "Delivery Fee"])(
          "(b)/(c) a typed %j beside a billed line stays through two edits: 150.00, 170.00",
          async (typedName) => {
            const w = await twoCharges(typedName);
            await w.edit(goodsUp(w));
            expect(await total(w)).toBe("150.00");
            await w.edit(setup);
            expect(await total(w)).toBe("170.00");
            expect(await prisma.invoiceItem.findUnique({ where: { id: w.fee.id } })).not.toBeNull();
          },
          60_000,
        );

        it.each(["delivery fee", "Delivery Fee"])(
          "R-4429 B: a typed %j, add Setup instead: 150.00",
          async (typedName) => {
            const w = await twoCharges(typedName);
            await w.edit(setup);
            expect(await total(w)).toBe("150.00");
          },
          60_000,
        );

        it("(d) two typed rows, one unbilled line: the same amount stands for it, the other stays", async () => {
          const w = await world();
          await prisma.invoiceItem.create({
            data: {
              tenantId: w.tenantId,
              invoiceId: w.invs[0].id,
              description: "delivery FEE",
              qty: 1,
              unitPrice: 20,
              subtotal: 20,
              taxRate: 0,
            },
          });
          await w.edit({
            replaceAll: false,
            items: [{ name: "Delivery Fee", qty: 1, unitPrice: 20 }],
          });
          expect(await total(w)).toBe("135.00");
          expect(await names(w)).toEqual(["Delivery Fee", "Delivery fee", "acme cola"]);
          expect(await prisma.invoiceItem.findUnique({ where: { id: w.fee.id } })).not.toBeNull();
        }, 60_000);

        it("(e) the line's own row taken off the draft cancels that line; a later edit keeps the fee", async () => {
          const w = await world({ unlisted: [["Setup", 20]], orderStatus: "CONFIRMED" });
          await w.status({ status: "DELIVERED" });
          const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: w.invs[0].id } });
          await w.inTenant(() =>
            invoices.update(w.invs[0].id, {
              items: rows
                .filter((r) => r.description !== "Setup")
                .map((r) => ({
                  id: r.id,
                  ...(r.orderItemId ? { orderItemId: r.orderItemId } : {}),
                  ...(r.productId ? { productId: r.productId } : {}),
                  description: r.description,
                  qty: Number(r.qty),
                  unitPrice: Number(r.unitPrice),
                })),
            } as any),
          );
          const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: w.lines[1].id } });
          expect([line.status, await total(w)]).toEqual(["CANCELLED", "115.00"]);
          await w.status({ status: "CONFIRMED", reason: "acme reopen" });
          await w.edit(goodsUp(w));
          expect([await total(w), await names(w)]).toEqual([
            "135.00",
            ["Delivery fee", "acme cola"],
          ]);
        }, 60_000);

        it.each(["PENDING", "DELIVERED"])(
          "R-4429 A (%s): billed 'Delivery Fee' 20, typed 'Delivery fee' 15, goods +20: 155.00",
          async (orderStatus) => {
            const w = await twoCharges("Delivery fee", 20, orderStatus);
            await restate(w);
            expect((await w.inTenant(() => fromOrder.preview(w.invs[0].id))).newInvoiceTotal).toBe(
              135,
            );
            expect((await mismatch(w))?.high ?? false).toBe(false);
            await w.edit(goodsUp(w));
            expect(await total(w)).toBe("155.00");
          },
          60_000,
        );

        it("R-4429 A: void, then un-void still works", async () => {
          const w = await twoCharges("Delivery fee", 20);
          await restate(w);
          await voidAndBack(w);
          expect(await total(w)).toBe("135.00");
          expect(ownerReport(w)).toContain("due $120.00, billed $120.00");
        }, 60_000);

        it.each(["DELIVERED", "reopened"])(
          "R-4429 real doors (%s): deliver, type 'delivery fee' 15 beside a billed 'Delivery Fee' 10, +20: 145.00",
          async (mode) => {
            const w = await world({ unlisted: [["Delivery Fee", 10]], orderStatus: "CONFIRMED" });
            await prisma.invoiceItem.delete({ where: { id: w.fee.id } });
            await restate(w);
            await w.status({ status: "DELIVERED" });
            const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: w.invs[0].id } });
            await w.inTenant(() =>
              invoices.update(w.invs[0].id, {
                items: [
                  ...rows.map((r) => ({
                    id: r.id,
                    orderItemId: r.orderItemId!,
                    ...(r.productId ? { productId: r.productId } : {}),
                    description: r.description,
                    qty: Number(r.qty),
                    unitPrice: Number(r.unitPrice),
                  })),
                  { description: "delivery fee", qty: 1, unitPrice: FEE },
                ],
              } as any),
            );
            expect(await total(w)).toBe("125.00");
            expect(
              await w.inTenant(() => isOrderInStep(prisma.forTenant(), w.tenantId, w.order.id)),
            ).toBe(true);
            if (mode === "reopened") await w.status({ status: "CONFIRMED", reason: "acme reopen" });
            await w.edit(goodsUp(w));
            expect(await total(w)).toBe("145.00");
          },
          60_000,
        );

        it.each([20, 15])(
          "R-4429 C: the line 'Setup' lost its row, a typed 'setup' %d: preview and edit",
          async (price) => {
            const w = await world({ unlisted: [["Setup", 20]] });
            await prisma.invoiceItem.deleteMany({
              where: { tenantId: w.tenantId, orderItemId: w.lines[1].id },
            });
            await retype(w, "setup", price);
            await restate(w);
            const preview = await w.inTenant(() => fromOrder.preview(w.invs[0].id));
            expect(preview.newInvoiceTotal).toBe(120 + price);
            expect((await mismatch(w))?.high).toBe(true);
            expect(ownerReport(w)).toContain("due $120.00, billed $100.00");
            await voidAndBack(w);
            const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: w.lines[1].id } });
            expect(Number(line.invoicedQty)).toBe(0);
            await w.edit(goodsUp(w));
            expect(await total(w)).toBe("140.00");
          },
          60_000,
        );

        it("a typed row that pairs with no line stays its own row; switch off, the edit bills the line, as before W-2846", async () => {
          const w = await world({ unlisted: [["Setup", 20]] });
          await prisma.invoiceItem.deleteMany({
            where: { tenantId: w.tenantId, orderItemId: w.lines[1].id },
          });
          await retype(w, "Haulage", 20);
          await restate(w);
          await voidAndBack(w);
          await w.edit(goodsUp(w));
          expect(await total(w)).toBe("160.00");
          expect(await names(w)).toEqual(["Haulage", "Setup", "acme cola"]);
          const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: w.lines[1].id } });
          expect(Number(line.invoicedQty)).toBe(1);
        }, 60_000);

        it("R-4429 D: 'Setup' and 'setup' both lost their links: each pairs exactly, delivered edit 150.00", async () => {
          const w = await world({
            unlisted: [
              ["Setup", 20],
              ["setup", 10],
            ],
            orderStatus: "DELIVERED",
          });
          await prisma.invoiceItem.delete({ where: { id: w.fee.id } });
          await prisma.invoiceItem.updateMany({
            where: { tenantId: w.tenantId, productId: null },
            data: { orderItemId: null },
          });
          await restate(w);
          expect((await w.inTenant(() => fromOrder.preview(w.invs[0].id))).newInvoiceTotal).toBe(
            130,
          );
          expect(ownerReport(w)).toContain("due $130.00, billed $130.00");
          await w.edit(goodsUp(w));
          expect(await total(w)).toBe("150.00");
          const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: w.invs[0].id } });
          expect(rows.every((r) => r.orderItemId)).toBe(true);
        }, 60_000);
      });
    });

    describe("straddle: the mode is the ORDER's own createdAt, never the clock (W-989)", () => {
      afterEach(() => {
        mockPreTaxFrom = null;
      });
      const straddle = async (orderCreatedAt: Date) => {
        mockPreTaxFrom = new Date(Date.now() - 3_600_000); // the cutover was an hour ago
        const s = await seed("strad", { discount: 10, orderCreatedAt });
        await prisma.invoiceItem.update({ where: { id: s.fee.id }, data: { taxRate: 0.02 } });
        await editQtyTo12(s);
        await resync(s);
        await tenantCtx.run(s.tenantId, () =>
          invoices.update(s.invoiceId, { shippingFee: 2 } as any),
        );
        return figures(s.invoiceId);
      };
      it("an order created BEFORE the cutover stays LEGACY after it (9.80), and stays editable", async () => {
        const f = await straddle(new Date(Date.now() - 7_200_000));
        expect(f.slice(0, 2)).toEqual(["130.00", "9.80"]);
      }, 60_000);
      it("an order created AFTER the cutover is PRE_TAX (9.05), and stays editable", async () => {
        const f = await straddle(new Date(Date.now() - 60_000));
        expect(f.slice(0, 2)).toEqual(["130.00", "9.05"]);
      }, 60_000);
    });
  },
);

/**
 * W-2743: a charge typed on the invoice page (W-2653 on a sent sale, W-2672 on a saved draft) goes through the order, so
 * its row is linked and MANUAL. The rule that drops a loose MANUAL row must never reach it.
 */
describeDb("W-2743: a charge added on the invoice page survives the order's edits", () => {
  let h: any;
  let seq = 0;
  const created: string[] = [];
  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);
  afterAll(async () => {
    for (const tenantId of created)
      for (const model of [
        "auditLog",
        "systemConfig",
        "tenantFeatureConfig",
        "regulatedSalesLedger",
        "stockMovement",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "customer",
        "product",
        "user",
      ])
        // eslint-disable-next-line no-await-in-loop
        await h.prisma[model].deleteMany({ where: { tenantId } }).catch(() => undefined);
    for (const id of created)
      // eslint-disable-next-line no-await-in-loop
      await h.prisma.tenant.delete({ where: { id } }).catch(() => undefined);
    await h?.prisma.$disconnect();
  }, 120_000);

  async function world(extra: object) {
    const prisma: any = h.prisma;
    const slug = assertTestTenant(
      `qa-b1659k-${RUN}-door-${++seq}`,
      "resync-kept-fee-b1659k.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    created.push(tenantId);
    h.switchOn.add(tenantId);
    if ((extra as any).asDraft)
      await prisma.tenantFeatureConfig.create({
        data: { tenantId, featureKey: "invoice_edit_moves_stock", mode: "on", reason: "test" },
      });
    const user = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role,
            tenantId,
          },
        })
      ).id;
    const customer = await prisma.customer.create({
      data: {
        userId: await user("c", "CUSTOMER"),
        businessName: "acme",
        contactName: "T",
        tenantId,
      },
    });
    const product = await prisma.product.create({
      data: { name: "acme cola", unit: "ea", pricePerUnit: 10, currentStock: 100, tenantId },
    });
    const me: any = {
      sub: await user("a", "TENANT_ADMIN"),
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    const run = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    const sale: any = {
      customerId: customer.id,
      items: [{ productId: product.id, qty: 10 }],
      ...extra,
    };
    await run(() =>
      (extra as any).asDraft
        ? draftInvoiceFirstSale(
            h.orders,
            { ...sale, deliveredNow: false, idempotencyKey: randomUUID() } as any,
            me,
          )
        : h.orders.createSale(sale, me),
    );
    const inv = () =>
      prisma.invoice.findFirstOrThrow({ where: { tenantId }, include: { items: true } });
    const order = () =>
      prisma.order.findFirstOrThrow({ where: { tenantId }, include: { lineItems: true } });
    /** The invoice's total and how many charge rows it holds. */
    const read = async () => {
      const i = await inv();
      return [Number(i.total), i.items.filter((r: any) => !r.productId).length];
    };
    const body = async (added: object[], change: (r: any) => any = (r) => r) => {
      const i = await inv();
      return {
        items: [
          ...i.items.map((r: any) =>
            change({
              id: r.id,
              ...(r.productId ? { productId: r.productId } : {}),
              description: r.description,
              qty: Number(r.qty),
              unitPrice: Number(r.unitPrice),
            }),
          ),
          ...added,
        ],
        expectedUpdatedAt: i.updatedAt.toISOString(),
        expectedOrderRevisionNumber:
          (
            await prisma.orderRevision.aggregate({
              where: { orderId: i.orderId },
              _max: { revisionNumber: true },
            })
          )._max.revisionNumber ?? 0,
      } as any;
    };
    const lines = async () => (await order()).lineItems;
    const edit = async (items: object[]) =>
      run(async () => h.orders.updateOrderItems((await order()).id, { items } as any, me));
    const goods = async () => (await lines()).find((l: any) => l.productId);
    const id = (await inv()).id;
    const save = async (added: object[], change?: (r: any) => any) =>
      run(async () => h.invoicesService.update(id, await body(added, change), me));
    return { id, me, run, inv, order, read, body, lines, goods, edit, save };
  }
  const charge = { description: "Delivery", qty: 1, unitPrice: 15 };
  /** A sent sale of 100.00 with a 15.00 charge added, then voided. */
  async function voidedWithCharge() {
    const w = await world({ deliveredNow: true });
    await w.save([charge]);
    expect(await w.read()).toEqual([115, 1]);
    await w.run(() => h.invoicesService.voidInvoice(w.id, undefined));
    return { ...w, goodsId: (await w.goods()).id };
  }
  const goodsTo = (id: string, qty: number) => ({ id, qty, correctDelivered: true });

  it("sent sale: void, goods change, un-void: the charge is there once", async () => {
    const w = await voidedWithCharge();
    await w.edit([goodsTo(w.goodsId, 12)]);
    await w.run(() => h.invoicesService.unvoidInvoice(w.id));
    expect(await w.read()).toEqual([115, 1]);
    await w.edit([goodsTo(w.goodsId, 13)]);
    expect(await w.read()).toEqual([145, 1]);
  }, 120_000);

  it("sent sale: the charge taken off the order while void: off the order, and no un-void", async () => {
    const w = await voidedWithCharge();
    const added = (await w.lines()).find((l: any) => !l.productId);
    await w.edit([goodsTo(w.goodsId, 12), { id: added.id, action: "CANCEL", deliveredTo: 0 }]);
    expect(Number((await w.order()).total)).toBe(120);
    await expect(w.run(() => h.invoicesService.unvoidInvoice(w.id))).rejects.toThrow(
      /holds less than this invoice bills/,
    );
    expect((await w.inv()).status).toBe("VOID");
  }, 120_000);

  it("saved draft: the typed charge is in the preview and stays once through goods changes", async () => {
    const w = await world({ asDraft: true });
    await w.save([charge]);
    expect(await w.read()).toEqual([115, 1]);
    const goods12 = (r: any) => (r.productId ? { ...r, qty: 12 } : r);
    const seen: any = await w.run(async () =>
      h.invoicesService.previewEdit(w.id, await w.body([], goods12), w.me),
    );
    expect(seen.saleEdit.byAnswer.KEPT.totalAfter).toBe(135);
    await w.save([], goods12);
    expect(await w.read()).toEqual([135, 1]);
    await w.edit([{ id: (await w.goods()).id, qty: 13 }]);
    expect(await w.read()).toEqual([145, 1]);
  }, 120_000);
});
