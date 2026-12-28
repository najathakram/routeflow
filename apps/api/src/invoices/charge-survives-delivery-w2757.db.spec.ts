/**
 * W-2757: a typed charge on an invoice stays when the order is delivered (through the driver's door,
 * `reconcileDeliveredOrdersInTx`): a delivery changes the goods lines and leaves the charge, with its own tax, id and
 * price. Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-w2757-<run>-<n>` slug approved by
 * `assertTestTenant`, deleted in FK order in afterAll. Dummy figures only.
 */

// The cutover instant is mocked so both discount modes run whatever the real constant is.
let mockPreTaxFrom: Date | null = null;
jest.mock("@routeflow/pricing", () => ({
  ...jest.requireActual("@routeflow/pricing"),
  get DISCOUNT_PRE_TAX_FROM() {
    return mockPreTaxFrom;
  },
}));
jest.setTimeout(60_000);
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { sumInvoiceTotals } from "@routeflow/pricing";
import { InvoicesService } from "./invoices.service";
import { UpdateFromOrderService } from "./update-from-order";
import {
  DRAFT_NOT_RESTATED_KIND,
  DRAFT_NOT_RESTATED_MESSAGE,
  flagUnplacedLines,
} from "./invoice-partition";
import { attachInvoicesNeedReview } from "../orders/order-invoices-review";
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

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-2757: a typed charge survives a delivery", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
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
          useValue: {
            notify: jest.fn().mockResolvedValue([]),
            notifyEvent: jest.fn().mockResolvedValue([]),
          },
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
  });

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.regulatedSalesLedger.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.paymentCounter.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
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

  type Line = {
    name?: string; // an unlisted line when set; else the Acme Cola product
    qty?: number;
    price?: number;
    perBox?: number; // boxed: qty is pieces, price is per box
    draft?: number; // which invoice of the sale bills it
  };
  type Opts = {
    lines?: Line[];
    invoices?: Array<{ status?: string; deposit?: boolean }>;
    tax?: number;
    discount?: number;
    exempt?: boolean;
  };

  async function world(o: Opts = {}) {
    seq += 1;
    const slug = assertTestTenant(`qa-w2757-${RUN}-${seq}`, "charge-survives-delivery-w2757");
    const tenant = await prisma.tenant.create({ data: { slug, name: `S ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: "acme",
        contactName: "acme",
        isTaxExempt: !!o.exempt,
        tenantId,
      },
    });
    const lines = o.lines ?? [{}];
    const sub = (l: Line) => ((l.qty ?? 10) / (l.perBox ?? 1)) * (l.price ?? 10);
    const subtotal = lines.reduce((n, l) => n + sub(l), 0);
    const tax = o.tax ?? 0;
    const discount = o.discount ?? 0;
    const rate = tax ? 0.1 : 0;
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        status: "CONFIRMED",
        subtotal,
        tax,
        discountAmount: discount,
        total: subtotal - discount + tax,
      },
    });
    const specs = o.invoices ?? [{}];
    const invoiceIds: string[] = [];
    for (const [i, inv] of specs.entries()) {
      const own = lines.filter((l) => (l.draft ?? 0) === i).reduce((n, l) => n + sub(l), 0);
      const row = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-${RUN}-${seq}-${i}`,
          status: (inv.status ?? "DRAFT") as any,
          subtotal: own,
          taxAmount: i === 0 ? tax : 0,
          discount: i === 0 ? discount : 0,
          total: own + (i === 0 ? tax - discount : 0),
          ...(inv.deposit ? { depositPercent: 50 } : {}),
        },
      });
      invoiceIds.push(row.id);
    }
    const lineIds: string[] = [];
    const itemIds: string[] = [];
    for (const [n, l] of lines.entries()) {
      const qty = l.qty ?? 10;
      const price = l.price ?? 10;
      const product = l.name
        ? null
        : await prisma.product.create({
            data: {
              tenantId,
              name: n ? `Acme Cola ${n}` : "Acme Cola",
              unit: "each",
              pricePerUnit: price,
              ...(l.perBox ? { unitsPerBox: l.perBox } : {}),
            },
          });
      const boxed = l.perBox ? { boxes: qty / l.perBox, pieces: 0 } : {};
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product?.id,
          name: l.name,
          qty,
          unitPrice: price,
          subtotal: sub(l),
          invoicedQty: qty,
          ...boxed,
          ...(l.perBox ? { unitsPerBox: l.perBox } : {}),
        },
      });
      lineIds.push(li.id);
      const item = await prisma.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: invoiceIds[l.draft ?? 0],
          orderItemId: li.id,
          productId: product?.id,
          description: l.name ?? (n ? `Acme Cola ${n}` : "Acme Cola"),
          qty,
          unitPrice: price,
          subtotal: sub(l),
          taxRate: rate,
          ...boxed,
          ...(l.perBox ? { unitsPerBox: l.perBox } : {}),
        },
      });
      itemIds.push(item.id);
    }
    return {
      tenantId,
      customerId: customer.id,
      orderId: order.id,
      invoiceIds,
      lineIds,
      itemIds,
    };
  }
  type W = Awaited<ReturnType<typeof world>>;

  /** A typed row already on invoice `at`, written directly (the shape the rebuild reads). */
  const plant = async (s: W, extra: Record<string, any> = {}, at = 0) => {
    const row = { description: "Delivery fee", qty: 1, unitPrice: 15, taxRate: 0, ...extra };
    const item = await prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoiceIds[at],
        subtotal: row.unitPrice,
        ...row,
      } as any,
    });
    await prisma.invoice.update({
      where: { id: s.invoiceIds[at] },
      data: { subtotal: { increment: row.unitPrice }, total: { increment: row.unitPrice } },
    });
    return item.id;
  };

  /** What the office sees on the order page. */
  const flagOf = async (s: W) => {
    const order: any = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    await tenantCtx.run(s.tenantId, () =>
      attachInvoicesNeedReview(prisma.forTenant() as any, order, { role: "OPERATOR" } as any),
    );
    return order.invoicesNeedReview;
  };

  /** One visit of the driver: `delivered` is the running total per order line. */
  const deliver = async (s: W, ...delivered: number[]) => {
    for (const [i, q] of delivered.entries()) {
      await prisma.orderItem.update({ where: { id: s.lineIds[i] }, data: { deliveredQty: q } });
    }
    const lines = await prisma.orderItem.findMany({ where: { orderId: s.orderId } });
    const short = lines.some((l) => Number(l.deliveredQty ?? 0) < Number(l.qty));
    const none = lines.every((l) => !Number(l.deliveredQty ?? 0));
    const status = none ? "REFUSED" : short ? "PARTIALLY_DELIVERED" : "DELIVERED";
    await prisma.order.update({ where: { id: s.orderId }, data: { status: status as any } });
    await tenantCtx.run(s.tenantId, () =>
      // A transaction, as both production callers pass.
      prisma
        .forTenant()
        .$transaction((tx) => invoices.reconcileDeliveredOrdersInTx(tx, [s.orderId])),
    );
  };

  const read = async (s: W, at = 0) => {
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoiceIds[at] },
      include: { items: true, payments: true },
    });
    const named = (d: string) => inv.items.filter((i) => i.description === d);
    return {
      total: Number(inv.total),
      tax: Number(inv.taxAmount),
      status: inv.status,
      items: inv.items,
      payments: inv.payments,
      fees: named("Delivery fee"),
      named,
    };
  };

  describe("a typed charge on a draft", () => {
    it.each([
      [6, 75],
      [10, 115],
    ])("%i of 10 delivered bills %i and the charge keeps its id", async (qty, total) => {
      const s = await world();
      const feeId = await plant(s);
      await deliver(s, qty);
      const r = await read(s);
      expect(r.total).toBe(total);
      expect(r.fees.map((f) => [f.id, Number(f.subtotal)])).toEqual([[feeId, 15]]);
    });

    it("a charge typed between two visits: the second visit bills 115", async () => {
      const s = await world();
      await deliver(s, 6);
      const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceIds[0] } });
      await tenantCtx.run(s.tenantId, () =>
        invoices.update(s.invoiceIds[0], {
          items: [
            ...rows.map((r) => ({
              id: r.id,
              productId: r.productId ?? undefined,
              description: r.description,
              qty: Number(r.qty),
              unitPrice: Number(r.unitPrice),
              taxRate: Number(r.taxRate),
            })),
            { description: "Delivery fee", qty: 1, unitPrice: 15, taxRate: 0 },
          ],
        } as any),
      );
      await deliver(s, 10);
      expect((await read(s)).total).toBe(115);
    });
  });

  // Out of scope here (follow-up): a sent deposit invoice is restated as before, so its typed charge is still lost.
  it.each([
    [6, 60],
    [10, 100],
  ])("a sent deposit invoice, %i of 10 delivered: %i, as before", async (qty, total) => {
    const s = await world({ invoices: [{ status: "SENT", deposit: true }] });
    await plant(s);
    await deliver(s, qty);
    expect((await read(s)).total).toBe(total);
  });

  // A refused visit leaves the draft as it was, never down to the charge alone (R-4512). The order page already says
  // "Refused at delivery", so no second sentence asks for something that cannot work (R-4513).
  it("nothing delivered: the draft stays at 115, and the order is not flagged", async () => {
    const s = await world();
    await plant(s);
    await deliver(s, 0);
    const r = await read(s);
    expect(r.total).toBe(115);
    expect(r.fees).toHaveLength(1);
    expect(await flagOf(s)).toEqual({ flagged: false });
    await deliver(s, 10);
    expect((await read(s)).total).toBe(115);
    expect(await flagOf(s)).toEqual({ flagged: false });
  });

  // R-4512: a draft rebuilt after its sibling was sent takes only the shipping no other invoice carries.
  describe("shipping with one of two invoices already sent", () => {
    /** Cola on draft 0, tea on draft 1; shipping 7.00 on the order and on draft 0 when `from` is the start. */
    async function two(charge: boolean, from: "start" | "saved") {
      const s = await world({ lines: [{}, { qty: 5, draft: 1 }], invoices: [{}, {}] });
      if (charge) await plant(s);
      const ship = () =>
        prisma.order.update({
          where: { id: s.orderId },
          data: { shippingFee: 7, total: { increment: 7 } },
        });
      if (from === "start") {
        await ship();
        await prisma.invoice.update({
          where: { id: s.invoiceIds[0] },
          data: { shippingFee: 7, total: { increment: 7 } },
        });
      }
      await deliver(s, 10, 0);
      if (from === "saved") {
        await ship();
        await tenantCtx.run(s.tenantId, () => invoices.resyncOrderInvoicesForEdit(s.orderId, 0));
      }
      await tenantCtx.run(s.tenantId, () => invoices.send(s.invoiceIds[0]));
      await deliver(s, 10, 5);
      return s;
    }
    const liveSum = async (s: W) => {
      const rows = await prisma.invoice.findMany({
        where: { orderId: s.orderId, status: { not: "VOID" } },
      });
      return [
        rows.reduce((n, r) => n + Number(r.total), 0),
        rows.reduce((n, r) => n + Number(r.shippingFee), 0),
      ];
    };

    it.each([
      ["a typed charge, shipping from the start", true, "start", 172],
      ["a typed charge, shipping saved after the first visit", true, "saved", 172],
      ["no charge, shipping from the start", false, "start", 157],
      ["no charge, shipping saved after the first visit", false, "saved", 157],
    ] as const)("%s: billed once", async (_l, charge, from, total) => {
      const s = await two(charge, from);
      expect(await liveSum(s)).toEqual([total, 7]);
    });

    it("the sent invoice voided afterwards: the shipping comes back once", async () => {
      const s = await two(true, "start");
      await tenantCtx.run(s.tenantId, () =>
        invoices.voidInvoice(s.invoiceIds[0], {
          sub: "u-1",
          role: "TENANT_ADMIN",
          tenantId: s.tenantId,
        }),
      );
      await deliver(s, 10, 5);
      expect((await liveSum(s))[1]).toBe(7);
    });
  });

  // R-4512 r2: with more than one invoice, a delivery never bills less of a line than before (until W-2834).
  describe("two invoices, a short visit", () => {
    /** A visit as the driver leaves it: the evidence rows the Send gate reads, then the rebuild. */
    const visit = async (s: W, ...delivered: number[]) => {
      for (const [i, q] of delivered.entries()) {
        const li = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.lineIds[i] } });
        const came = q - Number(li.deliveredQty ?? 0);
        await prisma.deliveryMutation.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.orderId,
            orderItemId: li.id,
            type: "PARTIAL",
            qty: came,
            quantityDelivered: came,
          },
        });
      }
      await deliver(s, ...delivered);
    };
    const send = (s: W, at: number) =>
      tenantCtx.run(s.tenantId, () => invoices.send(s.invoiceIds[at]));
    /** A save with nothing changed. */
    const save = async (s: W, at: number) => {
      const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceIds[at] } });
      await tenantCtx.run(s.tenantId, () =>
        invoices.update(s.invoiceIds[at], {
          items: rows.map((r) => ({
            id: r.id,
            productId: r.productId ?? undefined,
            description: r.description,
            qty: Number(r.qty),
            unitPrice: Number(r.unitPrice),
            taxRate: Number(r.taxRate),
          })),
        } as any),
      );
    };
    const totals = async (s: W) => [(await read(s, 0)).total, (await read(s, 1)).total];
    const two = async () => {
      const s = await world({ lines: [{}, { qty: 5, draft: 1 }], invoices: [{}, {}] });
      await plant(s);
      return s;
    };

    it("the first is sent, the rest arrives: the second still sends, amounts as before", async () => {
      const s = await two();
      await visit(s, 6, 5);
      expect(await totals(s)).toEqual([115, 50]);
      expect((await flagOf(s))?.reason).toBe(DRAFT_NOT_RESTATED_MESSAGE);
      await send(s, 0);
      await visit(s, 10, 5);
      await send(s, 1);
      expect(await totals(s)).toEqual([115, 50]);
      await send(s, 0); // and the first can be sent again
    });

    it("Undo, then Deliver again, with a plain save after each", async () => {
      const s = await two();
      await visit(s, 6, 5);
      await save(s, 0);
      await prisma.deliveryMutation.deleteMany({ where: { orderId: s.orderId } });
      await undo(s);
      expect(await flagOf(s)).toEqual({ flagged: false }); // no save here: not delivered, not editable
      expect(await totals(s)).toEqual([115, 50]);
      await visit(s, 10, 5);
      await save(s, 1);
      expect(await totals(s)).toEqual([115, 50]);
      await send(s, 0);
      await send(s, 1);
    });
  });

  it("one invoice sent short, the rest arrives: it can be sent again", async () => {
    const s = await world();
    await plant(s);
    await deliver(s, 6);
    await tenantCtx.run(s.tenantId, () => invoices.send(s.invoiceIds[0]));
    await prisma.deliveryMutation.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        orderItemId: s.lineIds[0],
        type: "PARTIAL",
        qty: 10,
        quantityDelivered: 10,
      },
    });
    await deliver(s, 10);
    await tenantCtx.run(s.tenantId, () => invoices.send(s.invoiceIds[0]));
  });

  // Only a DRAFT can be put right from the order page: goods over-billed on a SENT sibling never ask for it (R-4513).
  it("the draft sentence counts draft rows only", async () => {
    const s = await world({ lines: [{}, { draft: 1 }], invoices: [{ status: "SENT" }, {}] });
    await flagUnplacedLines(prisma.forTenant() as any, s.orderId, DRAFT_NOT_RESTATED_KIND);
    await prisma.auditLog.updateMany({
      where: { entityId: s.orderId },
      data: { tenantId: s.tenantId },
    });
    await prisma.order.update({
      where: { id: s.orderId },
      data: { status: "PARTIALLY_DELIVERED" },
    });
    const got = (i: number, q: number) =>
      prisma.orderItem.update({ where: { id: s.lineIds[i] }, data: { deliveredQty: q } });
    await got(0, 6);
    await got(1, 10);
    expect((await flagOf(s))?.reason).not.toBe(DRAFT_NOT_RESTATED_MESSAGE);
    await got(1, 4);
    expect((await flagOf(s))?.reason).toBe(DRAFT_NOT_RESTATED_MESSAGE);
  });

  // One draft, two invoice groups (a regulated line landed on it): a visit with only one of them must not strand it.
  it.each([
    ["the ordinary product first", [10, 0]],
    ["the regulated product first", [0, 5]],
  ])(
    "one draft with two invoice groups, %s: all delivered bills 165 and sends",
    async (_l, first) => {
      const s = await world({ lines: [{}, { qty: 5 }] });
      await plant(s);
      const cat = await prisma.trackedCategory.create({
        data: { tenantId: s.tenantId, name: `tracked ${s.tenantId}` },
      });
      const data = { trackedCategoryId: cat.id };
      await prisma.orderItem.update({ where: { id: s.lineIds[1] }, data });
      await prisma.invoiceItem.update({ where: { id: s.itemIds[1] }, data });
      await deliver(s, ...first);
      await deliver(s, 10, 5);
      expect((await read(s)).total).toBe(165);
      await tenantCtx.run(s.tenantId, () => invoices.send(s.invoiceIds[0]));
      expect((await read(s)).status).toBe("SENT");
    },
  );

  it.each([
    ["taxed goods and taxed charge", {}, null, 82.5, 7.5],
    ["tax-exempt customer", { exempt: true }, null, 75, 0],
    ["order discount after tax (LEGACY)", { discount: 10 }, null, 72.5, 7.5],
    ["order discount before tax (PRE_TAX)", { discount: 10, tax: 9 }, new Date(0), 71.5, 6.5],
  ])("%s: the charge keeps its own stored tax", async (_l, opts, from, total, tax) => {
    mockPreTaxFrom = from;
    try {
      const s = await world({ tax: 10, ...opts });
      await plant(s, { taxRate: 0.1 });
      await deliver(s, 6);
      const r = await read(s);
      expect([r.total, r.tax]).toEqual([total, tax]);
      expect(r.fees.map((f) => Number(f.taxRate))).toEqual([0.1]);
    } finally {
      mockPreTaxFrom = null;
    }
  });

  it("a boxed line delivered in part: 1 of 2 boxes + the charge", async () => {
    const s = await world({ lines: [{ qty: 20, perBox: 10, price: 50 }] });
    await plant(s);
    await deliver(s, 10);
    expect((await read(s)).total).toBe(65);
  });

  it("split drafts, one line short: both stay as they were, the charge once", async () => {
    const s = await world({ lines: [{}, { draft: 1 }], invoices: [{}, {}] });
    await plant(s, {}, 1);
    await deliver(s, 6, 10);
    expect((await read(s, 0)).total).toBe(100);
    expect((await read(s, 1)).total).toBe(115);
    expect((await read(s, 0)).fees).toHaveLength(0);
    expect((await flagOf(s))?.reason).toBe(DRAFT_NOT_RESTATED_MESSAGE);
  });

  it("one finalized sibling, a short line: both stay as they were", async () => {
    const s = await world({ lines: [{}, { draft: 1 }], invoices: [{ status: "SENT" }, {}] });
    await plant(s, {}, 1);
    await deliver(s, 10, 6);
    expect((await read(s, 0)).total).toBe(100);
    expect((await read(s, 1)).total).toBe(115);
    expect((await flagOf(s))?.reason).toBe(DRAFT_NOT_RESTATED_MESSAGE);
  });

  it.each([
    ["a credit memo on a line", true],
    ["a credit memo made with products", false],
  ])("%s: it ends where it does with no charge", async (_l, onLine) => {
    const s = await world();
    await plant(s);
    const memo = await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceId: s.invoiceIds[0],
        creditNoteNumber: `CM-${RUN}-${seq}`,
        amount: 10,
      },
    });
    const cited = await prisma.creditNoteItem.create({
      data: {
        tenantId: s.tenantId,
        creditNoteId: memo.id,
        invoiceItemId: onLine ? s.itemIds[0] : null,
        amount: 10,
        qty: 1,
      },
    });
    await deliver(s, 6);
    const r = await read(s);
    expect(r.total).toBe(75);
    const after = await prisma.creditNoteItem.findUniqueOrThrow({ where: { id: cited.id } });
    const goods = r.named("Acme Cola")[0];
    expect(after.invoiceItemId).toBe(onLine ? goods.id : null);
    const note = await prisma.creditNote.findUniqueOrThrow({ where: { id: memo.id } });
    expect([Number(note.amount), Number(note.amountUsed)]).toEqual([10, 0]);
  });

  // A cited row that would change its unit. A draft without a charge refuses the visit, as before; with the charge
  // the draft was never rebuilt, so the visit must still go through and leave it alone.
  it.each([
    ["without a charge", false, 100],
    ["with the charge", true, 115],
  ])("below a credit memo, %s: nothing written", async (_l, fee, total) => {
    const s = await world();
    if (fee) await plant(s);
    // The stored row counts in cases (a pack, no split); the rebuild writes pieces, so its unit would change.
    await prisma.orderItem.update({
      where: { id: s.lineIds[0] },
      data: { boxes: 0, pieces: 10, unitsPerBox: 12 },
    });
    await prisma.invoiceItem.update({ where: { id: s.itemIds[0] }, data: { unitsPerBox: 12 } });
    const memo = await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceId: s.invoiceIds[0],
        creditNoteNumber: `CM-${RUN}-${seq}`,
        amount: 10,
      },
    });
    await prisma.creditNoteItem.create({
      data: {
        tenantId: s.tenantId,
        creditNoteId: memo.id,
        invoiceItemId: s.itemIds[0],
        amount: 10,
        qty: 1,
      },
    });
    if (!fee) {
      await expect(deliver(s, 6)).rejects.toMatchObject({
        response: expect.objectContaining({ code: "ORDER_EDIT_BELOW_CREDIT", by: "unit" }),
      });
    } else {
      // A charge must not add that stop: the visit and its Undo go through, the draft stays, the office is told.
      await deliver(s, 6);
      expect((await flagOf(s))?.reason).toBe(DRAFT_NOT_RESTATED_MESSAGE);
      await undo(s);
      expect(await flagOf(s)).toEqual({ flagged: false });
    }
    const r = await read(s);
    expect(r.total).toBe(total);
    expect(r.items.map((i) => i.id)).toContain(s.itemIds[0]);
  });

  // Lines split by hand over two drafts can't be put back once they leave: the drafts stay as they were.
  it("two hand-split drafts, a line refused: nothing restated, the office is told", async () => {
    const s = await world({
      lines: [{}, { qty: 1, price: 30, draft: 1 }],
      invoices: [{}, {}],
    });
    await plant(s, {}, 1);
    await deliver(s, 6, 0);
    expect((await read(s, 0)).total).toBe(100);
    expect((await read(s, 1)).total).toBe(45);
    expect((await flagOf(s))?.reason).toBe(DRAFT_NOT_RESTATED_MESSAGE);
    await undo(s);
    expect(await flagOf(s)).toEqual({ flagged: false });
  });

  it("Undo of the stop: the goods come back, the charge is untouched", async () => {
    const s = await world();
    const feeId = await plant(s);
    await deliver(s, 6);
    await prisma.orderItem.update({
      where: { id: s.lineIds[0] },
      data: { deliveredQty: 0 },
    });
    await tenantCtx.run(s.tenantId, () =>
      invoices.reconcileOrderDeliveredInvoices(s.orderId, undefined, true),
    );
    const r = await read(s);
    expect(r.total).toBe(115);
    expect(r.fees.map((f) => f.id)).toEqual([feeId]);
  });

  /** Undo of the stop: nothing is delivered any more, and the drafts are rebuilt from the order. */
  const undo = async (s: W) => {
    await prisma.orderItem.updateMany({ where: { orderId: s.orderId }, data: { deliveredQty: 0 } });
    await prisma.order.update({ where: { id: s.orderId }, data: { status: "CONFIRMED" } });
    await tenantCtx.run(s.tenantId, () =>
      invoices.reconcileOrderDeliveredInvoices(s.orderId, undefined, true),
    );
  };
  const UNLISTED: Line = { name: "Acme Setup", qty: 1, price: 30 };

  // A refused visit leaves no billed line; the unlisted one must not make the sale unclean (lead ruling, W-2757).
  describe("everything refused", () => {
    it.each([
      ["goods and an unlisted line", [{}, UNLISTED], [10, 1], 145],
      ["an unlisted line only", [UNLISTED], [1], 45],
    ])("then delivered, %s", async (_l, lines, full, total) => {
      const s = await world({ lines });
      const feeId = await plant(s);
      await deliver(s, ...full.map(() => 0));
      expect((await read(s)).total).toBe(total); // the draft stays as it was
      await deliver(s, ...full);
      const r = await read(s);
      expect(r.total).toBe(total);
      expect(r.fees.map((f) => f.id)).toEqual([feeId]);
    });

    it("then Undo", async () => {
      const s = await world({ lines: [{}, UNLISTED] });
      const feeId = await plant(s);
      await deliver(s, 0, 0);
      await undo(s);
      const r = await read(s);
      expect(r.total).toBe(145);
      expect(r.fees.map((f) => f.id)).toEqual([feeId]);
    });
  });

  // A full replace also leaves no linked row and nothing billed. Its loose rows are still never a typed charge, so the
  // draft stays as it is.
  it.each([
    ["a product row", {}, {}],
    ["an unlisted (MANUAL) row", UNLISTED, { priceType: "MANUAL" }],
  ])("a full replace that left %s is not taken for a refused visit", async (_l, line, mark) => {
    const s = await world({ lines: [line] });
    await plant(s);
    const before = (await read(s)).total;
    await prisma.invoiceItem.update({
      where: { id: s.itemIds[0] },
      data: { orderItemId: null, ...mark } as any,
    });
    await prisma.orderItem.delete({ where: { id: s.lineIds[0] } });
    const next = await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        name: "Acme Install",
        qty: 4,
        unitPrice: 5,
        subtotal: 20,
        invoicedQty: 0,
      },
    });
    await deliver({ ...s, lineIds: [next.id] }, 4);
    const r = await read(s);
    expect(r.total).toBe(before);
    expect(r.items.map((i) => i.id)).toContain(s.itemIds[0]);
  });

  // W-2836: a kept row on an already SENT sibling doesn't stop the draft's rebuild, and stays where it is.
  it.each([
    ["a typed charge", { description: "Delivery fee" }],
    ["a returned-check fee", { description: "Returned check fee", systemKind: "NSF_FEE" }],
  ])("%s on a SENT sibling: a short draft stays as it was", async (_l, row) => {
    const s = await world({
      lines: [{}, { draft: 1 }],
      invoices: [{}, { status: "SENT" }],
    });
    const feeId = await plant(s, row, 1);
    await deliver(s, 6, 10);
    expect((await read(s, 0)).total).toBe(100);
    expect((await flagOf(s))?.reason).toBe(DRAFT_NOT_RESTATED_MESSAGE);
    const sibling = await read(s, 1);
    expect(sibling.total).toBe(115);
    expect(sibling.items.map((i) => i.id)).toContain(feeId);
  });

  it("an unlisted line delivered 0 then delivered is billed once, the charge once", async () => {
    const s = await world({ lines: [{}, { name: "Acme Setup", qty: 1, price: 30 }] });
    await plant(s);
    await deliver(s, 6, 0);
    expect((await read(s)).total).toBe(75);
    await deliver(s, 10, 1);
    const r = await read(s);
    expect(r.total).toBe(145);
    expect(r.named("Acme Setup")).toHaveLength(1);
    expect(r.fees).toHaveLength(1);
  });

  // The twin-fee rule: a typed charge under a line's exact name is never kept as a charge, so it is as before this
  // change: the draft is left alone, the sent deposit invoice bills the order's lines only.
  it.each([
    ["draft", {}, 145],
    ["sent deposit invoice", { invoices: [{ status: "SENT", deposit: true }] }, 90],
  ])("a typed charge with a line's exact name, %s", async (_l, opts, total) => {
    const s = await world({ ...opts, lines: [{}, UNLISTED] });
    await plant(s, { description: "Acme Setup" });
    await deliver(s, 6, 1);
    expect((await read(s)).total).toBe(total);
  });

  // Nearly the same name as an unlisted line (capitals, outer spaces): never kept as a charge, or the draft freezes
  // after a visit without that line (lead ruling, R-4511).
  const FEE_LINE: Line = { name: "Delivery Fee", qty: 1, price: 30 };
  it.each([
    ["6 and 0 delivered, then all", [6, 0], "deliver"],
    ["6 and 0 delivered, then Undo", [6, 0], "undo"],
    ["all refused, then all delivered", [0, 0], "deliver"],
  ])("a charge named almost like an unlisted line: %s", async (_l, first, next) => {
    const s = await world({ lines: [{}, FEE_LINE] });
    await plant(s); // "Delivery fee", the line is "Delivery Fee"
    await deliver(s, ...first);
    if (next === "undo") await undo(s);
    else await deliver(s, 10, 1);
    expect((await read(s)).total).toBe(145);
  });

  it("that charge on a SENT sibling: the draft still bills its lines", async () => {
    const s = await world({ lines: [{}, UNLISTED], invoices: [{}, { status: "SENT" }] });
    await plant(s, { description: " acme setup " }, 1);
    await deliver(s, 0, 0);
    await deliver(s, 10, 1);
    expect((await read(s)).total).toBe(130);
  });

  // Pins the withdrawn rewritten-draft rule (seat A): the draft bills the setup line and the fee, then the office counts
  // the goods. Nothing was rewritten, so the charge stays and everything is billed.
  it("the office counts goods the draft never billed: the charge stays, all billed", async () => {
    const s = await world({ lines: [{}, UNLISTED] });
    await plant(s);
    await deliver(s, 0, 1);
    await prisma.deliveryMutation.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        orderItemId: s.lineIds[0],
        type: "DELIVERED",
        quantityDelivered: 10,
      },
    });
    await deliver(s, 10, 1);
    expect((await read(s)).total).toBe(145);
  });

  // A void and un-void loses the row's link. MANUAL = it came from an order line, so it is never kept as a charge.
  it.each([
    ["draft", {}, 130],
    ["sent deposit invoice", { invoices: [{ status: "SENT", deposit: true }] }, 90],
  ])("an unlisted line that lost its link, %s: billed once", async (_l, opts, total) => {
    const s = await world({ ...opts, lines: [{}, { name: "Acme Setup", qty: 1, price: 30 }] });
    await prisma.invoiceItem.update({
      where: { id: s.itemIds[1] },
      data: { orderItemId: null, priceType: "MANUAL" },
    });
    // Renamed on the order since, so its name no longer says it is a line: only MANUAL does.
    await prisma.orderItem.update({
      where: { id: s.lineIds[1] },
      data: { name: "Acme Install", invoicedQty: 0 },
    });
    await deliver(s, 6, 1);
    const r = await read(s);
    expect(r.named("Acme Setup").length + r.named("Acme Install").length).toBe(1);
    expect(r.total).toBe(total);
  });

  it.each([
    ["alone", false, 85],
    ["beside the charge", true, 100],
  ])("a returned-check line %s stays and the draft is rebuilt", async (_l, withFee, total) => {
    const s = await world();
    await plant(s, { description: "Returned check fee", unitPrice: 25, systemKind: "NSF_FEE" });
    if (withFee) await plant(s);
    await deliver(s, 6);
    const r = await read(s);
    expect(r.total).toBe(total);
    expect(r.named("Returned check fee")).toHaveLength(1);
  });

  it.each([
    ["draft", {}, 120],
    ["sent deposit invoice", { invoices: [{ status: "SENT", deposit: true }] }, 60],
  ])("a typed product line on a %s stays as today", async (_l, opts, total) => {
    const s = await world(opts);
    const other = await prisma.product.create({
      data: { tenantId: s.tenantId, name: "Acme Cups", unit: "each", pricePerUnit: 20 },
    });
    await plant(s, { productId: other.id, description: "Acme Cups", unitPrice: 20 });
    await deliver(s, 6);
    expect((await read(s)).total).toBe(total);
  });
});
