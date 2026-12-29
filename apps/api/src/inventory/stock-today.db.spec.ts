/**
 * W-3414: today's right stock behaviour, kept. Owner, 2026-12-28, on the new stock design: "Make sure this is not gonna
 * break anything that is working!" Every later part must keep this file green.
 *
 * How to read a row: product A starts at 1,000 pieces; the presses run through the real services with the bodies the real
 * pages send (`buildStockTodayWorld` below); `out` is how many pieces must be gone at the end. It is worked out by hand
 * from the owner's rule and never copied from a run: adding or raising takes exactly that much, lowering or taking off gives
 * exactly that back at once, the same save again moves nothing, a return, a cancel or a void comes back once, a bill or a
 * purchase order goes up once and back down the same, a count is what was typed, a box size keeps the same real pieces.
 *
 * WORKS: right today. WRONG_TODAY: known faults, today's figure pinned beside the right one. When a fix cures a row it turns
 * red here: move it to WORKS. Never delete a row to get green. If the cure needs a new field or press, add that press as a new
 * row in WORKS; today's request keeps today's figure and stays as its own row.
 * The chains at the end press at random from a fixed seed: after every press the shelf equals the sum of the movements, and
 * which presses were accepted is compared with `testing/stock-today.chains.json`, so a change that refuses more turns red.
 *
 * 390 px: the order, invoice, return, count and stop pages build the same request at every width (one component each), so
 * there is no phone row. `npm run local:test:db`, or this file alone under `jest.db.config.js`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
  compressImage: jest.fn(),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { describeDb } from "../common/testing/db-spec";
import { bookedOutByProduct } from "../returns/returns-pieces.util";
import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import {
  buildStopDeliveries,
  fallbackShortPickLines,
  normalizeBoxesPieces,
} from "@routeflow/pricing";
import { AddonService } from "../billing/addon.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { AuditService } from "../audit/audit.service";
import { EncryptionService } from "../common/encryption.service";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { IdempotencyService } from "../common/idempotency.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { CustomersService } from "../customers/customers.service";
import { CreateEstimateDto } from "../estimates/dto/create-estimate.dto";
import { EstimatesService } from "../estimates/estimates.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { CompleteSetupDto } from "../import/dto/resolution.dto";
import { ImportService } from "../import/import.service";
import { NumberingService } from "../import/numbering.service";
import { ProductAliasService } from "../import/product-alias.service";
import { VariantResolutionService } from "../import/variant-resolution.service";
import { InvoiceSaleVoider } from "../invoices/correction/void-sale";
import { VoidSaleDto } from "../invoices/dto/void-sale.dto";
import { VoidInvoiceDto } from "../invoices/dto/void-invoice.dto";
import { RecordInvoicePaymentDto } from "../invoices/dto/create-invoice.dto";
import { UpdateInvoiceDto } from "../invoices/dto/update-invoice.dto";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import {
  INVOICE_EDIT_BEFORE_DELIVERY_KEY,
  INVOICE_EDIT_MOVES_STOCK_KEY,
} from "../invoices/invoice-led";
import { recorderOf } from "../invoices/payment-row-writer";
import { assertNoNewProductLines } from "../invoices/product-door-guard";
import { CounterSaleVoidDto } from "../orders/counter-sale/counter-sale-void.dto";
import { CounterSaleVoidService } from "../orders/counter-sale/counter-sale-void.service";
import { ChangeOrderStatusDto } from "../orders/dto/change-order-status.dto";
import { CreateOrderDto } from "../orders/dto/create-order.dto";
import { CreateSaleDto } from "../orders/dto/create-sale.dto";
import { UpdateOrderItemsDto } from "../orders/dto/update-order-items.dto";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "../orders/invoice-first-sale";
import { assertInvoiceFirstSaleDoor, plainSaleOptions } from "../orders/invoice-first-sale-gate";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { UpdateFamilyVariantsDto } from "../products/dto/family.dto";
import { UpdateProductDto } from "../products/dto/update-product.dto";
import { ProductFamiliesService } from "../products/product-families.service";
import { ProductsService } from "../products/products.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CaptureInlineReturnDto } from "../returns/dto/capture-inline-return.dto";
import { CreateReturnBodyDto } from "../returns/dto/create-return.dto";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { ReturnUndoService } from "../returns/return-undo";
import { ReturnsService } from "../returns/returns.service";
import { CompleteWithPaymentDto } from "../routes/dto/complete-with-payment.dto";
import { RoutesService } from "../routes/routes.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { CreateVendorBillDto } from "../vendor-bills/dto/create-vendor-bill.dto";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CreatePurchaseOrderDto, ReceivePurchaseOrderDto } from "./dto/create-purchase-order.dto";
import { ProductCountDto } from "./dto/product-count.dto";
import { RecordAdjustmentDto } from "./dto/record-adjustment.dto";
import { RecordPurchaseDto } from "./dto/record-purchase.dto";
import { UpsertStockCountLineDto } from "./dto/stock-count-session.dto";
import { VariantAssignDto } from "./dto/variant-assign.dto";
import { InventoryService } from "./inventory.service";

/**
 * One shop over one real database. It lives in this file because the source censuses read every non-spec file as product
 * code. No existing harness joins orders, invoices, both return forms, bills, purchase orders, counts, box sizes, routes
 * and customer delete, so this one adds the missing services to `buildInvoiceLedHarness` (orders + invoices + returns).
 *
 * Every press builds the body the named page sends (the path beside it is under apps/web) and passes it through the global
 * validation pipe and the route's DTO, so a body no page could send is a 400 here too. Quantities are pieces; the body
 * carries boxes and pieces when the page would. The jest.mock()s above are what `buildInvoiceLedHarness` asks for.
 */
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const OPENING = 1000;
/** Setup writes the two together (W-3162). */
const SWITCHES = [INVOICE_EDIT_MOVES_STOCK_KEY, INVOICE_EDIT_BEFORE_DELIVERY_KEY];
const RUN = randomUUID().slice(0, 8);
let seq = 0;

type Role = "admin" | "operator" | "driver" | "buyer";
interface ShopOptions {
  /** Product A's box size. */
  pack?: number;
  /** The invoice switch ("invoice edit moves stock"). */
  on?: boolean;
  /** Product A's opening pieces (1000). */
  opening?: number;
}

const quiet: any = new Proxy(
  {},
  { get: (_t, p) => (p === "then" || typeof p === "symbol" ? undefined : () => undefined) },
);

async function buildStockTodayWorld() {
  const h = await buildInvoiceLedHarness();
  const { prisma, tenantCtx, invoicesService, orders } = h;
  const pipe = buildGlobalValidationPipe();
  /** What the server receives of a page's JSON body. */
  const body = <T>(metatype: new () => T, json: unknown): Promise<T> =>
    pipe.transform(JSON.parse(JSON.stringify(json)), { type: "body", metatype });

  const systemConfig = new SystemConfigService(
    prisma,
    new EncryptionService({ get: () => "" } as any),
  );
  const module = await Test.createTestingModule({
    providers: [
      VendorBillsService,
      InventoryService,
      ProductsService,
      IdempotencyService,
      { provide: TenantContextService, useValue: tenantCtx },
      { provide: PrismaService, useValue: prisma },
      { provide: AuditService, useValue: { log: async () => undefined } },
      { provide: AddonService, useValue: { hasAddon: async () => false } },
      { provide: EntitlementsService, useValue: { hasFlag: async () => true } },
      entitlementAuthorityFromEntitlements,
      { provide: FeatureOverrideService, useValue: { get: async () => null } },
      { provide: PlanCatalogService, useValue: { upgradeTargetForFlag: async () => null } },
      { provide: RouteFlowGateway, useValue: quiet },
      { provide: FeatureConfigService, useValue: { getEffectiveMode: async () => "off" } },
      { provide: StockAlertService, useValue: { fireForProducts: async () => ({ notified: 0 }) } },
      { provide: PlatformConfigService, useValue: quiet },
      { provide: SystemConfigService, useValue: systemConfig },
      {
        provide: DuplicateMatchService,
        useValue: {
          normalizeNumber: (raw: string) => (raw ?? "").toUpperCase().replace(/\s+/g, ""),
          findVendorBillDuplicate: async () => null,
          findScanDuplicate: async () => null,
        },
      },
      { provide: StorageService, useValue: { presignedUrls: async () => [] } },
      { provide: ProductAliasService, useValue: quiet },
    ],
  }).compile();
  const bills = module.get(VendorBillsService);
  const inventory = module.get(InventoryService);
  const products = module.get(ProductsService);

  const ledger = h.module.get(RegulatedLedgerService);
  const commission = h.module.get(CommissionEngineService);
  const numbering = h.module.get(NumberingService);
  const credits = new CreditNotesService(prisma, quiet, ledger, commission, numbering);
  const returns = h.module.get(ReturnsService);
  const inline: any = Object.assign(Object.create(InlineReturnsService.prototype), {
    prisma,
    gateway: quiet,
    ledger,
    creditNotes: credits,
    numbering: { reserveNext: async () => `RET-${randomUUID()}` },
    addonService: { hasAddon: async () => true },
    quoteService: new InlineReturnsQuoteService(prisma, systemConfig),
    idempotency: new IdempotencyService(),
    logger: quiet,
  });
  const returnUndo = new ReturnUndoService(prisma, returns, credits, quiet);
  // The harness answers for the first invoice switch only; a real business has both.
  const featureConfig = {
    getEffectiveMode: async (tenantId: string, key: string) =>
      SWITCHES.includes(key) && h.switchOn.has(tenantId) ? "on" : "unset",
  };
  Object.assign(invoicesService, { featureConfig });
  Object.assign(returns, { creditNotes: credits });
  Object.assign(orders, {
    featureConfig,
    inventoryService: inventory,
    ledger,
    commissionEngine: commission,
  });
  const voider = new InvoiceSaleVoider(
    prisma,
    invoicesService,
    orders,
    orders.featureConfig,
    quiet,
    new IdempotencyService(),
  );
  voider.onModuleInit();
  const counterVoids = new CounterSaleVoidService(orders, invoicesService, prisma, quiet);
  const estimates = h.module.get(EstimatesService);
  const families = new ProductFamiliesService(prisma, quiet, { log: async () => undefined } as any);
  const resolution = new VariantResolutionService(prisma, products, quiet);
  const routes = new RoutesService(
    prisma,
    quiet,
    quiet,
    { notify: async () => [], notifyEvent: async () => undefined } as any,
    invoicesService,
    { get: () => undefined } as any,
    { presignedUrl: async () => "https://signed/url" } as any,
    { getEffectiveMode: async () => "off" } as any,
  );
  const customers = new CustomersService(
    prisma,
    { get: () => null } as any,
    quiet,
    quiet,
    quiet,
    { can: async () => false } as any,
    commission,
    ledger,
    quiet,
  );
  const importer = new ImportService(prisma, bills, customers, quiet, quiet, products, quiet);

  const tenantIds: string[] = [];

  async function shop(opts: ShopOptions = {}) {
    seq += 1;
    const slug = assertTestTenant(`qa-w3414-${RUN}-${seq}`, "stock-today.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(tenantId);
    if (opts.on) {
      h.switchOn.add(tenantId);
      await prisma.tenantFeatureConfig.createMany({
        data: SWITCHES.map((featureKey) => ({ tenantId, featureKey, mode: "on", reason: "seed" })),
      });
    }
    const mkUser = async (role: string, extra: object = {}) =>
      (
        await prisma.user.create({
          data: {
            email: `${role}-${slug}@example.invalid`,
            username: `${role}-${slug}`,
            role: role as never,
            tenantId,
            ...extra,
          },
        })
      ).id;
    const principal = (sub: string, role: string): any => ({
      sub,
      id: sub,
      username: role,
      role,
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    });
    const users: Record<Role, any> = {
      admin: principal(await mkUser("TENANT_ADMIN"), "TENANT_ADMIN"),
      operator: principal(
        await mkUser("OPERATOR", { deniedPermissionGroups: ["FINANCE", "CATALOG", "BAD_DEBT"] }),
        "OPERATOR",
      ),
      driver: principal(await mkUser("DRIVER"), "DRIVER"),
      buyer: principal(await mkUser("CUSTOMER"), "CUSTOMER"),
    };
    const admin = users.admin;
    const customerId = (
      await prisma.customer.create({
        data: {
          userId: users.buyer.sub,
          businessName: "Acme Retail",
          contactName: "Tester",
          tenantId,
        },
      })
    ).id;
    const driverId = (await prisma.driver.create({ data: { userId: users.driver.sub, tenantId } }))
      .id;
    const supplierId = (await prisma.supplier.create({ data: { name: "Acme Supply", tenantId } }))
      .id;
    const as = <T>(fn: () => Promise<T>): Promise<T> => tenantCtx.run(tenantId, fn);
    const opening = opts.opening ?? OPENING;

    /** apps/web/lib/product-count.ts:236 `buildCountRequest`: the box is `unit: null`, loose pieces carry their label. */
    const countParts = (pieces: number, pack: number | null) => {
      if (!pack) return [{ unit: null, quantity: pieces }];
      const t = normalizeBoxesPieces({ qty: pieces, unitsPerBox: pack });
      return [
        { unit: null, quantity: t.boxes },
        ...(t.pieces ? [{ unit: "Piece", quantity: t.pieces }] : []),
      ];
    };
    const setCount = async (
      productId: string,
      pieces: number,
      pack: number | null,
      key?: string,
      effectiveDate?: string,
    ) => {
      const dto = await body(ProductCountDto, {
        mode: "SET",
        effectiveDate,
        parts: countParts(pieces, pack),
        reason: "COUNT_CORRECTION",
      });
      return as(() => inventory.countProduct(productId, dto, admin.sub, key ?? randomUUID()));
    };
    /** A product whose opening pieces came in through the count door (no hand-written ledger row). */
    const mkProduct = async (name: string, data: object = {}, pieces = opening) => {
      const { id } = await prisma.product.create({
        data: {
          name: `${name} ${slug}`,
          sku: `${name}-${slug}`,
          unit: "ea",
          pricePerUnit: 5,
          currentStock: 0,
          tenantId,
          ...data,
        },
      });
      if (pieces) await setCount(id, pieces, null);
      return id;
    };
    const a = await mkProduct("A");
    if (opts.pack)
      await prisma.product.update({
        where: { id: a },
        data: { unitsPerBox: opts.pack, unit: "Box" },
      });
    const b = await mkProduct("B", {}, OPENING);

    const packOf = async (productId = a) => {
      const p = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
      return Number(p.unitsPerBox ?? 0) > 1 ? Number(p.unitsPerBox) : null;
    };
    const split = (qty: number, pack: number | null | undefined) =>
      pack && pack > 1 ? normalizeBoxesPieces({ qty, unitsPerBox: pack }) : null;
    const splitFields = (qty: number, pack: number | null | undefined) => {
      const t = split(qty, pack);
      return t ? { boxes: t.boxes, pieces: t.pieces } : {};
    };

    const s = {
      tenantId,
      customerId,
      a,
      b,
      as,
      prisma,
      users,
      mkProduct,
      orderId: "",
      invoiceId: "",
      runId: "",
      stopId: "",
      returnId: "",

      /** Pieces gone from the shelf since the opening count. */
      async out(productId = a) {
        const p = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
        return (productId === a ? opening : OPENING) - Number(p.currentStock);
      },

      /** Pieces gone by the movements: the shelf must say the same. */
      async moved(productId = a) {
        const sum = await prisma.stockMovement.aggregate({
          where: { productId },
          _sum: { quantity: true },
        });
        return (productId === a ? opening : OPENING) - Number(sum._sum.quantity ?? 0);
      },
      /** Pieces of A the order's live lines hold (every line the pages write is stored in pieces). */
      async onOpenOrder() {
        const lines = await prisma.orderItem.findMany({
          where: {
            orderId: s.orderId,
            productId: a,
            status: { not: "CANCELLED" },
            order: { status: { notIn: ["CANCELLED", "DRAFT"] } },
          },
        });
        return lines.reduce((sum, l) => sum + Number(l.qty), 0);
      },

      // A comes first; B rides along so A can come off without emptying the sale.
      newLines: async (qty: number) => [
        { productId: a, qty, ...splitFields(qty, await packOf()) },
        { productId: b, qty: 5 },
      ],
      // ── New order: orders/_components/CreateOrderModal.tsx:2063 (a buyer's cart names no customer) ──
      async newOrder(
        qty: number,
        o: { as?: Role; key?: string; draft?: boolean; items?: object[] } = {},
      ) {
        const user = users[o.as ?? "admin"];
        const dto = await body(CreateOrderDto, {
          ...(o.as === "buyer" ? {} : { customerId }),
          items: o.items ?? (await s.newLines(qty)),
          ...(o.draft ? { status: "DRAFT" } : {}),
        });
        const made: any = await as(() =>
          orders.create(Object.assign(dto, o.key ? { idempotencyKey: o.key } : {}), user),
        );
        s.orderId = made.id;
      },
      // ── New invoice: invoices/new/_components/use-sale-submit.ts:155 (as orders.controller.ts `sell`) ──
      async newInvoice(
        qty: number,
        o: {
          delivered?: boolean;
          asDraft?: boolean;
          key?: string;
          as?: Role;
          items?: object[];
        } = {},
      ) {
        const user = users[o.as ?? "admin"];
        const dto = await body(CreateSaleDto, {
          customerId,
          items: o.items ?? (await s.newLines(qty)),
          deliveredNow: o.delivered ?? true,
          ...(o.asDraft ? { asDraft: true } : {}),
        });
        const sale = Object.assign(dto, { idempotencyKey: o.key ?? randomUUID() });
        const { featureConfig } = orders;
        const inv: any = await as(async () => {
          await assertInvoiceFirstSaleDoor({ permissions: undefined, featureConfig, prisma }, user);
          return o.asDraft
            ? draftInvoiceFirstSale(orders, sale, user)
            : orders.createSale(sale, user, ...(await plainSaleOptions(featureConfig, user, sale)));
        });
        s.invoiceId = inv.id;
        s.orderId = inv.orderId;
      },
      /** use-sale-submit.ts, a saved draft issued (orders.controller.ts `sell/finalize`). */
      issueDraftSale: (key: string) => as(() => finalizeInvoiceFirstSale(orders, admin, key)),
      /** An order the office carried to Delivered, its invoice still a draft. */
      async deliveredDraft(qty: number) {
        await s.newInvoice(qty, { delivered: false });
        await s.deliver();
        await s.findInvoice();
      },
      async deliveredSent(qty: number) {
        await s.deliveredDraft(qty);
        await s.send();
      },
      async findInvoice() {
        const inv = await prisma.invoice.findFirstOrThrow({
          where: { orderId: s.orderId, status: { not: "VOID" } },
          orderBy: { createdAt: "desc" },
        });
        s.invoiceId = inv.id;
      },
      send: () => as(() => invoicesService.send(s.invoiceId, { principal: admin })),
      async pay(amount: number) {
        const dto = await body(RecordInvoicePaymentDto, { amount, method: "CASH" });
        return as(() =>
          invoicesService.recordPayment(s.invoiceId, dto, {
            idempotencyKey: randomUUID(),
            by: recorderOf(admin, "STAFF"),
          }),
        );
      },

      /** An order from before sales wrote stock rows: its goods are gone from the count, no row says so. */
      async beforeStockRows() {
        const gone = await prisma.stockMovement.findMany({ where: { tenantId, type: "SALE" } });
        for (const row of gone) {
          const first = await prisma.stockMovement.findFirstOrThrow({
            where: { productId: row.productId, type: { not: "SALE" } },
          });
          await prisma.stockMovement.update({
            where: { id: first.id },
            data: { quantity: { increment: row.quantity } },
          });
          await prisma.stockMovement.delete({ where: { id: row.id } });
        }
      },
      // ── Order page buttons: orders/[id]/page.tsx:710-763, :844, :1117 ──
      async status(status: string, o: { as?: Role; reason?: string } = {}) {
        const dto = await body(ChangeOrderStatusDto, {
          status,
          ...(o.reason ? { reason: o.reason } : {}),
        });
        return as(() => orders.changeStatus(s.orderId, dto, users[o.as ?? "admin"]));
      },
      /** The office records a part delivery line by line: `left` pieces of A, all of B (no web page sends it today). */
      async deliverPart(left: number) {
        await s.status("CONFIRMED");
        await s.status("OUT_FOR_DELIVERY");
        const lines = await prisma.orderItem.findMany({ where: { orderId: s.orderId } });
        const dto = await body(ChangeOrderStatusDto, {
          status: "PARTIALLY_DELIVERED",
          deliveries: lines.map((l) => ({
            orderItemId: l.id,
            quantityDelivered: l.productId === a ? left : Number(l.qty),
          })),
        });
        return as(() => orders.changeStatus(s.orderId, dto, admin));
      },
      async deliver() {
        const { status } = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
        if (status === "PENDING") await s.status("CONFIRMED");
        if (status !== "OUT_FOR_DELIVERY") await s.status("OUT_FOR_DELIVERY");
        await s.status("DELIVERED");
      },
      cancel: (by: Role = "admin") =>
        s.status("CANCELLED", { reason: "Entered by mistake", as: by }),
      /** "Reopen" on a cancelled order (lib/api/orders.ts:738). */
      uncancel: () => as(() => orders.reopenOrder(s.orderId, admin)),
      reopen: () => s.status("CONFIRMED", { reason: "Count was wrong" }),
      deleteOrder: () => as(() => orders.deleteOrder(s.orderId, admin)),
      deleteCustomer: () => as(() => customers.deleteCustomer(customerId, true)),
      /** The hourly merge of a customer's open orders; the one left is the shop's order from here on. */
      async mergeOrders() {
        await as(() => orders.forceConsolidateCustomer(customerId));
        s.orderId = (
          await prisma.order.findFirstOrThrow({ where: { tenantId, status: "PENDING" } })
        ).id;
      },

      // ── Order page lines: orders/[id]/_components/order-line-edit.tsx:470 `buildItemUpdates` ──
      async lines(): Promise<any[]> {
        const o: any = await as(() => orders.findOne(s.orderId, admin));
        return o.lineItems.filter((l: any) => l.productId === a && l.status !== "CANCELLED");
      },
      async orderSave(items: object[], by: Role = "admin") {
        const dto = await body(UpdateOrderItemsDto, { items, replaceAll: false });
        return as(() => orders.updateOrderItems(s.orderId, dto, users[by]));
      },
      /** The body of "set the nth A line to this many pieces". */
      async lineTo(qty: number, n = 0) {
        const l = (await s.lines())[n];
        return {
          id: l.id,
          action: "UPDATE",
          qty,
          ...splitFields(qty, l.boxes != null ? Number(l.unitsPerBox) : null),
          ...(l.lineEditMode === "CORRECT" ? { correctDelivered: true } : {}),
        };
      },
      lineAdd: async (qty: number) => ({
        productId: a,
        qty,
        ...splitFields(qty, await packOf()),
      }),
      async lineOff(action: "DELETE" | "CANCEL" = "DELETE", n = 0) {
        const l = (await s.lines())[n];
        return { id: l.id, action, ...(l.lineEditMode === "CORRECT" ? { deliveredTo: 0 } : {}) };
      },
      orderTo: async (qty: number, n = 0, by: Role = "admin") =>
        s.orderSave([await s.lineTo(qty, n)], by),
      orderAdd: async (qty: number, by: Role = "admin") => s.orderSave([await s.lineAdd(qty)], by),
      orderOff: async (n = 0, by: Role = "admin") =>
        s.orderSave([await s.lineOff("DELETE", n)], by),
      orderCancelLine: async (n = 0) => s.orderSave([await s.lineOff("CANCEL", n)]),
      /**
       * StampedLineAnswers.tsx:122, asked on the order page after a cut below what was handed over: "Customer has them",
       * "Never left, put back in stock", and the Undo of each.
       */
      async laterAnswer(answer: "HAS" | "NEVER_LEFT") {
        const { id, qty, deliveredQty } = (await s.lines())[0];
        const say = (item: object) => s.orderSave([{ id, ...item, deliveredReason: "Asked them" }]);
        await say(answer === "HAS" ? { customerHas: true } : { deliveredTo: Number(qty) });
        return () =>
          say(answer === "HAS" ? { customerHas: false } : { deliveredTo: Number(deliveredQty) });
      },
      /** order-line-edit.tsx:234 `substituteDtoUpdate`: another product picked on A's line. */
      async swap(substituteProductId: string, qty: number) {
        return s.orderSave([{ id: (await s.lines())[0].id, substituteProductId, qty }]);
      },
      /** lib/buyer-edit-payload.ts:6: the whole list, each kept line named; `null` = taken off, `add` = a new row. */
      async buyerSave(qty: number | null, add?: number) {
        const o: any = await as(() => orders.findOne(s.orderId, admin));
        const dto = await body(UpdateOrderItemsDto, {
          items: [
            ...o.lineItems
              .filter((l: any) => l.status !== "CANCELLED" && (l.productId !== a || qty !== null))
              .map((l: any) => ({
                productId: l.productId,
                qty: l.productId === a ? qty : Number(l.qty),
                orderItemId: l.id,
              })),
            ...(add ? [{ productId: a, qty: add }] : []),
          ],
          namesLines: true,
        });
        return as(() =>
          orders.updateOrderItems(s.orderId, dto, users.buyer, { buyerLineIds: true }),
        );
      },

      // ── Invoice page: invoices/[id]/edit/_components/edit-body.ts:178 `editBody` ──
      /**
       * `to`: the pieces of each A line in order (null = taken off, undefined = left); `add`: new A lines. `answer`: the
       * review step of a sent sale (edit/page.tsx:1599), "Back on the shelf" being its preset.
       */
      async invoiceSave(
        to: (number | null | undefined)[],
        add: number[] = [],
        o: { as?: Role; answer?: "CAME_BACK" | "KEPT" } = {},
      ) {
        const user = users[o.as ?? "admin"];
        const inv: any = await as(() => invoicesService.findOne(s.invoiceId, user));
        const pack = await packOf();
        const kept: object[] = [];
        const lowered: string[] = [];
        let n = 0;
        for (const it of inv.items) {
          const was = Number(it.qty);
          const ask = it.productId === a ? to[n++] : undefined;
          const qty = ask === undefined ? was : ask;
          if ((qty ?? 0) < was && it.orderItemId) lowered.push(it.orderItemId);
          if (qty === null) continue;
          kept.push({
            id: it.id,
            productId: it.productId,
            description: it.description,
            qty,
            unitPrice: Number(it.unitPrice),
            taxRate: Number(it.taxRate ?? 0),
            ...(it.boxes != null ? splitFields(qty, Number(it.unitsPerBox)) : {}),
          });
        }
        const dto = await body(UpdateInvoiceDto, {
          expectedUpdatedAt: new Date(inv.updatedAt).toISOString(),
          discount: Number(inv.discount ?? 0),
          shippingFee: Number(inv.shippingFee ?? 0),
          notes: inv.notes ?? "",
          terms: inv.terms ?? "",
          paymentTermsLabel: inv.paymentTermsLabel ?? "",
          referenceNumber: inv.referenceNumber ?? "",
          subject: inv.subject ?? "",
          // A draft whose order isn't delivered yet names the order's revision too (page.tsx:1074).
          ...(inv.linesEditableBeforeDelivery
            ? { expectedOrderRevisionNumber: inv.orderRevisionNumber }
            : {}),
          items: [
            ...kept,
            ...add.map((qty) => ({
              productId: a,
              description: "A",
              qty,
              unitPrice: 5,
              taxRate: 0,
              ...splitFields(qty, pack),
            })),
          ],
          ...(o.answer ? { revisionReason: "Typed wrong" } : {}),
          ...(o.answer && lowered.length
            ? {
                shippedLines: lowered.map((orderItemId) => ({ orderItemId, answer: o.answer })),
              }
            : {}),
        });
        return as(async () => {
          await assertNoNewProductLines(prisma as any, dto.items as any, s.invoiceId);
          return invoicesService.update(s.invoiceId, dto, user, {});
        });
      },

      async voidInvoice(by: Role = "admin") {
        const dto = await body(VoidInvoiceDto, { reason: "Entered by mistake" });
        return as(() => invoicesService.voidInvoice(s.invoiceId, users[by], dto));
      },
      backToDraft: () => as(() => invoicesService.revertInvoiceToDraft(s.invoiceId, admin)),
      /** The till's own mark is put on a delivered sale; the void is the till's real door (counter-sale-void.controller.ts). */
      async voidCounterSale() {
        await prisma.order.update({ where: { id: s.orderId }, data: { counterSale: true } });
        const dto = await body(CounterSaleVoidDto, { reason: "Entered by mistake" });
        return as(() => counterVoids.voidSale(s.orderId, dto, admin));
      },
      deleteInvoice: () => as(() => invoicesService.deleteInvoice(s.invoiceId, admin)),
      /** invoices/[id]/VoidSaleDialog.tsx: every shipped line answered. */
      async voidSale(answer: "CAME_BACK" | "KEPT", key: string = randomUUID()) {
        const shipped = await prisma.orderItem.findMany({
          where: { orderId: s.orderId, status: { not: "CANCELLED" } },
        });
        const dto = await body(VoidSaleDto, {
          reason: "Entered by mistake",
          shippedLines: shipped.map((l) => ({ orderItemId: l.id, answer })),
        });
        return as(() => voider.voidSale(s.invoiceId, dto, admin, key));
      },
      /** estimates: created, accepted, Convert pressed (estimates.controller.ts). */
      async estimateToInvoice(qty: number) {
        const dto = await body(CreateEstimateDto, {
          customerId,
          items: [{ productId: a, description: "A", qty, unitPrice: 5 }],
        });
        const est: any = await as(() => (estimates as any).create(dto, admin));
        await prisma.estimate.update({ where: { id: est.id }, data: { status: "ACCEPTED" } });
        const inv: any = await as(() => estimates.convertToInvoice(est.id, admin));
        s.invoiceId = inv.id;
        await s.send();
      },

      // ── Driver stop: routes/my-runs/StopSheet.tsx:289 ──
      /** The planner's rows are seeded; the visit itself is the real door. */
      async onTruck() {
        await s.status("CONFIRMED");
        const route = await prisma.route.create({ data: { name: `R ${slug}`, tenantId } });
        const routeStop = await prisma.routeStop.create({
          data: { routeId: route.id, customerId, stopNumber: 1, tenantId },
        });
        const now = new Date();
        const run = await prisma.routeRun.create({
          data: {
            routeId: route.id,
            driverId,
            status: "IN_PROGRESS",
            scheduledDate: now,
            startedAt: now,
            tenantId,
          },
        });
        const stop = await prisma.routeRunStop.create({
          data: {
            routeRunId: run.id,
            routeStopId: routeStop.id,
            customerId,
            stopNumber: 1,
            status: "IN_PROGRESS",
            tenantId,
          },
        });
        await prisma.order.update({
          where: { id: s.orderId },
          data: { status: "OUT_FOR_DELIVERY", routeRunId: run.id, routeRunStopId: stop.id },
        });
        [s.runId, s.stopId] = [run.id, stop.id];
      },
      /** `left`: pieces of A handed over; B goes in full unless the whole visit is refused (0). */
      async visit(left: number, key: string = randomUUID()) {
        const lineItems: any = await prisma.orderItem.findMany({ where: { orderId: s.orderId } });
        const lines = fallbackShortPickLines({ lineItems });
        const deliveredQtyById = Object.fromEntries(
          lines.map((l) => [l.orderItemId, l.productId === a ? left : left ? l.orderedQty : 0]),
        );
        const dto = await body(CompleteWithPaymentDto, {
          deliveries: buildStopDeliveries([{ orderId: s.orderId, lines, deliveredQtyById }]),
          ...(left ? {} : { driverNote: "Closed" }),
        });
        return as(() =>
          routes.completeWithPayment(
            s.runId,
            s.stopId,
            Object.assign(dto, { idempotencyKey: key }),
            users.driver,
          ),
        );
      },
      undoVisit: () => as(() => routes.reopenStop(s.runId, s.stopId, users.driver)),

      // ── Returns page form: returns/page.tsx:255, then Approve and Mark received (returns/[id]/page.tsx:494) ──
      async returnForm(pieces: number, o: { key?: string; receive?: boolean; line?: number } = {}) {
        const l =
          o.line !== undefined
            ? (await s.lines())[o.line]
            : await prisma.orderItem.findFirstOrThrow({
                where: { orderId: s.orderId, productId: a },
                orderBy: [{ qty: "desc" }, { createdAt: "asc" }],
              });
        const dto = await body(CreateReturnBodyDto, {
          customerId,
          orderId: s.orderId,
          reason: "EXCESS_ORDER",
          items: [
            {
              productId: a,
              orderItemId: l.id,
              ...(l.boxes != null && Number(l.unitsPerBox) > 1
                ? splitFields(pieces, Number(l.unitsPerBox))
                : { qty: pieces }),
            },
          ],
        });
        const made: any = await as(() => returns.create(dto as any, admin.sub, admin.role, o.key));
        s.returnId = made.id;
        if (o.receive === false) return;
        await as(() => returns.approve(made.id));
        await s.receiveReturn();
      },
      /** A product whose line is gone, counted in pieces (W-RET-62): the API takes it, no page sends it yet. */
      async returnPieces(qty: number) {
        const dto = await body(CreateReturnBodyDto, {
          customerId,
          orderId: s.orderId,
          reason: "EXCESS_ORDER",
          items: [{ productId: a, qty, unit: "PIECES" }],
        });
        const made: any = await as(() => returns.create(dto as any, admin.sub, admin.role));
        s.returnId = made.id;
        await as(() => returns.approve(made.id));
        await s.receiveReturn();
      },
      receiveReturn: () => as(() => returns.receive(s.returnId, admin.sub, { restock: undefined })),
      cancelReturn: (by: Role = "admin") => as(() => returns.cancel(s.returnId, users[by])),
      /** The office's buttons on returns/[id]/page.tsx, up to `status`; PROCESSED is an old return's state no button sets. */
      async returnAt(status: string, o: { keep?: boolean; notes?: string } = {}) {
        await s.returnForm(10, { receive: false });
        const data = { notes: o.notes ?? null };
        await prisma.return.update({ where: { id: s.returnId }, data });
        if (status === "PENDING") return;
        await as(() => returns.approve(s.returnId));
        if (status === "APPROVED") return;
        await as(() => returns.markInTransit(s.returnId));
        if (status === "IN_TRANSIT") return;
        await as(() => returns.receive(s.returnId, admin.sub, { restock: o.keep }));
        if (status === "PROCESSED")
          await prisma.return.update({ where: { id: s.returnId }, data: { status } });
        if (status === "REFUNDED") await s.creditReturn();
      },
      theReturn: () => prisma.return.findUniqueOrThrow({ where: { id: s.returnId } }),
      /** Both presses wait on the return's row, `first` in front; then the row is let go. */
      async bothAtOnce(first: () => Promise<unknown>, second: () => Promise<unknown>) {
        const presses: Promise<PromiseSettledResult<unknown>[]>[] = [];
        await prisma.$transaction(
          async (tx: any) => {
            await tx.$executeRaw`SELECT id FROM "Return" WHERE id = ${s.returnId} FOR UPDATE`;
            for (const press of [first, second]) {
              presses.push(Promise.allSettled([press()]));
              for (let tries = 0; ; tries += 1) {
                const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
                  SELECT count(*)::int AS n FROM pg_stat_activity
                  WHERE datname = current_database() AND wait_event_type = 'Lock'`;
                if (n >= presses.length) break;
                if (tries > 100) throw new Error("a press never reached the lock");
                await new Promise((resolve) => setTimeout(resolve, 25));
              }
            }
          },
          { timeout: 20_000 },
        );
        return (await Promise.all(presses)).map(([answer]) => answer.status);
      },
      // ── Return sheet on the order: RecordInlineReturnDialog.tsx:434 (packages/returns `buildCaptureRequest`) ──
      async returnSheet(pieces: number, key: string = randomUUID()) {
        const t = split(pieces, await packOf());
        const dto = await body(CaptureInlineReturnDto, {
          customerId,
          orderId: s.orderId,
          items: [{ productId: a, qty: 1, boxes: t?.boxes ?? 0, pieces: t?.pieces ?? pieces }],
          returnKey: key,
          reason: "EXCESS_ORDER",
          resolution: "STORE_CREDIT",
        });
        await as(() => inline.capture(dto, admin));
        s.returnId = (
          await prisma.return.findFirstOrThrow({
            where: { orderId: s.orderId },
            orderBy: { createdAt: "desc" },
          })
        ).id;
      },
      undoReturnSheet: () => as(() => inline.cancel(s.returnId, admin)),
      /** returns/[id]/page.tsx: "Refund" as a credit memo, then "Undo this return". */
      creditReturn: () =>
        as(() => returns.processRefund(s.returnId, { method: "CREDIT_NOTE" }, admin)),
      undoReturn: () => as(() => returnUndo.undo(s.returnId, admin)),

      // ── Stock pages ──
      /** inventory/_components/QuickRestockModal.tsx:135; `reference` is what its list of open orders and bills fills in. */
      async restock(
        pieces: number,
        reference?: string,
        key: string = randomUUID(),
        effectiveDate?: string,
      ) {
        const t = split(pieces, await packOf());
        const dto = await body(RecordPurchaseDto, {
          productId: a,
          unitCost: 2,
          effectiveDate,
          ...(reference ? { reference, supplierId } : {}),
          ...(t ? { boxes: t.boxes, pieces: t.pieces } : { quantity: pieces }),
        });
        return as(() => inventory.recordPurchase(dto, admin.sub, key));
      },
      /** inventory/page.tsx:180 */
      async adjust(quantity: number, key: string = randomUUID(), effectiveDate?: string) {
        const dto = await body(RecordAdjustmentDto, {
          productId: a,
          quantity,
          reason: "COUNT_CORRECTION",
          effectiveDate,
        });
        return as(() => inventory.recordAdjustment(dto, admin.sub, key));
      },
      /** products/[id]/CountAdjustModal.tsx:137, "Set to" */
      countTo: async (pieces: number, key?: string, effectiveDate?: string) =>
        setCount(a, pieces, await packOf(), key, effectiveDate),
      countOf: (productId: string, pieces: number) => setCount(productId, pieces, null),
      /** The same form, "Add" or "Remove". */
      async countBy(pieces: number, key: string = randomUUID()) {
        const dto = await body(ProductCountDto, {
          mode: "ADJUST",
          sign: pieces < 0 ? "-" : "+",
          parts: countParts(Math.abs(pieces), await packOf()),
          reason: "COUNT_CORRECTION",
        });
        return as(() => inventory.countProduct(a, dto, admin.sub, key));
      },
      /** components/inventory/StockCountTab.tsx:189: open a count, then its line saves and the commit. */
      async stockCount() {
        const started: any = await as(() => inventory.startStockCountSession({}, admin));
        const id: string = started.id ?? started.session.id;
        const line = async (json: object) => {
          const dto = await body(UpsertStockCountLineDto, {
            productId: a,
            mode: "REPLACE",
            ...json,
          });
          return as(() => inventory.upsertStockCountLine(id, dto, admin));
        };
        return {
          typed: (countedQty: number) => line({ countedQty }),
          /** "Add to existing". */
          added: (countedQty: number) => line({ countedQty, mode: "ADD" }),
          scanned: (countedQty: number) => line({ countedQty, increment: true }),
          commit: () => as(() => inventory.commitStockCountSession(id, {}, admin)),
          discard: () => as(() => inventory.discardStockCountSession(id)),
        };
      },
      /** vendor-bills/page.tsx:425 with lib/po-prefill.ts:83 `billItemFromRow` (`packSize` = the row's box size). */
      async bill(qty: number, packSize?: number, purchaseOrderId?: string) {
        const dto = await body(CreateVendorBillDto, {
          supplierId,
          ...(purchaseOrderId ? { purchaseOrderId } : {}),
          billDate: new Date().toISOString().slice(0, 10),
          items: [
            {
              description: "A",
              qty,
              unitCost: 2,
              productId: a,
              ...(packSize ? { packSize } : {}),
            },
          ],
        });
        const made: any = await as(() => bills.create(dto as any, admin.sub));
        const item = await prisma.vendorBillItem.findFirstOrThrow({
          where: { vendorBillId: made.id },
        });
        return {
          receive: (n?: number, key?: string) =>
            as(() =>
              bills.receive(
                made.id,
                n ? { items: [{ itemId: item.id, qty: n }] } : undefined,
                admin.sub,
                undefined,
                key,
              ),
            ),
          toDraft: () => as(() => bills.revertToDraft(made.id, admin.sub)),
          void: () => as(() => bills.voidBill(made.id, admin.sub, "Entered by mistake")),
        };
      },
      /** inventory/_components/purchase-orders-edit.ts:137, then purchase-orders/[id]/receive/receive-logic.ts:74 */
      async purchaseOrder(pieces: number) {
        const pack = await packOf();
        const t = split(pieces, pack);
        const dto = await body(CreatePurchaseOrderDto, {
          supplierId,
          items: [
            t
              ? {
                  productId: a,
                  packSize: pack,
                  caseCost: 24,
                  cases: t.boxes,
                  loosePieces: t.pieces,
                }
              : { productId: a, qtyOrdered: pieces, unitCost: 2 },
          ],
        });
        const po: any = await as(() => inventory.createPurchaseOrder(dto, admin.sub, randomUUID()));
        await as(() => inventory.sendPurchaseOrder(po.id));
        const item = await prisma.purchaseOrderItem.findFirstOrThrow({
          where: { poId: po.id },
        });
        return {
          id: po.id as string,
          number: po.poNumber as string,
          receive: async (receivedQty: number, damagedQty = 0, key: string = randomUUID()) => {
            const got = await body(ReceivePurchaseOrderDto, {
              items: [{ id: item.id, receivedQty, ...(damagedQty > 0 ? { damagedQty } : {}) }],
            });
            return as(() => inventory.receivePurchaseOrder(po.id, got, admin.sub, key));
          },
        };
      },
      /** lib/product-edit-unit.ts:31 and components/PackReadingAsk.tsx: the size as opened, the new one, the answer. */
      async boxSize(to: number, reading?: "box" | "piece") {
        const p = await prisma.product.findUniqueOrThrow({ where: { id: a } });
        const dto = await body(UpdateProductDto, {
          unitsPerBox: to,
          expectedUnit: p.unit,
          expectedUnitsPerBox: p.unitsPerBox,
          ...(reading ? { packReading: reading } : {}),
        });
        return as(() =>
          products.update(a, dto, {
            packPrecondition: "client",
            reparentVia: "editor",
            costVia: "STAFF",
            clientAgent: null,
            actorId: admin.sub,
            viewer: admin,
          } as any),
        );
      },
      /** lib/family-grid.ts:194 `diffVariantUpdates`: the Box size cell of A's row in the family grid. */
      async boxSizeInFamily(unitsPerBox: number) {
        const family = await mkProduct("Family", { kind: "FAMILY" }, 0);
        await prisma.product.update({
          where: { id: a },
          data: { kind: "VARIANT", parentProductId: family, variantName: "A" },
        });
        const dto = await body(UpdateFamilyVariantsDto, { update: [{ id: a, unitsPerBox }] });
        return as(() => families.updateVariants(family, dto, admin.sub));
      },
      /** lib/api/import-resolution.ts:42, "Finish setup" of a product an import made. */
      async boxSizeInSetup(unitsPerBox: number) {
        const dto = await body(CompleteSetupDto, { unitsPerBox });
        return as(() => resolution.completeSetup(a, dto));
      },
      /** Pieces of A handed to an existing variant (inventory variant-assign). */
      async toVariant(productId: string, qty: number) {
        const dto = await body(VariantAssignDto, {
          parentProductId: a,
          assignments: [{ productId, qty }],
        });
        return as(() => inventory.assignToVariants(dto, admin.sub));
      },
      /** Stock levels import: one row of A. `saved` = "Use the time this file was saved" is pressed. */
      async importStock(pieces: number, saved?: Date) {
        const file = Buffer.from(`SKU,Closing Stock\nA-${slug},${pieces}\n`);
        const done: any = await as(() =>
          importer.importInventory(
            file,
            admin.sub,
            saved && { page: { saved, leave: new Set(), time: new Set([2]) } },
          ),
        );
        if (done.errors?.length) throw new Error(done.errors.join("; "));
        return done;
      },
    };
    return s;
  }
  return { prisma, shop, tenantIds };
}
type Shop = Awaited<ReturnType<Awaited<ReturnType<typeof buildStockTodayWorld>>["shop"]>>;

interface Story {
  name: string;
  shop?: ShopOptions;
  run: (s: Shop) => Promise<unknown>;
  /** Pieces of A gone at the end, by the owner's rule. */
  out: number;
  /** Pieces of B gone; 5 when the story sold something, else 0. */
  outB?: number;
}
interface Fault extends Story {
  /** What it does today. */
  today: number;
  todayB?: number;
  ref: string;
}

/** W-3447: the customer's own words, then the one line their press adds, once. */
const ASKED_ONCE =
  /^Too many\nThe customer asked to cancel this return on [A-Z][a-z]{2} \d{1,2}, \d{4}\.$/;

/** The press is refused with this code or HTTP status, and nothing moves. */
async function refused(press: Promise<unknown>, code: string | number) {
  const e: any = await press.then(
    () => null,
    (err) => err,
  );
  expect({ code: [e?.response?.code, e?.status], message: e?.message }).toEqual({
    code: expect.arrayContaining([code]),
    message: expect.any(String),
  });
}
const KEY = "same-press";

const refusedVisit = async (s: Shop, qty: number) => {
  await s.newOrder(qty);
  await s.onTruck();
  await s.visit(0);
};
/** An order of A only, so a merge has nothing of B to add up. */
const onlyA = (s: Shop, qty: number) => s.newOrder(qty, { items: [{ productId: s.a, qty }] });
/** The open orders become one, the newest; the customer refuses it. */
const mergedRefused = async (s: Shop) => {
  await s.mergeOrders();
  await s.onTruck();
  await s.visit(0);
};
/** What the order's own stock rows say is out (a return's limit reads them). */
const rowsOut = async (s: Shop) =>
  (await bookedOutByProduct(s.prisma as never, s.orderId)).get(s.a) ?? 0;

/** One line changed in every way, through each door that can change it. */
interface Door {
  name: string;
  shop?: ShopOptions;
  start: (s: Shop, qty: number) => Promise<unknown>;
  to: (s: Shop, qty: number) => Promise<unknown>;
  off: (s: Shop) => Promise<unknown>;
  add: (s: Shop, qty: number) => Promise<unknown>;
  swap: (s: Shop, qty: number) => Promise<unknown>;
}
const orderPage = (by: "admin" | "operator"): Omit<Door, "name"> => ({
  start: (s, q) => s.newOrder(q, { as: by }),
  to: (s, q) => s.orderTo(q, 0, by),
  off: (s) => s.orderOff(0, by),
  add: (s, q) => s.orderAdd(q, by),
  swap: async (s, q) => s.orderSave([await s.lineOff(), await s.lineAdd(q)], by),
});
const invoicePage = (start: Door["start"], answer?: "CAME_BACK"): Omit<Door, "name"> => ({
  start,
  to: (s, q) => s.invoiceSave([q], [], { answer }),
  off: (s) => s.invoiceSave([null], [], { answer }),
  add: (s, q) => s.invoiceSave([], [q], { answer }),
  swap: (s, q) => s.invoiceSave([null], [q], { answer }),
});
const openInvoice: Door["start"] = async (s, q) => {
  await s.newInvoice(q, { delivered: false });
  await s.findInvoice();
};
const DOORS: Door[] = [
  { name: "order page, admin", ...orderPage("admin") },
  { name: "order page, operator with orders only", ...orderPage("operator") },
  {
    name: "buyer's order page",
    start: (s, q) => s.newOrder(q, { as: "buyer" }),
    to: (s, q) => s.buyerSave(q),
    off: (s) => s.buyerSave(null),
    add: (s, q) => s.buyerSave(null, q),
    swap: (s, q) => s.buyerSave(null, q),
  },
  {
    name: "draft invoice, not delivered, switch on",
    shop: { on: true },
    ...invoicePage(openInvoice),
  },
  {
    name: "sent invoice, delivered, switch on, came back",
    shop: { on: true },
    ...invoicePage((s, q) => s.deliveredSent(q), "CAME_BACK"),
  },
];
const CHANGES: [string, (d: Door, s: Shop) => Promise<unknown>, number][] = [
  [
    "raised twice, 144 to 200 to 210",
    async (d, s) => {
      await d.to(s, 200);
      await d.to(s, 210);
    },
    210,
  ],
  [
    "lowered twice, 144 to 48 to 30",
    async (d, s) => {
      await d.to(s, 48);
      await d.to(s, 30);
    },
    30,
  ],
  ["the same save again", async (d, s) => d.to(s, 144), 144],
  ["taken off", (d, s) => d.off(s), 0],
  [
    "taken off, then 48 added",
    async (d, s) => {
      await d.off(s);
      await d.add(s, 48);
    },
    48,
  ],
  ["taken off and 48 added in one save", (d, s) => d.swap(s, 48), 48],
  [
    "off and on three times: 144, 48, 100",
    async (d, s) => {
      await d.off(s);
      await d.add(s, 48);
      await d.off(s);
      await d.add(s, 100);
    },
    100,
  ],
];
const MATRIX: Story[] = DOORS.flatMap((d) =>
  // A buyer's page names pieces only, so a box size changes nothing in what it sends.
  (d.name.startsWith("buyer") ? [undefined] : [undefined, 12]).flatMap((pack) =>
    CHANGES.map(([name, change, out]) => ({
      name: `${d.name}${pack ? ", boxes of 12" : ""}: ${name}`,
      shop: { ...d.shop, pack },
      run: async (s: Shop) => {
        await d.start(s, 144);
        await change(d, s);
      },
      out,
    })),
  ),
);

/**
 * The panel's red lines (T numbers, works-today.md section 2): right today and easy to break by a rule that lets stock follow
 * the line. Each as single pieces, as whole boxes, and as boxes plus loose pieces.
 * T2 to T4: the Returns page itself stops a count above the line ("Cannot exceed what was ordered", lib/return-line-qty.ts:94),
 * so once the line is 6 no page sends 34; the body is the page's shape and the API takes it.
 */
const RED_LINES: [string, ShopOptions, (s: Shop, x: number) => Promise<unknown>, number][] = [
  [
    "T1 delivered 10, draft cut to 7, the same 3 returned",
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.invoiceSave([7 * x]);
      await s.returnForm(3 * x);
    },
    7,
  ],
  [
    "T2 delivered 40, draft cut to 6, 34 returned",
    {},
    async (s, x) => {
      await s.deliveredDraft(40 * x);
      await s.invoiceSave([6 * x]);
      await s.returnForm(34 * x);
    },
    6,
  ],
  [
    "T3 delivered 40, draft cut to 6, 34 returned, the last 6 returned",
    {},
    async (s, x) => {
      await s.deliveredDraft(40 * x);
      await s.invoiceSave([6 * x]);
      await s.returnForm(34 * x);
      await s.returnForm(6 * x);
    },
    0,
  ],
  [
    "T4 delivered 40, draft cut to 6, returned as 1 and 33",
    {},
    async (s, x) => {
      await s.deliveredDraft(40 * x);
      await s.invoiceSave([6 * x]);
      await s.returnForm(1 * x);
      await s.returnForm(33 * x);
    },
    6,
  ],
  [
    "T5 delivered 10, 3 returned, draft cut to 7",
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.returnForm(3 * x);
      await s.invoiceSave([7 * x]);
    },
    7,
  ],
  [
    "T6 delivered 10, 3 returned, draft cut to 7, back to 10",
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.returnForm(3 * x);
      await s.invoiceSave([7 * x]);
      await s.invoiceSave([10 * x]);
    },
    7,
  ],
  [
    "T7 delivered 10, 3 returned, draft cut to 7, up to 12",
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.returnForm(3 * x);
      await s.invoiceSave([7 * x]);
      await s.invoiceSave([12 * x]);
    },
    9,
  ],
  [
    "T8 delivered 144, all returned, line taken off, 48 added",
    {},
    async (s, x) => {
      await s.deliveredDraft(144 * x);
      await s.returnForm(144 * x);
      await s.invoiceSave([null]);
      await s.invoiceSave([], [48 * x]);
    },
    48,
  ],
  [
    "T10 sent, 3 back on the shelf by the edit, then 3 other pieces returned",
    { on: true },
    async (s, x) => {
      await s.deliveredSent(10 * x);
      await s.invoiceSave([7 * x], [], { answer: "CAME_BACK" });
      await s.returnForm(3 * x);
    },
    4,
  ],
  [
    "T9 sent, 3 kept by the customer, back to 10 on the bill",
    { on: true },
    async (s, x) => {
      await s.deliveredSent(10 * x);
      await s.invoiceSave([7 * x], [], { answer: "KEPT" });
      await s.invoiceSave([10 * x], [], { answer: "KEPT" });
    },
    10,
  ],
  [
    "T11 an admin corrects a delivered line on the order, 10 to 8, then 12",
    {},
    async (s, x) => {
      await s.newOrder(10 * x);
      await s.deliver();
      await s.reopen();
      await s.orderTo(8 * x);
      expect(await s.out()).toBe(8 * x);
      await s.orderTo(12 * x);
    },
    12,
  ],
  [
    "T15 6 of 10 delivered and still open, draft cut 10 to 8",
    {},
    async (s, x) => {
      await s.newInvoice(10 * x, { delivered: false });
      await s.deliverPart(6 * x);
      await s.findInvoice();
      await s.invoiceSave([8 * x]);
    },
    8,
  ],
  [
    "T17 billed 2 of 4 delivered, raised to 10",
    { on: true },
    async (s, x) => {
      await s.deliveredSent(4 * x);
      await s.invoiceSave([2 * x], [], { answer: "KEPT" });
      await s.invoiceSave([10 * x], [], { answer: "KEPT" });
    },
    10,
  ],
  [
    "T18 billed 6 of 10 delivered, raised to 10",
    { on: true },
    async (s, x) => {
      await s.deliveredSent(10 * x);
      await s.invoiceSave([6 * x], [], { answer: "KEPT" });
      await s.invoiceSave([10 * x], [], { answer: "KEPT" });
    },
    10,
  ],
  [
    "T19 a line of 144 taken off, the customer keeps it, 48 added",
    { on: true },
    async (s, x) => {
      await s.deliveredSent(144 * x);
      await s.invoiceSave([null], [48 * x], { answer: "KEPT" });
    },
    192,
  ],
  [
    "T20 two lines of 10 and 5: the 10 taken off and kept, the 5 raised to 8",
    { on: true },
    async (s, x) => {
      const [first, other] = await s.newLines(10 * x);
      const [second] = await s.newLines(5 * x);
      await s.newInvoice(0, { delivered: false, items: [first, second, other] });
      await s.deliver();
      await s.findInvoice();
      await s.send();
      await s.invoiceSave([null, 8 * x], [], { answer: "KEPT" });
    },
    18,
  ],
  [
    "T22 two open orders of 10 and 5 merged, raised to 16, cancelled",
    {},
    async (s, x) => {
      await s.newOrder(10 * x, { key: "one" });
      await s.newOrder(5 * x, { key: "two" });
      await s.mergeOrders();
      await s.orderTo(16 * x);
      expect(await s.out()).toBe(16 * x);
      await s.cancel();
    },
    0,
  ],
  // The attack's cases (attack.md part 1, A + its row): right today, broken by the first draft of the new design.
  [
    'A2 draft cut 10 to 7, then "Never left, put back in stock" on the order page',
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.invoiceSave([7 * x]);
      await s.reopen();
      await s.laterAnswer("NEVER_LEFT");
    },
    7,
  ],
  [
    "A2 the same, that answer undone",
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.invoiceSave([7 * x]);
      await s.reopen();
      await (
        await s.laterAnswer("NEVER_LEFT")
      )();
    },
    10,
  ],
  [
    'A2 draft cut 10 to 7, then "Customer has them" on the order page',
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.invoiceSave([7 * x]);
      await s.reopen();
      await s.laterAnswer("HAS");
    },
    10,
  ],
  [
    'A2 the same, that answer undone and "Never left" said',
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.invoiceSave([7 * x]);
      await s.reopen();
      await (
        await s.laterAnswer("HAS")
      )();
      await s.laterAnswer("NEVER_LEFT");
    },
    7,
  ],
  [
    "A3 144 taken off, 48 added, the 144 come back on the return sheet",
    {},
    async (s, x) => {
      await s.deliveredDraft(144 * x);
      await s.invoiceSave([null]);
      await s.invoiceSave([], [48 * x]);
      await s.returnSheet(144 * x);
    },
    48,
  ],
  [
    "A3 line of 10 cut to 7, its 3 recorded on the other line of 5",
    {},
    async (s, x) => {
      const [first, other] = await s.newLines(10 * x);
      const [second] = await s.newLines(5 * x);
      await s.newInvoice(0, { delivered: false, items: [first, second, other] });
      await s.deliver();
      await s.findInvoice();
      await s.invoiceSave([7 * x]);
      await s.returnForm(3 * x, { line: 1 });
    },
    12,
  ],
  [
    "A4 10 cut to 7, 2 broken pieces booked off by hand, the same 3 returned",
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.invoiceSave([7 * x]);
      await s.adjust(-2 * x);
      await s.returnForm(3 * x);
    },
    9,
  ],
  [
    "A1 100 of 144 returned, then the line taken off a sent invoice: refused today, 44 stay out",
    { on: true },
    async (s, x) => {
      await s.deliveredSent(144 * x);
      await s.returnForm(100 * x);
      await refused(s.invoiceSave([null], [], { answer: "KEPT" }), 409);
    },
    44,
  ],
  [
    "A1 line of 144 taken off, the customer keeps it, then 100 of them returned",
    { on: true },
    async (s, x) => {
      await s.deliveredSent(144 * x);
      await s.invoiceSave([null], [], { answer: "KEPT" });
      await s.returnForm(100 * x);
    },
    44,
  ],
  [
    "T12 driver leaves 100 of 144, bill saved at 100, the truck's 44 returned",
    {},
    async (s, x) => {
      await s.newOrder(144 * x);
      await s.onTruck();
      await s.visit(100 * x);
      await s.findInvoice();
      await s.invoiceSave([100 * x]);
      await s.returnForm(44 * x);
    },
    100,
  ],
  [
    "T13 driver leaves 100 of 144, the truck's 44 returned, bill saved at 100",
    {},
    async (s, x) => {
      await s.newOrder(144 * x);
      await s.onTruck();
      await s.visit(100 * x);
      await s.returnForm(44 * x);
      await s.findInvoice();
      await s.invoiceSave([100 * x]);
    },
    100,
  ],
  [
    "T16 delivered 10, 3 never left so the count is typed, draft cut to 7: the count stands",
    {},
    async (s, x) => {
      await s.deliveredDraft(10 * x);
      await s.countTo(1000 - 7 * x);
      await s.invoiceSave([7 * x]);
    },
    7,
  ],
];
const RED_LINE_STORIES: Story[] = [
  ...RED_LINES.flatMap(([name, shop, run, out]) =>
    (
      [
        ["single pieces", undefined, 1],
        ["whole boxes of 2", 2, 2],
        ["boxes of 7 plus pieces", 7, 1],
      ] as const
    ).map(([unit, pack, x]) => ({
      name: `${name} (${unit})`,
      shop: { ...shop, pack },
      run: (s: Shop) => run(s, x),
      out: out * x,
      ...(name.startsWith("T22") ? { outB: 0 } : {}),
    })),
  ),
];

const WORKS: Story[] = [
  {
    name: "A5 6 single pieces delivered, line taken off, shelf counted, the 6 come back: accepted",
    run: async (s) => {
      await s.deliveredDraft(6);
      await s.invoiceSave([null]);
      await s.countTo(994);
      await s.returnPieces(6);
    },
    out: 0,
  },
  {
    name: "A5 the same with a box of 6: refused today, the order no longer shows how it was counted",
    shop: { pack: 6 },
    run: async (s) => {
      await s.deliveredDraft(6);
      await s.invoiceSave([null]);
      await s.countTo(994);
      await refused(s.returnPieces(6), 409);
    },
    out: 6,
  },
  {
    name: "A3 an older order cut from 10 to 7, its 3 recorded while a newer order of 10 is there",
    run: async (s) => {
      await s.deliveredDraft(10);
      await s.invoiceSave([7]);
      await s.deliveredSent(10);
      await s.returnSheet(3);
    },
    out: 17,
    outB: 10,
  },
  {
    name: "A9 a counter sale, back to draft, cut from 10 to 7, the sale voided",
    run: async (s) => {
      await s.newInvoice(10);
      await s.backToDraft();
      await s.invoiceSave([7]);
      await s.voidCounterSale();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "A9 a counter sale voided",
    run: async (s) => {
      await s.newInvoice(10);
      await s.voidCounterSale();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "A10 another product picked on the line of 10: the old 10 back, the new 10 out",
    run: async (s) => {
      const other = await s.mkProduct("C");
      await s.newOrder(10);
      await s.swap(other, 10);
      expect(await s.out(other)).toBe(10);
    },
    out: 0,
  },
  ...RED_LINE_STORIES,
  ...MATRIX,

  // ── Selling ──
  {
    name: "New order, a draft: nothing leaves",
    run: (s) => s.newOrder(10, { draft: true }),
    out: 0,
    outB: 0,
  },
  {
    name: "draft order placed",
    run: async (s) => {
      await s.newOrder(10, { draft: true });
      await s.status("PENDING");
    },
    out: 10,
  },
  {
    name: "placed, set back to draft, placed again",
    run: async (s) => {
      await s.newOrder(10);
      await s.status("DRAFT", { reason: "Not sure yet" });
      await s.status("PENDING");
    },
    out: 10,
  },
  { name: "New order by a driver", run: (s) => s.newOrder(10, { as: "driver" }), out: 10 },
  {
    name: "New order, 1 box of 12 and 3 pieces",
    shop: { pack: 12 },
    run: (s) => s.newOrder(15),
    out: 15,
  },
  {
    name: "New order, 7 loose pieces of a box of 12",
    shop: { pack: 12 },
    run: (s) => s.newOrder(7),
    out: 7,
  },
  {
    name: "12 boxes lowered to 1 box and 3 pieces, then 7 pieces",
    shop: { pack: 12 },
    run: async (s) => {
      await s.newOrder(144);
      await s.orderTo(15);
      await s.orderTo(7);
    },
    out: 7,
  },
  {
    name: "New order pressed again with the same key",
    run: async (s) => {
      await s.newOrder(10, { key: KEY });
      await s.newOrder(10, { key: KEY });
    },
    out: 10,
  },
  {
    name: "New order pressed twice at once with the same key",
    run: (s) => Promise.allSettled([s.newOrder(10, { key: KEY }), s.newOrder(10, { key: KEY })]),
    out: 10,
  },
  {
    name: "two orders, two keys: both leave",
    run: async (s) => {
      await s.newOrder(10, { key: "one" });
      await s.newOrder(10, { key: "two" });
    },
    out: 20,
    outB: 10,
  },
  { name: "New invoice, delivered now", run: (s) => s.newInvoice(10), out: 10 },
  {
    name: "New invoice, delivered now, 2 boxes and 5",
    shop: { pack: 12 },
    run: (s) => s.newInvoice(29),
    out: 29,
  },
  {
    name: "New invoice, deliver later",
    run: (s) => s.newInvoice(10, { delivered: false }),
    out: 10,
  },
  {
    name: "New invoice, deliver later, then delivered: once in all",
    run: (s) => s.deliveredDraft(10),
    out: 10,
  },
  {
    name: "New invoice pressed again with the same key",
    run: async (s) => {
      await s.newInvoice(10, { key: KEY });
      await s.newInvoice(10, { key: KEY });
    },
    out: 10,
  },
  {
    name: "New invoice saved as a draft, switch on: nothing leaves",
    shop: { on: true },
    run: (s) => s.newInvoice(10, { asDraft: true, delivered: false }),
    out: 0,
    outB: 0,
  },
  {
    name: "a saved draft sale, switch on, issued: once, also when pressed again",
    shop: { on: true },
    run: async (s) => {
      await s.newInvoice(10, { asDraft: true, delivered: false, key: KEY });
      await s.issueDraftSale(KEY);
      await s.issueDraftSale(KEY).catch(() => undefined);
    },
    out: 10,
  },
  {
    name: "more than the shelf holds: saved, the count goes below zero",
    shop: { opening: 5 },
    run: (s) => s.newOrder(10),
    out: 10,
  },

  // ── Order page, the rest ──
  {
    name: "a line struck (Cancel item)",
    run: async (s) => {
      await s.newOrder(144);
      await s.orderCancelLine();
    },
    out: 0,
  },
  {
    name: "48 added beside 144",
    run: async (s) => {
      await s.newOrder(144);
      await s.orderAdd(48);
    },
    out: 192,
  },
  {
    name: "a typed product name moves no stock of A",
    run: async (s) => {
      await s.newOrder(10);
      await s.orderSave([{ name: "Odd job", qty: 3, unitPrice: 5 }]);
    },
    out: 10,
  },
  {
    name: "two people raise the same line at once to 20 and 20",
    run: async (s) => {
      await s.newOrder(10);
      await Promise.allSettled([s.orderTo(20), s.orderTo(20)]);
    },
    out: 20,
  },
  {
    name: "a delivered line lowered by the order page, switch off: refused, nothing moves",
    run: async (s) => {
      await s.newInvoice(10);
      await refused(s.orderTo(7), 409);
    },
    out: 10,
  },
  {
    name: "reopened, then corrected to 7 by an admin",
    run: async (s) => {
      await s.newOrder(10);
      await s.deliver();
      await s.reopen();
      await s.orderTo(7);
    },
    out: 7,
  },
  {
    name: "reopened, then taken off by an admin",
    run: async (s) => {
      await s.newOrder(10);
      await s.deliver();
      await s.reopen();
      await s.orderOff();
    },
    out: 0,
  },

  // ── Cancel, delete ──
  { name: "cancelled", run: (s) => s.newOrder(10).then(() => s.cancel()), out: 0, outB: 0 },
  {
    name: "cancelled, 2 boxes and 5",
    shop: { pack: 12 },
    run: (s) => s.newOrder(29).then(() => s.cancel()),
    out: 0,
    outB: 0,
  },
  {
    name: "cancelled by the buyer",
    run: (s) => s.newOrder(10, { as: "buyer" }).then(() => s.cancel("buyer")),
    out: 0,
    outB: 0,
  },
  {
    name: "cancelled twice at once",
    run: async (s) => {
      await s.newOrder(10);
      await Promise.allSettled([s.cancel(), s.cancel()]);
    },
    out: 0,
    outB: 0,
  },
  {
    name: "raised, lowered, then cancelled",
    run: async (s) => {
      await s.newOrder(10);
      await s.orderTo(40);
      await s.orderTo(25);
      await s.cancel();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "cancelled, then reopened",
    run: async (s) => {
      await s.newOrder(10);
      await s.cancel();
      await s.uncancel();
    },
    out: 10,
  },
  {
    name: "order deleted",
    run: async (s) => {
      await s.newOrder(10);
      await s.deleteOrder();
      const rows = await s.prisma.stockMovement.findMany({
        where: { productId: s.a, type: "SALE" },
        orderBy: { createdAt: "asc" },
      });
      expect(rows.map((r) => [Number(r.quantity), r.notes])).toEqual([
        [-10, expect.anything()],
        [10, "DELETE"],
      ]);
    },
    out: 0,
    outB: 0,
  },
  {
    name: "draft order deleted",
    run: (s) => s.newOrder(10, { draft: true }).then(() => s.deleteOrder()),
    out: 0,
    outB: 0,
  },
  // ── W-3410: a refused order deleted. Sure = only orders and returns since its goods left. Else as before: nothing ──
  {
    name: "refused visit, all 144 back on the truck, the order deleted from the list",
    run: async (s) => {
      await refusedVisit(s, 144);
      await s.deleteOrder();
      expect(await rowsOut(s)).toBe(0);
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10, counted with the 10 back, deleted: they don't come back twice",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countTo(OPENING);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10, all back, 5 others lost, counted, deleted: the count stands",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countTo(OPENING - 5);
      await s.deleteOrder();
    },
    out: 5,
    outB: 0,
  },
  {
    name: "refused 10, Add 4, 3 others lost, counted, deleted: the count stands",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countBy(4);
      await s.countTo(OPENING - 3);
      await s.deleteOrder();
    },
    out: 3,
    outB: 0,
  },
  ...["the first", "the second"].map((which): Story => ({
    name: `two refused orders of 10, counted with all 20 back, both deleted, ${which} one first`,
    run: async (s) => {
      await refusedVisit(s, 10);
      const first = s.orderId;
      await refusedVisit(s, 10);
      const second = s.orderId;
      await s.countTo(OPENING);
      s.orderId = which === "the first" ? first : second;
      await s.deleteOrder();
      s.orderId = which === "the first" ? second : first;
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  })),
  {
    name: "refused 10, counted in an open count, deleted, the count saved",
    run: async (s) => {
      await refusedVisit(s, 10);
      const c = await s.stockCount();
      await c.typed(OPENING);
      await s.deleteOrder();
      await c.commit();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10, counted in an open count, the count discarded, deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      const c = await s.stockCount();
      await c.typed(OPENING);
      await c.discard();
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "7 ordered, counted, 10 more ordered, merged, refused, counted with all 17 back, deleted",
    run: async (s) => {
      await onlyA(s, 7);
      await s.countTo(OPENING);
      await onlyA(s, 10);
      await mergedRefused(s);
      await s.countTo(OPENING);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "10 ordered, counted, merged into an order without the product, refused, deleted",
    run: async (s) => {
      await onlyA(s, 10);
      await s.countTo(OPENING);
      await s.newOrder(0, { items: [{ productId: s.b, qty: 1 }] });
      await mergedRefused(s);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "10 ordered, counted, merged into an order of 7, refused, deleted",
    run: async (s) => {
      await onlyA(s, 10);
      await s.countTo(OPENING);
      await onlyA(s, 7);
      await mergedRefused(s);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10 single pieces, then a first box size of 12 (pieces), deleted: 10 come back, not 120",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.boxSize(12, "piece");
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10, deleted twice at once: once",
    run: async (s) => {
      await refusedVisit(s, 10);
      const both = await Promise.allSettled([s.deleteOrder(), s.deleteOrder()]);
      expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    },
    out: 0,
    outB: 0,
  },
  // The six stories of R-4968 and R-4969: right on master, wrong at 17b102f41a.
  {
    name: 'refused 10, "Add to existing" 10 in an open count, deleted, the count saved',
    run: async (s) => {
      await refusedVisit(s, 10);
      const c = await s.stockCount();
      await c.added(10);
      await s.deleteOrder();
      await c.commit();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10, all back, 5 others lost, a stock file says so, deleted: the file stands",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.importStock(OPENING - 5);
      await s.deleteOrder();
    },
    out: 5,
    outB: 0,
  },
  {
    name: "refused 10, all back, 10 others lost, a stock file that fits, deleted: the file stands",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.importStock(OPENING - 10);
      await s.deleteOrder();
    },
    out: 10,
    outB: 0,
  },
  {
    name: "refused 10, all split to a flavor and counted there with the 10, deleted: none left on the parent",
    run: async (s) => {
      await refusedVisit(s, 10);
      const red = await s.mkProduct(
        "Red",
        { kind: "VARIANT", parentProductId: s.a, variantName: "Red" },
        0,
      );
      await s.toVariant(red, OPENING - 10);
      await s.countOf(red, OPENING);
      await s.deleteOrder();
    },
    out: OPENING,
    outB: 0,
  },
  {
    name: "refused 10, all back, a stock file saved, deleted, the file imported with its time",
    run: async (s) => {
      await refusedVisit(s, 10);
      const saved = new Date();
      await s.deleteOrder();
      await s.importStock(OPENING, saved);
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10, all back, counted, a stock file saved, deleted, the file imported with its time",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countTo(OPENING);
      const saved = new Date();
      await s.deleteOrder();
      await s.importStock(OPENING, saved);
    },
    out: 0,
    outB: 0,
  },
  // And beside them.
  {
    name: "refused 10, sent out again, refused again, deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.onTruck();
      await s.visit(0);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10, set back to Pending, saved twice as it is, deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.status("PENDING");
      await s.orderTo(10);
      await s.orderTo(10);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10, 5 of another order sold and 2 of a third one cancelled since, deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      const first = s.orderId;
      await onlyA(s, 5);
      const second = s.orderId;
      await onlyA(s, 2);
      await s.cancel();
      s.orderId = first;
      await s.deleteOrder();
      s.orderId = second;
    },
    out: 5,
    outB: 0,
  },
  {
    name: "a sent sale of 10 set back and refused, 4 returned on the next order, the refused order deleted",
    run: async (s) => {
      await s.deliveredSent(10);
      const first = s.orderId;
      await s.reopen();
      await s.status("PENDING", { reason: "Goes out again" });
      await s.onTruck();
      await s.visit(0);
      await s.newOrder(0, { items: [{ productId: s.b, qty: 1 }] });
      await s.returnSheet(4);
      expect(await s.out()).toBe(6);
      s.orderId = first;
      await s.deleteOrder();
    },
    out: 0,
    outB: 1,
  },
  // Goods put back by hand since: in the stock already.
  ...(
    [
      ["Add 10", (s) => s.countBy(10), 0],
      ["Adjust 10", (s) => s.adjust(10), 0],
      [
        '"Add to existing" 10 in a stock count',
        async (s) => {
          const c = await s.stockCount();
          await c.added(10);
          await c.commit();
        },
        0,
      ],
      ["Quick Restock 10 without a supplier", (s) => s.restock(10), 0],
      ["a stock file that has the 10 again", (s) => s.importStock(OPENING), 0],
      [
        "Add 4, then a count finds the other 6",
        (s) => s.countBy(4).then(() => s.countTo(OPENING)),
        0,
      ],
      ["Add 10, then a count that fits", (s) => s.countBy(10).then(() => s.countTo(OPENING)), 0],
      [
        "Add 10, Deliver again, refused again",
        async (s) => {
          await s.countBy(10);
          await s.onTruck();
          await s.visit(0);
        },
        0,
      ],
    ] as Array<[string, (s: Shop) => Promise<unknown>, number]>
  ).map(([what, then, out]): Story => ({
    name: `refused 10, ${what}, the order deleted`,
    run: async (s) => {
      await refusedVisit(s, 10);
      await then(s);
      await s.deleteOrder();
    },
    out,
    outB: 0,
  })),
  {
    name: "Add 10 before the order was placed, refused, deleted: other goods",
    run: async (s) => {
      await s.countBy(10);
      await refusedVisit(s, 10);
      await s.deleteOrder();
    },
    out: -10,
    outB: 0,
  },
  {
    name: "Add 10 while the order is on the truck, refused, deleted",
    run: async (s) => {
      await s.newOrder(10);
      await s.onTruck();
      await s.countBy(10);
      await s.visit(0);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10, Add 10, deleted, then a new order of 10 refused and deleted: that Add came before it",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countBy(10);
      await s.deleteOrder();
      await refusedVisit(s, 10);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "refused 10 and 10 that never left, Add 10, a count finds 10, the refused one deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      const first = s.orderId;
      await s.newOrder(10);
      await s.countBy(10);
      await s.countTo(OPENING);
      s.orderId = first;
      await s.deleteOrder();
    },
    out: 0,
  },
  // W-3036: "cancel after a received return puts the goods back twice" can't be reached: the return stops the step before it.
  {
    name: "a received return, then a step back to cancel: refused, delivered or refused at the door",
    run: async (s) => {
      await s.newOrder(10);
      await s.deliver();
      await s.returnForm(10);
      await refused(s.status("CONFIRMED", { reason: "Wrong order" }), 409);
      await expect(s.cancel()).rejects.toThrow();
      await refusedVisit(s, 10);
      await s.returnForm(10);
      await refused(s.status("CONFIRMED"), 409);
      await expect(s.cancel()).rejects.toThrow();
    },
    out: 0,
    outB: 10,
  },
  {
    name: "delivered order deleted: refused",
    run: async (s) => {
      await s.newInvoice(10);
      await refused(s.deleteOrder(), 409);
    },
    out: 10,
  },
  {
    name: "customer removed, its order open: the order stays, nothing moves",
    run: (s) => s.newOrder(10).then(() => s.deleteCustomer()),
    out: 10,
  },
  {
    name: "two open orders merged",
    run: async (s) => {
      await s.newOrder(10, { key: "one" });
      await s.newOrder(7, { key: "two" });
      await s.mergeOrders();
    },
    out: 17,
    outB: 10,
  },

  // ── Invoice page, after delivery ──
  {
    name: "draft invoice, delivered: raised 144 to 200 to 210",
    run: async (s) => {
      await s.deliveredDraft(144);
      await s.invoiceSave([200]);
      await s.invoiceSave([210]);
    },
    out: 210,
  },
  {
    name: "draft invoice, delivered: 48 added beside 144",
    run: async (s) => {
      await s.deliveredDraft(144);
      await s.invoiceSave([], [48]);
    },
    out: 192,
  },
  {
    name: "draft invoice, delivered: saved with nothing changed",
    run: async (s) => {
      await s.deliveredDraft(144);
      await s.invoiceSave([]);
    },
    out: 144,
  },
  {
    name: "sent invoice, switch off, lowered: refused, nothing moves",
    run: async (s) => {
      await s.deliveredSent(144);
      await refused(s.invoiceSave([48]), 409);
    },
    out: 144,
  },
  {
    name: "sent invoice, switch on, lowered, goods kept by the customer: still out",
    shop: { on: true },
    run: async (s) => {
      await s.deliveredSent(144);
      await s.invoiceSave([48], [], { answer: "KEPT" });
    },
    out: 144,
  },
  {
    name: "part paid, switch on, lowered, came back",
    shop: { on: true },
    run: async (s) => {
      await s.deliveredSent(144);
      await s.pay(100);
      await s.invoiceSave([48], [], { answer: "CAME_BACK" });
    },
    out: 48,
  },
  {
    name: "part paid, switch on, raised",
    shop: { on: true },
    run: async (s) => {
      await s.deliveredSent(144);
      await s.pay(100);
      await s.invoiceSave([200], [], { answer: "CAME_BACK" });
    },
    out: 200,
  },
  {
    name: "paid in full: the payment moves nothing",
    run: async (s) => {
      await s.deliveredSent(144);
      await s.pay(745);
    },
    out: 144,
  },
  {
    name: "draft invoice, not delivered, switch off: the page is told to edit the order, nothing moves",
    run: async (s) => {
      await openInvoice(s, 144);
      await refused(s.invoiceSave([48]), "INVOICE_SENDS_AFTER_DELIVERY");
    },
    out: 144,
  },
  {
    name: "invoice of an open order voided: the order still holds the goods",
    run: async (s) => {
      await openInvoice(s, 10);
      await s.voidInvoice();
    },
    out: 10,
  },
  {
    // The owner's rule: the void moves no stock, the person corrects it (W-3319 names the goods on the page).
    name: "delivered invoice voided, switch off: the goods stay out",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.voidInvoice();
    },
    out: 10,
  },
  {
    name: "Void sale, came back",
    shop: { on: true },
    run: async (s) => {
      await s.deliveredSent(10);
      await s.voidSale("CAME_BACK");
    },
    out: 0,
    outB: 0,
  },
  {
    name: "Void sale, kept by the customer",
    shop: { on: true },
    run: async (s) => {
      await s.deliveredSent(10);
      await s.voidSale("KEPT");
    },
    out: 10,
  },
  {
    name: "Void sale pressed again with the same key",
    shop: { on: true },
    run: async (s) => {
      await s.deliveredSent(10);
      await s.voidSale("CAME_BACK", KEY);
      await s.voidSale("CAME_BACK", KEY).catch(() => undefined);
    },
    out: 0,
    outB: 0,
  },

  // ── Driver ──
  {
    name: "driver delivers in full",
    run: async (s) => {
      await s.newOrder(144);
      await s.onTruck();
      await s.visit(144);
    },
    out: 144,
  },
  {
    name: "the same visit sent again with its key",
    run: async (s) => {
      await s.newOrder(144);
      await s.onTruck();
      await s.visit(144, KEY);
      await s.visit(144, KEY);
    },
    out: 144,
  },
  {
    name: "short visit, 100 of 144: the 44 are on the truck, still out",
    run: async (s) => {
      await s.newOrder(144);
      await s.onTruck();
      await s.visit(100);
    },
    out: 144,
  },
  {
    name: "short visit, 100 of 144, the truck's 44 returned",
    run: async (s) => {
      await s.newOrder(144);
      await s.onTruck();
      await s.visit(100);
      await s.returnForm(44);
    },
    out: 100,
  },
  {
    name: "T14 refused visit, the truck's 144 returned",
    run: async (s) => {
      await s.newOrder(144);
      await s.onTruck();
      await s.visit(0);
      await s.returnForm(144);
    },
    out: 0,
  },
  {
    name: "visit undone, then delivered in full",
    run: async (s) => {
      await s.newOrder(144);
      await s.onTruck();
      await s.visit(100);
      await s.undoVisit();
      await s.visit(144);
    },
    out: 144,
  },

  // ── Returns ──
  ...(["returnForm", "returnSheet"] as const).flatMap((form): Story[] => {
    const page = form === "returnForm" ? "Returns page" : "return sheet";
    const undo = form === "returnForm" ? "cancelReturn" : "undoReturnSheet";
    return [
      {
        name: `${page}: 4 of 10 back`,
        run: async (s) => {
          await s.deliveredSent(10);
          await s[form](4);
        },
        out: 6,
      },
      {
        name: `${page}: 1 box and 3 pieces of 29 back`,
        shop: { pack: 12 },
        run: async (s) => {
          await s.deliveredSent(29);
          await s[form](15);
        },
        out: 14,
      },
      {
        name: `${page}: 4 back, then undone`,
        run: async (s) => {
          await s.deliveredSent(10);
          await s[form](4);
          await s[undo]();
        },
        out: 10,
      },
      {
        name: `${page}: 4 back, undone twice at once`,
        run: async (s) => {
          await s.deliveredSent(10);
          await s[form](4);
          await Promise.allSettled([s[undo](), s[undo]()]);
        },
        out: 10,
      },
      {
        name: `${page}: 4 back, undone, 6 back`,
        run: async (s) => {
          await s.deliveredSent(10);
          await s[form](4);
          await s[undo]();
          await s[form](6);
        },
        out: 4,
      },
      {
        name: `${page}: 4 back after the invoice was paid`,
        run: async (s) => {
          await s.deliveredSent(10);
          await s.pay(75);
          await s[form](4);
        },
        out: 6,
      },
      {
        name: `${page}: box size changed 12 to 24 before 1 sold box comes back`,
        shop: { pack: 12 },
        run: async (s) => {
          await s.deliveredSent(24);
          await s.boxSize(24);
          await (form === "returnForm" ? s.returnForm(12) : s.returnSheet(12));
        },
        out: 12,
      },
    ];
  }),
  {
    name: "Returns page: asked for but not received yet",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnForm(4, { receive: false });
    },
    out: 10,
  },
  {
    name: "Returns page: 4 back, credited, then the whole return undone",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnForm(4);
      await s.creditReturn();
      await s.undoReturn();
    },
    out: 10,
  },
  {
    name: "Returns page: received twice",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnForm(4);
      await refused(s.receiveReturn(), 400);
    },
    out: 6,
  },
  // ── W-3447: the customer cancels a return; once the office has received the goods, the press only asks ──
  {
    name: "the customer cancels a return the office already received: the goods are on the shelf",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnForm(10);
      await s.cancelReturn("buyer");
    },
    out: 0,
  },
  ...(["buyer", "operator"] as const).flatMap((by) =>
    (
      [
        ["PENDING", "CANCELLED", 10],
        ["APPROVED", "CANCELLED", 10],
        ["IN_TRANSIT", "CANCELLED", 10],
        ["RECEIVED", by === "buyer" ? "RECEIVED" : "CANCELLED", by === "buyer" ? 0 : 10],
        ["PROCESSED", by === "buyer" ? "PROCESSED" : "CANCELLED", by === "buyer" ? 0 : 10],
        ["REFUNDED", "REFUNDED", 0],
      ] as const
    ).map(([from, to, out]): Story => ({
      name: `Cancel Return by the ${by === "buyer" ? "customer" : "office"} on ${from}: ${to}`,
      run: async (s) => {
        await s.deliveredSent(10);
        await s.returnAt(from, { notes: "Too many" });
        if (from === "REFUNDED") await refused(s.cancelReturn(by), 400);
        else expect(await s.cancelReturn(by)).toMatchObject({ status: to, amendedPeriod: null });
        const { status, notes } = await s.theReturn();
        expect(status).toBe(to);
        const asked = by === "buyer" && out === 0 && from !== "REFUNDED";
        expect(notes).toMatch(asked ? ASKED_ONCE : /^Too many$/);
      },
      out,
    })),
  ),
  ...(
    [
      [
        "the office resolves it: credited",
        async (s) => {
          await s.creditReturn();
          const { status, refundMethod, refundAmount } = await s.theReturn();
          expect([status, refundMethod]).toEqual(["REFUNDED", "CREDIT_NOTE"]);
          expect(Number(refundAmount)).toBe(50);
        },
        0,
      ],
      [
        "the office cancels it",
        async (s) => {
          await s.cancelReturn("operator");
          expect((await s.theReturn()).status).toBe("CANCELLED");
        },
        10,
      ],
      ["the customer presses again", async (s) => s.cancelReturn("buyer"), 0],
    ] as [string, (s: Shop) => Promise<unknown>, number][]
  ).map(([name, then, out]): Story => ({
    name: `the customer asks to cancel a received return, then ${name}`,
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnAt("RECEIVED", { notes: "Too many" });
      await s.cancelReturn("buyer");
      await then(s);
      expect((await s.theReturn()).notes).toMatch(ASKED_ONCE);
    },
    out,
  })),
  {
    name: "the customer asks twice at the same moment: one note",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnAt("RECEIVED", { notes: "Too many" });
      const press = () => s.cancelReturn("buyer");
      expect(await s.bothAtOnce(press, press)).toEqual(["fulfilled", "fulfilled"]);
      expect((await s.theReturn()).notes).toMatch(ASKED_ONCE);
    },
    out: 0,
  },
  {
    name: "the customer asks on a return whose own note is as long as the form allows",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnAt("RECEIVED", { notes: "n".repeat(2000) });
      await s.cancelReturn("buyer");
      expect((await s.theReturn()).notes).toMatch(/^n{2000}\nThe customer asked to cancel/);
    },
    out: 0,
  },
  {
    name: "received with 'not keeping these goods', the customer cancels, the office credits it",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnAt("RECEIVED", { keep: false });
      await s.cancelReturn("buyer");
      await s.creditReturn();
      expect((await s.theReturn()).creditNoteId).toBeTruthy();
    },
    out: 10,
  },
  {
    name: "the office receives while the customer cancels, the office first",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnAt("IN_TRANSIT", { notes: "Too many" });
      const both = await s.bothAtOnce(s.receiveReturn, () => s.cancelReturn("buyer"));
      expect(both).toEqual(["fulfilled", "fulfilled"]);
      const { status, notes } = await s.theReturn();
      expect(status).toBe("RECEIVED");
      expect(notes).toMatch(ASKED_ONCE);
    },
    out: 0,
  },
  {
    name: "the office receives while the customer cancels, the customer first",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnAt("IN_TRANSIT");
      const both = await s.bothAtOnce(() => s.cancelReturn("buyer"), s.receiveReturn);
      expect(both).toEqual(["fulfilled", "rejected"]);
      expect((await s.theReturn()).status).toBe("CANCELLED");
    },
    out: 10,
  },
  {
    name: "return sheet sent again with the same key",
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnSheet(4, KEY);
      await s.returnSheet(4, KEY);
    },
    out: 6,
  },
  {
    name: "4 back, switch on, then the bill raised from 10 to 12",
    shop: { on: true },
    run: async (s) => {
      await s.deliveredSent(10);
      await s.returnSheet(4);
      await s.invoiceSave([12], [], { answer: "CAME_BACK" });
    },
    out: 8,
  },

  // ── Old data ──
  {
    name: "T21 an order from before the stock rows: 10 to 12, saved again",
    run: async (s) => {
      await s.newOrder(10);
      await s.beforeStockRows();
      await s.orderTo(12);
      await s.orderTo(12);
    },
    out: 12,
  },
  {
    name: "an order from before the stock rows, cancelled",
    run: async (s) => {
      await s.newOrder(10);
      await s.beforeStockRows();
      await s.cancel();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "a line that stored no boxes (2 of a box of 12): 24 leave",
    shop: { pack: 12 },
    run: (s) => s.newOrder(2, { as: "buyer", items: [{ productId: s.a, qty: 2 }] }),
    out: 24,
    outB: 0,
  },
  {
    name: "that line raised to 3, then cancelled",
    shop: { pack: 12 },
    run: async (s) => {
      await s.newOrder(2, { as: "buyer", items: [{ productId: s.a, qty: 2 }] });
      await s.orderTo(3);
      expect(await s.out()).toBe(36);
      await s.cancel();
    },
    out: 0,
    outB: 0,
  },

  // ── Quick Restock, Count or adjust ──
  { name: "Quick Restock 100", run: (s) => s.restock(100), out: -100 },
  { name: "Quick Restock 2 boxes and 5", shop: { pack: 12 }, run: (s) => s.restock(29), out: -29 },
  {
    name: "Quick Restock lets a sale through after it",
    run: (s) => s.restock(100).then(() => s.newOrder(30)),
    out: -70,
  },
  { name: "adjust minus 5", run: (s) => s.adjust(-5), out: 5 },
  {
    name: "adjust sent again with the same key",
    run: async (s) => {
      await s.adjust(-5, KEY);
      await s.adjust(-5, KEY);
    },
    out: 5,
  },
  {
    name: "count: remove 5 sent again after a lost answer (the page's one key, W-3332)",
    run: async (s) => {
      await s.countBy(-5, KEY);
      await s.countBy(-5, KEY);
    },
    out: 5,
  },
  {
    name: "Quick Restock 100 pressed again after a lost answer (the window's one key, W-3289)",
    run: async (s) => {
      await s.restock(100, undefined, KEY);
      await s.restock(100, undefined, KEY);
    },
    out: -100,
  },
  { name: "count set to 940", run: (s) => s.countTo(940), out: 60 },
  {
    name: "count set to 78 boxes and 4 pieces",
    shop: { pack: 12 },
    run: (s) => s.countTo(940),
    out: 60,
  },
  {
    name: "count set to 940 twice",
    run: (s) => s.countTo(940).then(() => s.countTo(940)),
    out: 60,
  },
  { name: "count: remove 1 box and 3", shop: { pack: 12 }, run: (s) => s.countBy(-15), out: 15 },
  { name: "count: add 15", run: (s) => s.countBy(15), out: -15 },
  {
    name: "a count between two changes of an order, its promised goods left out of the count",
    run: async (s) => {
      await s.newOrder(144);
      await s.countTo(800);
      await s.orderTo(48);
    },
    out: 104, // 800 counted beside the promised goods, 96 of those back
  },
  {
    name: "count typed to 960 with the 10 promised goods counted in, then that order cancelled",
    run: async (s) => {
      await s.newOrder(10);
      await s.countTo(960);
      await s.cancel();
    },
    out: 30, // the request can't say the 10 were counted; 40 comes with W-3409's "Enter 950", as a row of its own
    outB: 0,
  },
  {
    name: "a count with the 144 promised goods left out, then the order cancelled",
    run: async (s) => {
      await s.newOrder(144);
      await s.countTo(800);
      await s.cancel();
    },
    out: 56,
    outB: 0,
  },
  {
    name: "stock count: 940 typed and saved",
    run: async (s) => {
      const c = await s.stockCount();
      await c.typed(940);
      await c.commit();
    },
    out: 60,
  },
  {
    name: "stock count: three scans",
    run: async (s) => {
      const c = await s.stockCount();
      await c.scanned(1);
      await c.scanned(1);
      await c.scanned(1);
      await c.commit();
    },
    out: 997,
  },
  {
    name: "T26 stock count: 30 sold after the shelf was counted stay sold",
    run: async (s) => {
      const c = await s.stockCount();
      await c.typed(940);
      await s.newOrder(30);
      await c.commit();
    },
    out: 90,
  },
  {
    name: "stock count saved twice",
    run: async (s) => {
      const c = await s.stockCount();
      await c.typed(940);
      await c.commit();
      await c.commit().catch(() => undefined);
    },
    out: 60,
  },

  // ── Buying ──
  { name: "supplier bill saved, not received", run: (s) => s.bill(50), out: 0 },
  {
    name: "supplier bill of 50 received",
    run: async (s) => (await s.bill(50)).receive(),
    out: -50,
  },
  {
    name: "supplier bill of 5 boxes received",
    shop: { pack: 12 },
    run: async (s) => (await s.bill(5, 12)).receive(),
    out: -60,
  },
  {
    name: "supplier bill received in two parts, 20 then the rest",
    run: async (s) => {
      const bill = await s.bill(50);
      await bill.receive(20);
      await bill.receive();
    },
    out: -50,
  },
  {
    name: "supplier bill received twice at once",
    run: async (s) => {
      const bill = await s.bill(50);
      await Promise.allSettled([bill.receive(undefined, KEY), bill.receive(undefined, KEY)]);
    },
    out: -50,
  },
  {
    name: "supplier bill received, back to draft",
    run: async (s) => {
      const bill = await s.bill(50);
      await bill.receive();
      await bill.toDraft();
    },
    out: 0,
  },
  {
    name: "supplier bill received, back to draft, received again",
    run: async (s) => {
      const bill = await s.bill(50);
      await bill.receive();
      await bill.toDraft();
      await bill.receive();
    },
    out: -50,
  },
  {
    name: "supplier bill received, then voided",
    run: async (s) => {
      const bill = await s.bill(50);
      await bill.receive();
      await bill.void();
    },
    out: 0,
  },
  {
    name: "supplier bill received, back to draft after 4 were sold: only the bill's 50 go",
    run: async (s) => {
      const bill = await s.bill(50);
      await bill.receive();
      await s.newOrder(4);
      await bill.toDraft();
    },
    out: 4,
  },
  { name: "purchase order sent, not received", run: (s) => s.purchaseOrder(100), out: 0 },
  {
    name: "purchase order received",
    run: async (s) => (await s.purchaseOrder(100)).receive(100),
    out: -100,
  },
  {
    name: "purchase order of 8 boxes and 4 received",
    shop: { pack: 12 },
    run: async (s) => (await s.purchaseOrder(100)).receive(100),
    out: -100,
  },
  {
    name: "purchase order received, 10 of 100 broken",
    run: async (s) => (await s.purchaseOrder(100)).receive(100, 10),
    out: -90,
  },
  {
    name: "purchase order received in two parts",
    run: async (s) => {
      const po = await s.purchaseOrder(100);
      await po.receive(60);
      await po.receive(40);
    },
    out: -100,
  },
  {
    name: "purchase order receipt sent again with its key",
    run: async (s) => {
      const po = await s.purchaseOrder(100);
      await po.receive(60, 0, KEY);
      await po.receive(60, 0, KEY);
    },
    out: -60,
  },
  {
    name: "purchase order received, then its own tied bill received: once",
    run: async (s) => {
      const po = await s.purchaseOrder(100);
      await po.receive(100);
      const bill = await s.bill(100, undefined, po.id);
      await bill.receive();
    },
    out: -100,
  },
  {
    name: "stock file older than nothing: sets 940",
    run: (s) => s.importStock(940),
    out: 60,
  },
  {
    name: "the same stock file loaded twice",
    run: (s) => s.importStock(940).then(() => s.importStock(940)),
    out: 60,
  },
  {
    name: "a stock file of 1,000 made this morning, loaded after 15 were sold, its time pressed (F7)",
    run: async (s) => {
      const saved = new Date();
      await s.newOrder(15);
      await s.importStock(1000, saved);
    },
    out: 15,
  },
  {
    name: "the same file without the press: the file's figure, both figures shown before Import",
    run: async (s) => {
      await s.newOrder(15);
      await s.importStock(1000);
    },
    out: 0,
  },

  // ── Box size ──
  { name: "first box size, stock already in pieces", run: (s) => s.boxSize(12, "piece"), out: 0 },
  {
    name: "first box size, 5 boxes on the shelf: 60 pieces",
    shop: { opening: 5 },
    run: (s) => s.boxSize(12, "box"),
    out: -55,
  },
  {
    name: "first box size with nothing said: refused",
    run: (s) => refused(s.boxSize(12), "PACK_READING_REQUIRED"),
    out: 0,
  },
  {
    name: "box size corrected 12 to 24: the pieces stay",
    shop: { pack: 12 },
    run: (s) => s.boxSize(24),
    out: 0,
  },
  {
    name: "sold 2 boxes of 12, box size now 24, order cancelled",
    shop: { pack: 12 },
    run: async (s) => {
      await s.newOrder(24);
      await s.boxSize(24);
      await s.cancel();
    },
    out: 0,
    outB: 0,
  },
  {
    name: "sold 4 boxes of 12, box size now 24, lowered to 2 of those boxes",
    shop: { pack: 12 },
    run: async (s) => {
      await s.newOrder(48);
      await s.boxSize(24);
      await s.orderTo(24);
    },
    out: 24,
  },
];

const WRONG_TODAY: Fault[] = [
  // W-3410: not sure what is on the shelf, so the delete moves nothing, as before.
  {
    name: "refused 10, counted with 5 not back yet, deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countTo(OPENING - 5);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: 5,
    ref: "W-3410",
  },
  {
    name: "refused 10, counted with none back yet, deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countTo(OPENING - 10);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: 10,
    ref: "W-3410",
  },
  {
    name: "refused 2 boxes of 12 and 6 pieces, counted with one box back, deleted",
    shop: { pack: 12 },
    run: async (s) => {
      await refusedVisit(s, 30);
      await s.countTo(OPENING - 18);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: 18,
    ref: "W-3410",
  },
  {
    name: "refused 10, counted in an open count, deleted, the count discarded",
    run: async (s) => {
      await refusedVisit(s, 10);
      const c = await s.stockCount();
      await c.typed(OPENING);
      await s.deleteOrder();
      await c.discard();
    },
    out: 0,
    outB: 0,
    today: 10,
    ref: "W-3410",
  },
  {
    name: "orders of 7 and 10 merged, refused, deleted: the merge moves no stock rows, so its 7 stay out",
    run: async (s) => {
      await onlyA(s, 7);
      await onlyA(s, 10);
      await mergedRefused(s);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: 7,
    ref: "W-3410",
  },
  {
    name: "refused 10, 4 of them put back with Add, deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countBy(4);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: 6,
    ref: "W-3410, step 2b",
  },
  {
    name: "refused 2 boxes of 12 and 6 pieces, 1 box put back with Add, deleted",
    shop: { pack: 12 },
    run: async (s) => {
      await refusedVisit(s, 30);
      await s.countBy(12);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: 18,
    ref: "W-3410, step 2b",
  },
  {
    name: "refused 10, 10 others bought (Quick Restock with a supplier), deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.restock(10, "Walk-in");
      await s.deleteOrder();
    },
    out: -10,
    outB: 0,
    today: 0,
    ref: "W-3410, step 2b",
  },
  {
    name: "refused 10, Add 10 by mistake, Remove 10, deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countBy(10);
      await s.countBy(-10);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: 10,
    ref: "W-3410, step 2b",
  },
  {
    name: "refused 10, Add 50 others, deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.countBy(50);
      await s.deleteOrder();
    },
    out: -50,
    outB: 0,
    today: -40,
    ref: "W-3410, step 2b",
  },
  {
    name: "refused 10, the 10 broken and taken off by hand, deleted: taken twice",
    run: async (s) => {
      await refusedVisit(s, 10);
      await s.adjust(-10);
      await s.deleteOrder();
    },
    out: 10,
    outB: 0,
    today: 20,
    ref: "W-3410, step 2b",
  },
  {
    name: "two refused orders of 10, 10 put back with Add, both deleted",
    run: async (s) => {
      await refusedVisit(s, 10);
      const first = s.orderId;
      await refusedVisit(s, 10);
      await s.countBy(10);
      await s.deleteOrder();
      s.orderId = first;
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: 10,
    ref: "W-3410, step 2b",
  },
  // Right on master, where the refused order's missing 10 hide the cancel's 10 too many. Right here only with the cure of a
  // cancel after a Set (stock step 3), and W-3410 goes live with it, never before: then both rows move to WORKS.
  {
    name: "A: 10 never left the shop, counted, cancelled; then 10 others refused, back and deleted",
    run: async (s) => {
      await onlyA(s, 10);
      await s.countTo(OPENING);
      await s.cancel();
      await refusedVisit(s, 10);
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: -10,
    ref: "only with the cancel cure",
  },
  {
    name: "B: 10 never left the shop, counted; 10 others refused and back, the first ones cancelled, the refused order deleted",
    run: async (s) => {
      await onlyA(s, 10);
      const first = s.orderId;
      await s.countTo(OPENING);
      await refusedVisit(s, 10);
      const refusedOrder = s.orderId;
      s.orderId = first;
      await s.cancel();
      s.orderId = refusedOrder;
      await s.deleteOrder();
    },
    out: 0,
    outB: 0,
    today: -10,
    ref: "only with the cancel cure",
  },
  // ── The blind audit's five ──
  {
    name: "one delivery received on its purchase order and on a bill nobody tied to it",
    run: async (s) => {
      await (await s.purchaseOrder(100)).receive(100);
      await (await s.bill(100)).receive();
    },
    out: -100,
    today: -200,
    ref: "audit-blind F11",
  },
  {
    name: "Quick Restock with the open purchase order picked, then that order received",
    run: async (s) => {
      const po = await s.purchaseOrder(100);
      await s.restock(100, po.number);
      await po.receive(100);
    },
    out: -100,
    today: -200,
    ref: "audit-blind F6",
  },
  {
    name: "first box size typed in the family grid: 5 boxes stay 5",
    shop: { opening: 5 },
    run: (s) => s.boxSizeInFamily(12),
    out: -55,
    today: 0,
    ref: "audit-blind F5",
  },
  {
    name: "first box size typed in Finish setup: 5 boxes stay 5",
    shop: { opening: 5 },
    run: (s) => s.boxSizeInSetup(12),
    out: -55,
    today: 0,
    ref: "audit-blind F5",
  },
  {
    name: "count set to 940, 4 sold, the same count sent again",
    run: async (s) => {
      await s.countTo(940, KEY);
      await s.newOrder(4);
      await s.countTo(940, KEY); // the page sends its one key; the server doesn't read it for a Set yet (W-3420)
    },
    out: 64,
    today: 60,
    ref: "audit-blind F4, W-3420",
  },
  {
    name: "sold 5 pieces, first box size (pieces), order cancelled",
    run: async (s) => {
      await s.newOrder(5);
      await s.boxSize(12, "piece");
      await s.cancel();
    },
    out: 0,
    outB: 0,
    today: -55,
    ref: "W-3357",
  },
  {
    name: "T23 10 single pieces delivered, box size 12 set as Pieces, draft cut to 7: never 36 back",
    run: async (s) => {
      await s.deliveredDraft(10);
      await s.boxSize(12, "piece");
      await s.invoiceSave([7]);
    },
    out: 7,
    today: 10,
    ref: "T23, W-3158",
  },

  // ── The audit's others ──
  {
    name: "estimate turned into an invoice and sent",
    run: (s) => s.estimateToInvoice(20),
    out: 20,
    today: 0,
    ref: "audit-blind F2, W-2607",
  },
  {
    name: "a scan of 3 sent again after a lost answer",
    run: async (s) => {
      const c = await s.stockCount();
      await c.scanned(3);
      await c.scanned(3);
      await c.commit();
    },
    out: 997,
    today: 994,
    ref: "audit-blind F3",
  },
  {
    name: "30 pieces split to a variant, sent again after a lost answer",
    run: async (s) => {
      const red = await s.mkProduct(
        "Red",
        { kind: "VARIANT", parentProductId: s.a, variantName: "Red" },
        0,
      );
      await s.toVariant(red, 30);
      await s.toVariant(red, 30);
    },
    out: 30,
    today: 60,
    ref: "audit-blind F15",
  },

  {
    name: "1 box of 24 added on an open page while the box size becomes 12",
    shop: { pack: 24 },
    run: async (s) => {
      await s.newOrder(24);
      const added = await s.lineAdd(24);
      await s.boxSize(12);
      await s.orderSave([added]);
    },
    out: 48,
    today: 36,
    ref: "census A C-2, W-3432",
  },

  {
    name: "100 pieces bought, 8 boxes of 5 sold before any box size, then the size answered Boxes",
    shop: { opening: 100 },
    run: async (s) => {
      await s.newOrder(8);
      await s.boxSize(5, "box");
    },
    out: 40,
    today: -360,
    ref: "causes-proven 1",
  },
  {
    name: "6 boxes sold at 2 a box, the box always held 5 and is corrected",
    shop: { pack: 2, opening: 100 },
    run: async (s) => {
      await s.newOrder(12);
      await s.boxSize(5);
    },
    out: 30,
    today: 12,
    ref: "causes-proven 4, W-3433",
  },

  {
    name: "10 cut to 7 on the draft, the same 3 returned, that return undone",
    run: async (s) => {
      await s.deliveredDraft(10);
      await s.invoiceSave([7]);
      await s.returnForm(3);
      await s.cancelReturn();
    },
    out: 7,
    today: 10,
    ref: "attack A7, W-3158",
  },

  // ── A draft invoice of a delivered order: what is taken off or lowered never comes back (R-612; W-3158, W-2170) ──
  ...(
    [
      ["taken off", async (s) => s.invoiceSave([null]), 0, 144],
      [
        "taken off, then 48 added",
        async (s) => {
          await s.invoiceSave([null]);
          await s.invoiceSave([], [48]);
        },
        48,
        192,
      ],
      ["taken off and 48 added in one save", async (s) => s.invoiceSave([null], [48]), 48, 144],
      [
        "48 added first, then the 144 taken off",
        async (s) => {
          await s.invoiceSave([], [48]);
          await s.invoiceSave([null]);
        },
        48,
        192,
      ],
      [
        "off and on: 144, 48, 100",
        async (s) => {
          await s.invoiceSave([null]);
          await s.invoiceSave([], [48]);
          await s.invoiceSave([null]);
          await s.invoiceSave([], [100]);
        },
        100,
        292,
      ],
      ["lowered 144 to 48", async (s) => s.invoiceSave([48]), 48, 144],
      [
        "100 returned, then the line taken off",
        async (s) => {
          await s.returnForm(100);
          await s.invoiceSave([null]);
        },
        0,
        44,
      ],
    ] as [string, (s: Shop) => Promise<unknown>, number, number][]
  ).map(([name, change, out, today]) => ({
    name: `draft invoice, delivered: ${name}`,
    run: async (s: Shop) => {
      await s.deliveredDraft(144);
      await change(s);
    },
    out,
    today,
    ref: "W-3158",
  })),
];

/** mulberry32: the same presses on every machine, forever. */
function dice(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}
type Press = [string, (s: Shop, qty: number) => Promise<unknown>];
const ANY_TIME: Press[] = [
  ["restock", (s, q) => s.restock(q)],
  ["adjust -", (s, q) => s.adjust(-q)],
  ["count +", (s, q) => s.countBy(q)],
  ["bill received", async (s, q) => (await s.bill(q)).receive()],
];
const OPEN: Press[] = [
  ["order line to", (s, q) => s.orderTo(q)],
  ["order line to", (s, q) => s.orderTo(q)],
  ["order line off", (s) => s.orderOff()],
  ["order line added", (s, q) => s.orderAdd(q)],
  ["buyer line to", (s, q) => s.buyerSave(q)],
  ["cancel", (s) => s.cancel()],
  ["placed again", (s) => s.status("PENDING")],
  ["reopened after a cancel", (s) => s.uncancel()],
  ["back to draft", (s) => s.status("DRAFT", { reason: "Not sure yet" })],
];
const SOLD: Press[] = [
  ["invoice line to", (s, q) => s.invoiceSave([q], [], { answer: "CAME_BACK" })],
  ["invoice line to", (s, q) => s.invoiceSave([q], [], { answer: "CAME_BACK" })],
  ["invoice line off", (s) => s.invoiceSave([null], [], { answer: "CAME_BACK" })],
  ["invoice line added", (s, q) => s.invoiceSave([], [q], { answer: "CAME_BACK" })],
  ["return form", (s, q) => s.returnForm(q)],
  ["return form undone", (s) => s.cancelReturn()],
  ["return sheet", (s, q) => s.returnSheet(q)],
  ["return sheet undone", (s) => s.undoReturnSheet()],
  ["reopen", (s) => s.reopen()],
  ["order line to", (s, q) => s.orderTo(q)],
  ["delivered", (s) => s.deliver()],
  ["paid 10", (s) => s.pay(10)],
];
const CHAINS_FILE = join(__dirname, "testing", "stock-today.chains.json");
const CHAINS = [undefined, 12].flatMap((pack) => [
  { name: `open order, ${pack ?? "no"} box size`, pack, on: false, presses: OPEN },
  { name: `draft invoice, delivered, ${pack ?? "no"} box size`, pack, on: false, presses: SOLD },
  { name: `sent invoice, switch on, ${pack ?? "no"} box size`, pack, on: true, presses: SOLD },
]);

describeDb("W-3414: today's stock, kept", () => {
  let world: Awaited<ReturnType<typeof buildStockTodayWorld>>;

  beforeAll(async () => {
    world = await buildStockTodayWorld();
  }, 120_000);

  /** Exactly this run's tenants, in FK order. In the spec, as the delete-site census asks. */
  afterAll(async () => {
    const p: any = world?.prisma;
    for (const tenantId of world?.tenantIds ?? []) {
      const w = { where: { tenantId } };
      for (const model of ROWS) {
        // eslint-disable-next-line no-await-in-loop
        await p[model].deleteMany(w).catch(() => undefined);
      }
      // eslint-disable-next-line no-await-in-loop
      await p.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    }
    await p?.$disconnect();
  }, 240_000);

  /** The story's shelf; the ledger must always say the same as the shelf, right figure or wrong. */
  async function play(story: Story) {
    const s = await world.shop(story.shop);
    await story.run(s);
    for (const id of [s.a, s.b]) expect(await s.moved(id)).toBe(await s.out(id));
    expect(await s.out(s.b)).toBe((story as Fault).todayB ?? story.outB ?? (s.orderId ? 5 : 0));
    return s.out();
  }

  describe("works today", () => {
    it.each(WORKS.map((w) => [w.name, w] as const))(
      "%s",
      async (_name, story) => expect(await play(story)).toBe(story.out),
      60_000,
    );
  });

  describe("a stock entry dated before the delete of a refused order, on a product whose stock rows don't add up", () => {
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
    const doors: [string, (s: Shop, day: string) => Promise<unknown>, number][] = [
      ["Quick Restock", (s, day) => s.restock(50, undefined, undefined, day), -50],
      ["Adjust", (s, day) => s.adjust(2, undefined, day), -2],
      ["Set count", (s, day) => s.countTo(OPENING - 20, undefined, day), 20],
    ];
    it.each(doors)(
      "%s saves, as before",
      async (_name, press, out) => {
        const s = await world.shop();
        await refusedVisit(s, 10);
        const rows = { productId: s.a };
        await s.prisma.stockMovement.deleteMany({ where: { ...rows, type: "ADJUSTMENT" } });
        await s.prisma.stockMovement.updateMany({
          where: rows,
          data: { effectiveAt: daysAgo(20) },
        });
        await s.deleteOrder();
        await press(s, daysAgo(7).toISOString()); // unmarked, the delete's row answers 409 INVENTORY_LEDGER_GAP
        expect(await s.out()).toBe(out);
      },
      60_000,
    );
  });

  describe("wrong today (a red row here means it was cured: move it to WORKS)", () => {
    it.each(
      WRONG_TODAY.map((w) => [`${w.name} (${w.ref}: ${w.today}, right ${w.out})`, w] as const),
    )(
      "%s",
      async (_name, story) => {
        expect(story.today).not.toBe(story.out);
        expect(await play(story)).toBe(story.today);
      },
      60_000,
    );
  });
  describe("random presses from a fixed seed", () => {
    const kept: Record<string, string[]> = existsSync(CHAINS_FILE)
      ? JSON.parse(readFileSync(CHAINS_FILE, "utf8"))
      : {};
    const write = process.env.STOCK_TODAY_WRITE === "1" && !process.env.CI;

    it.each(
      CHAINS.flatMap((c, i) => [0, 1].map((n) => [`${c.name} #${n + 1}`, c, i * 10 + n] as const)),
    )(
      "%s",
      async (name, chain, seed) => {
        const roll = dice(seed + 3414);
        const s = await world.shop({ pack: chain.pack, on: chain.on });
        if (chain.presses === OPEN) await s.newOrder(40);
        else if (chain.on) await s.deliveredSent(40);
        else await s.deliveredDraft(40);
        const said: string[] = [];
        let other = 0;
        for (let step = 0; step < 14; step += 1) {
          // Chosen from the dice only, never from what happened, so a refusal can't change the later presses.
          const aside = roll(5) === 0;
          const presses = aside ? ANY_TIME : chain.presses;
          const [press, run] = presses[roll(presses.length)];
          const qty = 1 + roll(60);
          const before = await s.out();
          const answer = await run(s, qty).then(
            () => "ok",
            (e: any) => {
              // No such line, or no return yet: a person has nothing to press.
              if (!e?.status) return "nothing to press";
              return `${e.status} ${e.response?.code ?? ""}`.trim();
            },
          );
          said.push(`${press} ${qty}: ${answer}`);

          const out = await s.out();
          expect({ said, out: await s.moved() }).toEqual({ said, out });
          if (answer !== "ok") expect({ said, out }).toEqual({ said, out: before });
          if (aside) other += out - before;
          if (chain.presses === OPEN)
            expect({ said, out: out - other }).toEqual({ said, out: await s.onOpenOrder() });
        }
        if (write) {
          kept[name] = said;
          writeFileSync(CHAINS_FILE, `${JSON.stringify(kept, null, 2)}\n`);
        }
        // Red here: a press that was "ok" and is refused now breaks what works. Only when a press is accepted that was
        // refused before may the file be written again (STOCK_TODAY_WRITE=1, never on CI).
        expect(said).toEqual(kept[name]);
      },
      90_000,
    );
  });
});

const ROWS = [
  "auditLog",
  "orderCreditNote",
  "creditNoteItem",
  "creditNote",
  "stockMovement",
  "stockLot",
  "returnItem",
  "return",
  "deliveryMutation",
  "invoicePayment",
  "invoiceItem",
  "invoice",
  "estimateItem",
  "estimate",
  "orderRevision",
  "orderItem",
  "advancePayment",
  "order",
  "routeRunStop",
  "routeRun",
  "routeStop",
  "route",
  "vendorBillItem",
  "vendorBill",
  "purchaseOrderItem",
  "purchaseOrder",
  "supplier",
  "customer",
  "product",
  "driver",
  "stockCountSession",
  "user",
];
