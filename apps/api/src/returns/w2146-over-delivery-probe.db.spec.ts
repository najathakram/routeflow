/**
 * W-2146 probe (test only, no fix): a clerk's return of pieces handed over ABOVE the ordered quantity.
 *
 * Today only a DRIVER's return takes never-billed pieces first (`takesNeverBilledFirst`, never-billed-split.ts). A clerk is
 * billed first, so 137 extras returned on a line ordered 23 and delivered 160 credit the 23 paid pieces. The O1 builder turns
 * (a), (a-STANDARD), (c) and (d) green; (b) and (b2) are guards (a short-billed invoice stays billed first).
 *
 *   (a)           ordered 23, delivered 160, invoiced 23 paid: clerk INLINE return of 137     RED on master
 *   (a-STANDARD)  the same line through the STANDARD receive door, non-driver                 RED on master
 *   (b)           ordered 160, delivered 160, invoice cut to 23: clerk return of 137          guard, green
 *   (b2)          the same cut made through the real draft edit, no evidence row: paid first (O1e: counted extras only)
 *   (c)           product short-billed on order A, over-delivered on order B                  RED on master
 *   (d)           boxed line, pack 12, over-delivery counted in pieces                        RED on master
 *
 * Run: DB lane only (jest.db.config.js), test tenants `qa-w2146-*`, acme products.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { MovementType } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { IdempotencyService } from "../common/idempotency.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EmailService } from "../email/email.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { applyStockMovements } from "../inventory/stock-movements";
import { orderStockReference } from "../orders/order-stock";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";
import { ReturnsService } from "./returns.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const PRICE = 2.5;

const anyMethod = new Proxy(
  {},
  { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
);

describeDb("W-2146 probe: a clerk return of over-delivered pieces, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let quoteService: InlineReturnsQuoteService;
  let inline: any;
  let returns: ReturnsService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;
  let keySeq = 0;
  let numSeq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const numbering = {
      reserveNext: jest.fn().mockImplementation(async () => `N-W2146-${RUN}-${++numSeq}`),
    };
    const mod = await Test.createTestingModule({
      providers: [
        InvoicesService,
        ReturnsService,
        EstimatesService,
        CreditNotesService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        {
          provide: EntitlementAuthority,
          inject: [EntitlementsService],
          useFactory: (e: { hasFlag?: (t: string, k: string) => Promise<boolean> }) => ({
            can: (t: string, k: string) => e.hasFlag?.(t, k) ?? Promise.resolve(false),
          }),
        },
        { provide: RouteFlowGateway, useValue: anyMethod },
        { provide: NumberingService, useValue: numbering },
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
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
        {
          provide: AuthorizationGuardService,
          useValue: {
            assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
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
      ],
    }).compile();
    invoices = mod.get(InvoicesService);
    returns = mod.get(ReturnsService);
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    quoteService = new InlineReturnsQuoteService(prisma, systemConfig);
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway: anyMethod,
      ledger: mod.get(RegulatedLedgerService),
      creditNotes: mod.get(CreditNotesService),
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService,
      idempotency: new IdempotencyService(),
    });
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.regulatedSalesLedger.deleteMany(where).catch(swallow);
      await prisma.orderCreditNote.deleteMany(where).catch(swallow);
      await prisma.returnItem.deleteMany(where).catch(swallow);
      await prisma.return.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.deliveryMutation.deleteMany(where).catch(swallow);
      await prisma.orderRevision.deleteMany(where).catch(swallow);
      await prisma.stockMovement.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  }, 120_000);

  /** One tenant, one named customer, one acme product (pack null, or a box of `pack`: price is per box = pack x 2.50). */
  async function base(label: string, pack: number | null = null) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w2146-${RUN}-${seq}-${label}`,
      "w2146-over-delivery-probe.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `w2146 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const mkUser = (role: string, tag: string) =>
      prisma.user.create({
        data: {
          email: `${tag}-${slug}@example.invalid`,
          username: `${tag}-${slug}`,
          role,
          tenantId,
        } as any,
      });
    const operator = await mkUser("OPERATOR", "op");
    const buyer = await mkUser("CUSTOMER", "buyer");
    const customer = await prisma.customer.create({
      data: {
        userId: buyer.id,
        businessName: `acme store ${label}`,
        contactName: `acme buyer ${label}`,
        tenantId,
      } as any,
    });
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: `acme widget ${slug}`,
        unit: "each",
        pricePerUnit: pack ? PRICE * pack : PRICE,
        currentStock: 1000,
        unitsPerBox: pack,
      } as any,
    });
    return {
      tenantId,
      operatorId: operator.id,
      customerId: customer.id,
      productId: product.id,
      pack,
    };
  }
  type Base = Awaited<ReturnType<typeof base>>;

  /** A DELIVERED order: a line ordered `ordered`, delivered `delivered` (line unit), and one invoice of `invoiced`. */
  async function addOrder(
    b: Base,
    o: {
      ordered: number;
      delivered: number;
      invoiced: number;
      invoiceStatus?: "PAID" | "SENT" | "DRAFT";
      evidence?: boolean;
    },
  ) {
    seq += 1;
    const { tenantId, pack } = b;
    const unitPrice = pack ? PRICE * pack : PRICE;
    const status = o.invoiceStatus ?? "PAID";
    const total = o.invoiced * unitPrice;
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: b.customerId,
        orderNumber: `ORD-W2146-${RUN}-${seq}`,
        subtotal: o.ordered * unitPrice,
        tax: 0,
        total: o.ordered * unitPrice,
        status: "DELIVERED",
      } as any,
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: b.productId,
        name: "acme widget",
        qty: o.ordered,
        deliveredQty: o.delivered,
        status: "DELIVERED",
        unitPrice,
        subtotal: o.ordered * unitPrice,
        unitsPerBox: pack,
      } as any,
    });
    if (o.evidence ?? true)
      await prisma.deliveryMutation.create({
        data: {
          tenantId,
          orderId: order.id,
          orderItemId: line.id,
          productId: b.productId,
          type: "DELIVERED",
          quantityDelivered: o.delivered,
        },
      });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: b.customerId,
        orderId: order.id,
        invoiceNumber: `INV-W2146-${RUN}-${seq}`,
        status,
        subtotal: total,
        taxAmount: 0,
        total,
        issueDate: new Date(),
      } as any,
    });
    if (status === "PAID")
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: invoice.id, amount: total, method: "CASH", status: "PAID" },
      });
    const item = await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        orderItemId: line.id,
        productId: b.productId,
        description: "acme widget",
        ...(pack
          ? { qty: o.invoiced * pack, boxes: o.invoiced, pieces: 0, unitsPerBox: pack }
          : { qty: o.invoiced }),
        unitPrice,
        subtotal: total,
      } as any,
    });
    return { orderId: order.id, lineId: line.id, invoiceId: invoice.id, invoiceItemId: item.id };
  }

  const userOf = (b: Base, role = "OPERATOR") => ({
    sub: b.operatorId,
    username: "operator",
    role: role as any,
    status: "ACTIVE" as any,
    forcePasswordChange: false,
    tenantId: b.tenantId,
    tenantSlug: "x",
  });
  const inTenant = <T>(b: Base, fn: () => Promise<T>) =>
    tenantCtx.run(b.tenantId, fn) as Promise<T>;
  const quote = (b: Base, pieces: number, role = "OPERATOR") =>
    inTenant(b, () =>
      quoteService.quote(
        { customerId: b.customerId, items: [{ productId: b.productId, boxes: 0, pieces }] } as any,
        userOf(b, role) as any,
      ),
    );
  const capture = (b: Base, orderId: string, pieces: number, role = "OPERATOR") =>
    inTenant(b, () =>
      inline.capture(
        {
          customerId: b.customerId,
          orderId,
          items: [{ productId: b.productId, qty: pieces, boxes: 0, pieces }],
          returnKey: `w2146-${RUN}-${++keySeq}`,
          resolution: "STORE_CREDIT",
        },
        userOf(b, role),
      ),
    );
  const frozenOf = async (returnId: string) =>
    (await prisma.returnItem.findMany({ where: { returnId } })).reduce(
      (n, i) => n + Number(i.neverBilledQty ?? 0),
      0,
    );
  const retOf = (r: any) => r?.ret ?? r;
  const neverBilledChunks = (q: any) => (q.chunks as any[]).filter((c) => c.neverBilled);

  it("(a) ordered 23, delivered 160, invoiced 23 paid: clerk INLINE return of 137 quotes 0.00 and freezes neverBilledQty 137", async () => {
    const b = await base("a");
    const o = await addOrder(b, { ordered: 23, delivered: 160, invoiced: 23 });
    const q = await quote(b, 137);
    const r = await capture(b, o.orderId, 137);
    expect({
      quoted: q.total,
      credit: Number(retOf(r).creditSubtotal),
      neverBilledQty: await frozenOf(retOf(r).id),
    }).toEqual({ quoted: 0, credit: 0, neverBilledQty: 137 });
  }, 60_000);

  it("(a) through the STANDARD receive door, non-driver: neverBilledQty 137", async () => {
    const b = await base("a-std");
    const o = await addOrder(b, { ordered: 23, delivered: 160, invoiced: 23 });
    const created: any = await inTenant(b, () =>
      returns.create(
        {
          orderId: o.orderId,
          reason: "EXCESS_ORDER",
          items: [{ productId: b.productId, orderItemId: o.lineId, qty: 137 }],
        } as any,
        b.operatorId,
        "OPERATOR",
      ),
    );
    await inTenant(b, () => returns.approve(created.id));
    await inTenant(b, () => returns.receive(created.id, b.operatorId));
    expect(await frozenOf(created.id)).toBe(137);
  }, 60_000);

  // Master: the line is untouched (qty 160), so there is no over-delivery and no gap: 23 credit at the paid price and the
  // other 114 an unreferenced chunk at the product price (342.50). A line REWRITTEN to 23 is (a), not this case (see (b2)).
  it("(b) ordered 160, delivered 160, invoice edited to 23: clerk return of 137 stays billed-first", async () => {
    const b = await base("b");
    const o = await addOrder(b, { ordered: 160, delivered: 160, invoiced: 23 });
    const q = await quote(b, 137);
    const r = await capture(b, o.orderId, 137);
    expect({
      quoted: q.total,
      neverBilledQty: await frozenOf(retOf(r).id),
    }).toEqual({ quoted: 342.5, neverBilledQty: 0 });
  }, 60_000);

  it("(c) product on order A short-billed and order B over-delivered: a clerk return draws over-delivery only from B", async () => {
    const b = await base("c");
    const a = await addOrder(b, { ordered: 30, delivered: 30, invoiced: 20 }); // short-billed: 10 unbilled
    const bb = await addOrder(b, { ordered: 10, delivered: 25, invoiced: 10 }); // over-delivered: 15 extra
    const q = await quote(b, 15);
    // O1: the 15 extras come from B at 0.00; A's short-billed 10 stay billed-first
    expect({
      quoted: q.total,
      neverBilled: neverBilledChunks(q).map((c) => [
        c.sourceOrderId === bb.orderId ? "B" : "A",
        c.pieces,
      ]),
    }).toEqual({ quoted: 0, neverBilled: [["B", 15]] });
    expect(a.orderId).not.toBe(bb.orderId);
  }, 60_000);

  it("(d) boxed line, factor 12: over-delivery counted in pieces", async () => {
    const b = await base("d", 12);
    const o = await addOrder(b, { ordered: 2, delivered: 3, invoiced: 2 }); // 1 box = 12 pieces over-delivered
    const q = await quote(b, 12);
    const r = await capture(b, o.orderId, 12);
    expect({
      quoted: q.total,
      neverBilledQty: await frozenOf(retOf(r).id),
    }).toEqual({ quoted: 0, neverBilledQty: 12 });
  }, 60_000);

  it("(e) a second return on the same line honours the first one's frozen split: 100 then 37 at 0.00, then billed", async () => {
    const b = await base("e");
    const o = await addOrder(b, { ordered: 23, delivered: 160, invoiced: 23 });
    await capture(b, o.orderId, 100);
    const second = await capture(b, o.orderId, 37);
    const third = await quote(b, 1); // the 137 extras are gone: a paid unit comes back billed
    expect({
      secondCredit: Number(retOf(second).creditSubtotal),
      secondFrozen: await frozenOf(retOf(second).id),
      third: third.total,
    }).toEqual({ secondCredit: 0, secondFrozen: 37, third: PRICE });
  }, 60_000);

  // W-2146 owner rule 1: a return quote changes no existing invoice, invoice line, credit note or payment.
  const money = async (b: Base) =>
    JSON.stringify({
      invoices: await prisma.invoice.findMany({
        where: { tenantId: b.tenantId },
        orderBy: { id: "asc" },
      }),
      items: await prisma.invoiceItem.findMany({
        where: { tenantId: b.tenantId },
        orderBy: { id: "asc" },
      }),
      payments: await prisma.invoicePayment.findMany({
        where: { tenantId: b.tenantId },
        orderBy: { id: "asc" },
      }),
      notes: await prisma.creditNote.findMany({
        where: { tenantId: b.tenantId },
        orderBy: { id: "asc" },
      }),
    });

  it("guard: a quote leaves the invoice, its lines, payments and credit notes byte-identical", async () => {
    const b = await base("bytes");
    await addOrder(b, { ordered: 23, delivered: 160, invoiced: 23 });
    const before = await money(b);
    const q = await quote(b, 137);
    expect(q.total).toBe(0);
    expect(await money(b)).toBe(before);
  }, 60_000);

  it("guard: a payment recorded while the invoice was still a draft (the workaround) changes neither the quote nor the freeze, and its rows stay", async () => {
    const run = async (label: string, withPayment: boolean) => {
      const b = await base(label);
      const o = await addOrder(b, {
        ordered: 23,
        delivered: 160,
        invoiced: 23,
        invoiceStatus: "DRAFT",
      });
      if (withPayment)
        await prisma.invoicePayment.create({
          data: {
            tenantId: b.tenantId,
            invoiceId: o.invoiceId,
            amount: 57.5,
            method: "CASH",
            status: "PAID",
          },
        });
      const q = await quote(b, 137);
      const payments = JSON.stringify(
        await prisma.invoicePayment.findMany({ where: { tenantId: b.tenantId } }),
      );
      const r = await capture(b, o.orderId, 137);
      return {
        shape: {
          quoted: q.total,
          neverBilled: neverBilledChunks(q).map((c) => c.pieces),
          frozen: await frozenOf(retOf(r).id),
        },
        paymentsKept:
          JSON.stringify(
            await prisma.invoicePayment.findMany({ where: { tenantId: b.tenantId } }),
          ) === payments,
      };
    };
    const without = await run("wp0", false);
    const withPay = await run("wp1", true);
    expect(withPay.shape).toEqual(without.shape);
    expect(withPay.paymentsKept).toBe(true);
  }, 60_000);

  // B1659 guard: with a delivery evidence row the draft cannot be cut below what was delivered; (b2) is the office-marked
  // delivery (no evidence row), the only shape where the back-sync rewrites the order line.
  async function b2(evidence: boolean) {
    const b = await base(evidence ? "b2e" : "b2");
    const { tenantId } = b;
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: b.customerId,
        orderNumber: `ORD-W2146-${RUN}-b2`,
        subtotal: 160 * PRICE,
        total: 160 * PRICE,
        status: "DELIVERED",
      } as any,
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: b.productId,
        name: "acme widget",
        qty: 160,
        deliveredQty: 160,
        status: "DELIVERED",
        unitPrice: PRICE,
        subtotal: 160 * PRICE,
        invoicedQty: 160,
      } as any,
    });
    if (evidence)
      await prisma.deliveryMutation.create({
        data: {
          tenantId,
          orderId: order.id,
          orderItemId: line.id,
          productId: b.productId,
          type: "DELIVERED",
          quantityDelivered: 160,
        },
      });
    await inTenant(b, () =>
      prisma.$transaction((tx) =>
        applyStockMovements(tx, tenantId, [
          {
            productId: b.productId,
            type: MovementType.SALE,
            quantity: -160,
            reference: orderStockReference(order.id),
            notes: "CREATE",
          },
        ]),
      ),
    );
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: b.customerId,
        orderId: order.id,
        invoiceNumber: `INV-W2146-${RUN}-b2`,
        status: "DRAFT",
        subtotal: 160 * PRICE,
        total: 160 * PRICE,
      },
    });
    const item = await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        productId: b.productId,
        orderItemId: line.id,
        description: "acme widget",
        qty: 160,
        unitPrice: PRICE,
        subtotal: 160 * PRICE,
      },
    });
    const edit = () =>
      inTenant(b, () =>
        invoices.update(
          invoice.id,
          {
            items: [
              {
                id: item.id,
                productId: b.productId,
                description: "acme widget",
                qty: 23,
                unitPrice: PRICE,
              },
            ],
          } as any,
          { sub: b.operatorId, role: "OPERATOR", tenantId } as any,
        ),
      );
    return { b, line, invoice, edit };
  }

  it("(b2) ordered 160, stamped delivered 160 (no evidence), draft cut to 23: 137 back is unbilled first, 23 back paid first, both doors", async () => {
    const { b, line, invoice, edit } = await b2(false);
    await edit();
    const after = await prisma.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    const draftQuote = await quote(b, 137);
    await prisma.invoice.update({ where: { id: invoice.id }, data: { status: "SENT" } });
    const sentQuote = await quote(b, 137);
    const paid23 = await quote(b, 23);
    const r = await capture(b, invoice.orderId!, 23);
    expect({
      storedQty: Number(after.qty),
      deliveredQty: Number(after.deliveredQty),
      draftQuote: draftQuote.total,
      sentQuote: sentQuote.total,
      paid23: paid23.total,
      frozen: await frozenOf(retOf(r).id),
    }).toEqual({
      storedQty: 23,
      deliveredQty: 160,
      draftQuote: 0, // W-3157: 137 back on 23 billed, so the unbilled 114 come first
      sentQuote: 0,
      paid23: 57.5,
      frozen: 0,
    });
  }, 60_000);

  it("(b2) STANDARD non-driver receive on the stamped line freezes 0", async () => {
    const { b, invoice, line, edit } = await b2(false);
    await edit();
    const created: any = await inTenant(b, () =>
      returns.create(
        {
          orderId: invoice.orderId,
          reason: "EXCESS_ORDER",
          items: [{ productId: b.productId, orderItemId: line.id, qty: 23 }],
        } as any,
        b.operatorId,
        "OPERATOR",
      ),
    );
    await inTenant(b, () => returns.approve(created.id));
    await inTenant(b, () => returns.receive(created.id, b.operatorId));
    expect(await frozenOf(created.id)).toBe(0);
  }, 60_000);

  it("(a) with no evidence row, 137 back on 23 billed (W-3157): 0.00, the 137 are the stamped gap", async () => {
    const b = await base("a-noev");
    const o = await addOrder(b, { ordered: 23, delivered: 160, invoiced: 23, evidence: false });
    const q = await quote(b, 137);
    const r = await capture(b, o.orderId, 137);
    expect({ quoted: q.total, frozen: await frozenOf(retOf(r).id) }).toEqual({
      quoted: 0,
      frozen: 137,
    });
  }, 60_000);

  it("row 7 known limit, the column caps: counted 160 on column 160 freezes the 23 returned from the extras; column 160 with no rows freezes 0", async () => {
    const run = async (label: string, column: number, counted: number | null, qty: number) => {
      const b = await base(label);
      const o = await addOrder(b, {
        ordered: 23,
        delivered: column,
        invoiced: 23,
        evidence: false,
      });
      if (counted != null)
        await prisma.deliveryMutation.create({
          data: {
            tenantId: b.tenantId,
            orderId: o.orderId,
            orderItemId: o.lineId,
            productId: b.productId,
            type: "DELIVERED",
            quantityDelivered: counted,
          },
        });
      const created: any = await inTenant(b, () =>
        returns.create(
          {
            orderId: o.orderId,
            reason: "EXCESS_ORDER",
            items: [{ productId: b.productId, orderItemId: o.lineId, qty }],
          } as any,
          b.operatorId,
          "OPERATOR",
        ),
      );
      await inTenant(b, () => returns.approve(created.id));
      await inTenant(b, () => returns.receive(created.id, b.operatorId));
      return frozenOf(created.id);
    };
    expect(await run("sc1", 160, 160, 23)).toBe(23);
    expect(await run("sc2", 160, null, 23)).toBe(0);
  }, 60_000);

  it("(f) two boxed office STANDARD returns: the second still takes the counted extras at 0.00 (pack 12, ordered 10, counted 15)", async () => {
    const b = await base("f", 12);
    const o = await addOrder(b, { ordered: 10, delivered: 15, invoiced: 10 }); // 5 boxes = 60 pieces over-delivered
    const receive = async (qty: number) => {
      const created: any = await inTenant(b, () =>
        returns.create(
          {
            orderId: o.orderId,
            reason: "EXCESS_ORDER",
            items: [{ productId: b.productId, orderItemId: o.lineId, qty }],
          } as any,
          b.operatorId,
          "OPERATOR",
        ),
      );
      await inTenant(b, () => returns.approve(created.id));
      await inTenant(b, () => returns.receive(created.id, b.operatorId));
      return frozenOf(created.id);
    };
    expect([await receive(3), await receive(2)]).toEqual([3, 2]);
  }, 60_000);

  it("row 9 pin: a no-evidence line whose extras were kept (billOnly writes no evidence row), an office return of 23 is paid first", async () => {
    const b = await base("kept");
    const o = await addOrder(b, { ordered: 23, delivered: 160, invoiced: 23, evidence: false });
    const q = await quote(b, 23);
    const r = await capture(b, o.orderId, 23);
    expect({ quoted: q.total, frozen: await frozenOf(retOf(r).id) }).toEqual({
      quoted: 57.5,
      frozen: 0,
    });
  }, 60_000);

  it("row 11: a quote on the (b2) shape leaves the invoice, lines, payments and credit notes byte-identical", async () => {
    const { b, edit } = await b2(false);
    await edit();
    const before = await money(b);
    await quote(b, 137);
    expect(await money(b)).toBe(before);
  }, 60_000);

  it("legacy column-only line, ordered 10, column 12, no rows: paid first (master)", async () => {
    const b = await base("legacy");
    const o = await addOrder(b, { ordered: 10, delivered: 12, invoiced: 10, evidence: false });
    const r = await capture(b, o.orderId, 10);
    expect({
      credit: Number(retOf(r).creditSubtotal),
      frozen: await frozenOf(retOf(r).id),
    }).toEqual({
      credit: 25,
      frozen: 0,
    });
  }, 60_000);

  it("(b2) guard: with a delivery evidence row the same cut is refused (409 LINE_ALREADY_DELIVERED), nothing is rewritten", async () => {
    const { line, edit } = await b2(true);
    await expect(edit()).rejects.toThrow(/already delivered/);
    expect(Number((await prisma.orderItem.findUniqueOrThrow({ where: { id: line.id } })).qty)).toBe(
      160,
    );
  }, 60_000);

  it("W-3157: after a truck return took unbilled pieces on a line, a Record return still credits the billed ones, with no reason", async () => {
    const b = await base("w3157-then");
    const o = await addOrder(b, { ordered: 20, delivered: 40, invoiced: 20, evidence: false });
    const created: any = await inTenant(b, () =>
      returns.create(
        {
          orderId: o.orderId,
          reason: "EXCESS_ORDER",
          items: [{ productId: b.productId, orderItemId: o.lineId, qty: 22 }],
        } as any,
        b.operatorId,
        "OPERATOR",
      ),
    );
    await inTenant(b, () => returns.approve(created.id));
    await inTenant(b, () => returns.receive(created.id, b.operatorId));
    expect(await frozenOf(created.id)).toBe(20);
    const r = await capture(b, o.orderId, 11);
    expect(Number(retOf(r).creditSubtotal)).toBe(11 * PRICE);
  }, 60_000);
});
