/**
 * Probe W-3068: per-piece tax after a pack change. PROBE ONLY: it prints figures, it judges nothing. Not for master.
 * Cases 1 to 5: payments, credit memos, void and bill again, invoices without an order. Case 6: the same edits with the
 * bodies the web forms send (new invoice, new sale, invoice edit, order edit).
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3068-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes the tenants this run created. Lines go to the file named by W3068_OUT, or to stdout.
 */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { writeFileSync } from "fs";
import { normalizeBoxesPieces, packFromOwnSplit } from "@routeflow/pricing";
import { ProductsService } from "../../products/products.service";
import { ChangeRequestsService } from "../../orders/change-requests.service";
import { openBalancesByCustomer } from "../../customers/open-balances";
import { StorageService } from "../../storage/storage.service";
import { AddonService } from "../../billing/addon.service";
import { FeatureOverrideService } from "../../billing/feature-override.service";
import { PlanCatalogService } from "../../billing/plan-catalog.service";
import { entitlementAuthorityFromEntitlements } from "../../testing/entitlement-authority-provider";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { describeDb } from "../../common/testing/db-spec";
import { OFFICE_MARKED_NOTE } from "../../orders/office-evidence-completion";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";
import { IdempotencyService } from "../../common/idempotency.service";
import { InvoiceSaleVoider, voidSaleAccepts } from "./void-sale";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../../prisma/prisma.service";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { ReturnsService } from "../../returns/returns.service";
import { ReturnUndoService } from "../../returns/return-undo";
import { InlineReturnsService } from "../../returns/inline-returns.service";
import { InlineReturnsQuoteService } from "../../returns/inline-returns-quote.service";
import { SystemConfigService } from "../../system-config/system-config.service";
import { EncryptionService } from "../../common/encryption.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { AuditService } from "../../audit/audit.service";
import { EntitlementsService } from "../../billing/entitlements.service";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { NumberingService } from "../../import/numbering.service";
import { moveInvoiceExcessToCreditInTx } from "../excess-to-credit";
import { lowerPaymentAmountInTx, recorderOf } from "../payment-row-writer";
import { paymentAuditActor } from "../payment-audit";
import { createAdvanceInTx } from "../../customers/advance-balance-write";
import {
  cancelBlockers,
  lockOrderForCancel,
  readInvoicesWithPaymentsInTx,
} from "../../orders/order-cancel-impact";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("W-3068 probe: tax after a pack change, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let voider: InvoiceSaleVoider;
  const emitted = jest.fn(); // the gateway's emitOrderStatusChanged
  const createdTenantIds: string[] = [];
  beforeEach(() => emitted.mockClear());

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.creditNoteItem.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
    await h.prisma.systemConfig.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.driver.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.advancePayment.deleteMany(w);
    await h.prisma.returnItem.deleteMany(w);
    await h.prisma.return.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.routeRun.deleteMany(w);
    await h.prisma.route.deleteMany(w);
    await h.prisma.trackedCategory.deleteMany(w);
    await h.prisma.customer.deleteMany(w);
    await h.prisma.product.deleteMany(w);
    await h.prisma.user.deleteMany(w);
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    voider = new InvoiceSaleVoider(
      h.prisma,
      h.invoicesService,
      h.orders,
      (h.orders as any).featureConfig,
      { emitOrderStatusChanged: emitted } as any,
      new IdempotencyService(),
    );
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) await cleanupTenant(tenantId).catch(() => undefined);
    await h?.prisma.$disconnect();
  }, 120_000);

  /**
   * An office sale of 10 x A at $5 (and, with `withB`, 5 x B at $4), its create settle's SALE rows and ONE SENT invoice
   * billing every line. `shipped` (default true): DELIVERED with every delivered figure; false = CONFIRMED, nothing
   * delivered. `paid`: a CASH payment. `siblings`: A and B are billed on two invoices of the sale. `on`: the switch.
   */
  async function seed(
    opts: {
      cutTo?: number; // A's qty after an earlier cut (delivered stays 10)
      legacy?: boolean; // DELIVERED, no recorded quantity at all
      colZero?: boolean; // delivery rows but the column reads 0 (SA-1089)
      on?: boolean;
      shipped?: boolean;
      withB?: boolean;
      paid?: number;
      siblings?: boolean;
      writtenOff?: boolean;
      priceA?: number; // A's unit price (default 5)
      pays?: Array<{ amount: number; method?: string; status?: string }>; // extra payment rows
      walkIn?: boolean;
    } = {},
  ) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w3068-${RUN}-${tenantSeq}`, "cases4.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `if1s5 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (opts.on !== false) h.switchOn.add(tenantId);
    const user = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as any,
            tenantId,
          },
        })
      ).id;
    const buyer = await user("c", "CUSTOMER");
    const admin = await user("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: {
        userId: buyer,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
        ...(opts.walkIn ? { isWalkIn: true } : {}),
      },
    });
    const product = (tag: string, price: number) =>
      prisma.product.create({
        data: {
          name: `${tag} ${slug}`,
          unit: "ea",
          pricePerUnit: price,
          currentStock: 100,
          tenantId,
        },
      });
    const pA = await product("A", opts.priceA ?? 5);
    const pB = await product("B", 4);
    const shipped = opts.shipped !== false;
    const lines = [
      { product: pA, qty: 10, price: opts.priceA ?? 5 },
      ...(opts.withB || opts.siblings ? [{ product: pB, qty: 5, price: 4 }] : []),
    ];
    const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: shipped ? "DELIVERED" : "CONFIRMED",
        subtotal: total,
        total,
        tenantId,
      },
    });
    const items: { id: string }[] = [];
    for (const l of lines) {
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: l.product.id,
          status: shipped ? "DELIVERED" : "CONFIRMED",
          qty: l.product.id === pA.id && opts.cutTo != null ? opts.cutTo : l.qty,
          deliveredQty: shipped && !opts.legacy && !opts.colZero ? l.qty : 0,
          invoicedQty: l.qty,
          unitPrice: l.price,
          subtotal: l.qty * l.price,
        },
      });
      items.push(li);
      if (shipped && !opts.legacy)
        await prisma.deliveryMutation.create({
          data: {
            tenantId,
            orderId: order.id,
            orderItemId: li.id,
            productId: l.product.id,
            routeRunStopId: null,
            driverId: null,
            type: "DELIVERED",
            quantityDelivered: l.qty,
            note: OFFICE_MARKED_NOTE,
          },
        });
    }
    await h.bookSale(
      tenantId,
      order.id,
      lines.map((l) => ({ productId: l.product.id, qty: l.qty })),
    );
    const invoiceOf = async (n: number, billed: typeof lines, lineIds: string[]) => {
      const sum = billed.reduce((s, l) => s + l.qty * l.price, 0);
      return prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-IF1S5-${RUN}-${tenantSeq}-${n}`,
          status: opts.writtenOff ? "WRITTEN_OFF" : opts.paid ? "PARTIAL" : "SENT",
          subtotal: sum,
          total: sum,
          items: {
            create: billed.map((l, k) => ({
              tenantId,
              orderItemId: lineIds[k],
              productId: l.product.id,
              description: l.product.name,
              qty: l.qty,
              unitPrice: l.price,
              subtotal: l.qty * l.price,
            })),
          } as any,
        },
      });
    };
    const invoice = opts.siblings
      ? await invoiceOf(1, [lines[0]], [items[0].id])
      : await invoiceOf(
          1,
          lines,
          items.map((i) => i.id),
        );
    if (opts.siblings) await invoiceOf(2, [lines[1]], [items[1].id]);
    if (opts.paid)
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: opts.paid.toFixed(2),
          method: "CASH",
          status: "PAID",
        } as any,
      });
    for (const p of opts.pays ?? [])
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: p.amount.toFixed(2),
          method: p.method ?? "CASH",
          status: p.status ?? "PAID",
        } as any,
      });
    const principal = {
      sub: admin,
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    return {
      tenantId,
      order,
      lineA: items[0],
      lineB: items[1],
      invoice,
      pA,
      pB,
      principal,
      baseline,
      customerId: customer.id,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  const run = (s: Seeded, dto: Record<string, unknown> = {}, key?: string) =>
    h.tenantCtx.run(s.tenantId, () => voider.voidSale(s.invoice.id, dto as any, s.principal, key));
  const newRows = async (s: Seeded) =>
    (
      await h.prisma.stockMovement.findMany({
        where: { tenantId: s.tenantId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    )
      .slice(s.baseline)
      .map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }));
  const onHand = async (productId: string) =>
    Number((await h.prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
  const stateOf = async (s: Seeded) => ({
    invoice: (await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } })).status,
    order: (await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } })).status,
  });
  const voidedRows = (s: Seeded) =>
    h.prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, entityId: s.invoice.id, action: "invoice.voided" },
    });
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e: any) {
      return { status: e.getStatus?.(), code: e.getResponse?.()?.code };
    }
    return "NO_REFUSAL";
  };

  void newRows;
  void voidedRows;
  void refusal;
  void stateOf;
  void run;
  const out: string[] = [];
  afterAll(() => {
    const text = out.join("\n") + "\n";
    if (process.env.W3068_OUT) writeFileSync(process.env.W3068_OUT, text);
    else process.stdout.write(text);
  });
  const J = JSON.stringify;
  const err = (e: any) => {
    const r = e?.getResponse?.();
    return (
      "REFUSED " +
      (e?.getStatus?.() ?? "") +
      " " +
      (r ? J({ code: r.code, message: r.message ?? r }) : String(e?.stack ?? e).slice(0, 600))
    );
  };
  const tryIt = async (fn: () => any): Promise<string> => {
    try {
      await fn();
      return "ok";
    } catch (e) {
      return err(e);
    }
  };
  let products: ProductsService;
  let credits: CreditNotesService;
  let memos: InlineReturnsService;
  beforeAll(async () => {
    const m = await Test.createTestingModule({
      providers: [
        ProductsService,
        { provide: PrismaService, useValue: h.prisma },
        { provide: StorageService, useValue: {} },
        { provide: AddonService, useValue: { hasAddon: async () => false } },
        {
          provide: SystemConfigService,
          useValue: { get: async () => null, getAll: async () => ({}) },
        },
        { provide: EntitlementsService, useValue: { hasFlag: async () => false } },
        entitlementAuthorityFromEntitlements,
        { provide: FeatureOverrideService, useValue: { get: async () => null } },
        { provide: PlanCatalogService, useValue: { upgradeTargetForFlag: async () => null } },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
      ],
    }).compile();
    products = m.get(ProductsService);
    const idem = new IdempotencyService();
    const pick = (T: any) => h.module.get(T) as any;
    const gw = pick(RouteFlowGateway);
    credits = new CreditNotesService(
      h.prisma,
      gw,
      pick(RegulatedLedgerService),
      pick(CommissionEngineService),
      pick(NumberingService),
      idem,
    );
    (h.invoicesService as any).creditNotes = credits;
    (h.orders as any).creditNotes = credits;
    const quoteService = new InlineReturnsQuoteService(
      h.prisma,
      new SystemConfigService(h.prisma, new EncryptionService({ get: () => undefined } as any)),
    );
    memos = new InlineReturnsService(
      h.prisma,
      gw,
      pick(RegulatedLedgerService),
      credits,
      pick(NumberingService),
      { hasAddon: async () => true } as any,
      quoteService,
      idem,
    );
  }, 60_000);

  type Sc = {
    name: string;
    from: number | null;
    to: number | null;
    reading?: "piece" | "box";
    price: number;
  };
  const SCS: Sc[] = [
    { name: "single to 24, pieces", from: null, to: 24, reading: "piece", price: 5 },
    { name: "single to 24, boxes", from: null, to: 24, reading: "box", price: 5 },
    { name: "24 to single", from: 24, to: null, price: 36 },
  ];
  const world = async (sc: Sc, on: boolean) => {
    const s = await seed({ on });
    const p = h.prisma,
      t = s.tenantId;
    const x = randomUUID().slice(0, 6);
    const as = <R>(fn: () => Promise<R>) => h.tenantCtx.run(t, fn);
    const cu = await p.user.create({
      data: {
        email: `b-${x}@example.invalid`,
        username: `b-${x}`,
        role: "CUSTOMER" as any,
        tenantId: t,
      },
    });
    const cust = await p.customer.create({
      data: { userId: cu.id, businessName: "Acme Corner", contactName: "Tester", tenantId: t },
    });
    const cat = await p.trackedCategory.create({
      data: {
        name: "Deposit " + x,
        taxType: "EXCISE_PER_UNIT" as any,
        rate: 0.1 as any,
        tenantId: t,
      } as any,
    });
    const prod = await p.product.create({
      data: {
        name: "Acme soda",
        unit: "ea",
        pricePerUnit: sc.price,
        currentStock: 1000,
        unitsPerBox: sc.from,
        trackedCategoryId: cat.id,
        tenantId: t,
      },
    });
    let orderId = "";
    let invId = ""; // an invoice with no order
    const order = () =>
      p.order.findUniqueOrThrow({ where: { id: orderId }, include: { lineItems: true } });
    const invoices = () =>
      p.invoice.findMany({
        where: orderId ? { orderId } : { id: invId },
        include: { items: true, payments: true },
        orderBy: { createdAt: "asc" },
      });
    const n = Number;
    const look = async () => {
      const invs = await invoices();
      let ord = "no order";
      if (orderId) {
        const o = await order();
        const l = o.lineItems[0];
        ord = `order ${o.status} q${n(l.qty)} inv'd ${n(l.invoicedQty)} upb=${l.unitsPerBox} $${n(l.unitPrice)} levy ${n(l.categoryTaxAmount)} total ${n(o.total)}`;
      }
      const bal =
        (await as(() => openBalancesByCustomer(p, [cust.id], new Date()))).get(cust.id) ?? 0;
      const led = (await p.regulatedSalesLedger.findMany({
        where: { tenantId: t },
        orderBy: { createdAt: "asc" },
      })) as any[];
      const cns = (await p.creditNote.findMany({
        where: { tenantId: t },
        include: { items: true },
      })) as any[];
      const rets = (await p.return.findMany({
        where: { tenantId: t },
        include: { items: true },
      })) as any[];
      const adv = (await p.advancePayment.findMany({ where: { tenantId: t } })) as any[];
      return [
        ord,
        `inv ${
          invs
            .map((i) => {
              const paid = i.payments.filter((y: any) => y.status === "PAID");
              return `${i.status} q${i.items.map((y) => n(y.qty)).join("+")} upb=${i.items.map((y) => y.unitsPerBox).join("+")} $${i.items.map((y) => n(y.unitPrice)).join("+")} TAX ${n(i.taxAmount)} TOTAL ${n(i.total)} paid ${paid.map((y: any) => `${y.method} ${n(y.amount)}`).join("+") || 0}`;
            })
            .join(" & ") || "none"
        }`,
        `owes ${bal}`,
        `credit ${cns.map((c) => `${c.status} ${n(c.amount)} used ${n(c.amountUsed)} [${c.items.map((y: any) => `q${n(y.qty)} net ${n(y.amount)} levy ${n(y.categoryTax)}`).join(";")}]`).join(", ") || "none"}${adv.length ? ` advance ${adv.map((y) => n(y.balance)).join("+")}` : ""}`,
        `return ${rets.map((y) => `${y.status} ${y.items.map((z: any) => `q${n(z.qty)} b${z.boxes} p${z.pieces} $${n(z.unitPrice)} sub ${n(z.subtotal)} levy ${n(z.categoryTax)}`).join(";")}`).join(", ") || "none"}`,
        `ledger ${led.map((y) => `${y.entryType} pcs ${n(y.unitBasisQty)} tax ${n(y.categoryTax)}`).join("; ") || "none"}`,
        `shelf ${await onHand(prod.id)}`,
      ].join(" | ");
    };
    const status = (st: string) =>
      as(() => h.orders.changeStatus(orderId, { status: st } as any, s.principal));
    const deliver = async () => {
      const done: string[] = [];
      for (const st of ["CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED"]) {
        const cur = (await order()).status;
        const seq = ["PENDING", "CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED"];
        if (seq.indexOf(cur) < seq.indexOf(st)) {
          const r = await tryIt(() => status(st));
          if (r !== "ok") done.push(st + " " + r);
        }
      }
      return done.join("; ") || "ok";
    };
    const send = async () => {
      const r: string[] = [];
      for (const i of await invoices())
        if (i.status === "DRAFT")
          r.push(
            await tryIt(() =>
              as(() => h.invoicesService.send(i.id, { principal: s.principal } as any)),
            ),
          );
      return r.join("; ") || "nothing to send";
    };
    const repack = (back = false) =>
      tryIt(() =>
        as(() =>
          products.update(
            prod.id,
            {
              unitsPerBox: back ? sc.from : sc.to,
              ...(back
                ? sc.from
                  ? { packReading: "piece" }
                  : {}
                : sc.reading
                  ? { packReading: sc.reading }
                  : {}),
            } as any,
            { packPrecondition: "internal", actorId: s.principal.sub, actorName: "a" },
          ),
        ),
      );
    return {
      s,
      p,
      t,
      x,
      as,
      cust,
      prod,
      look,
      order,
      invoices,
      deliver,
      send,
      repack,
      setOrder: (id: string) => (orderId = id),
      setInv: (id: string) => (invId = id),
      id: () => orderId,
    };
  };
  const newOrderId = async (w: any) =>
    (await w.p.order.findFirstOrThrow({ where: { customerId: w.cust.id } })).id;
  const sell = async (w: any) => {
    await w.as(() =>
      h.orders.createSale(
        {
          customerId: w.cust.id,
          items: [{ productId: w.prod.id, qty: 1 }],
          deliveredNow: false,
        } as any,
        w.s.principal,
      ),
    );
    w.setOrder(await newOrderId(w));
  };

  const OV = "count check";
  const live = async (w: any) => (await w.invoices()).filter((i: any) => i.status !== "VOID")[0];
  const save = async (w: any, it: any) => {
    const li = (await w.order()).lineItems[0];
    return tryIt(() =>
      w.as(() =>
        h.orders.updateOrderItems(
          w.id(),
          { items: [{ id: li.id, ...it }], ackSentRevert: true } as any,
          w.s.principal,
        ),
      ),
    );
  };
  const price = (w: any, v: number) => save(w, { unitPrice: v, overrideReason: OV });
  const bulk = async (w: any, v: number) => {
    const inv = await live(w);
    return tryIt(() =>
      w.as(() =>
        h.invoicesService.applyPriceAdjustment(inv.id, {
          items: inv.items.map((y: any) => ({ itemId: y.id, newUnitPrice: v })),
          scope: "ALL_CUSTOMER_SINCE",
          sinceDate: "2020-01-01",
        }),
      ),
    );
  };
  const invEdit = async (w: any, v: any) => {
    const inv = await live(w);
    return tryIt(() =>
      w.as(() =>
        h.invoicesService.update(
          inv.id,
          {
            expectedUpdatedAt: inv.updatedAt.toISOString(),
            reason: OV,
            items: inv.items.map((y: any) => ({
              id: y.id,
              productId: y.productId,
              description: y.description,
              qty: Number(y.qty),
              unitPrice: Number(y.unitPrice),
              taxRate: Number(y.taxRate ?? 0),
              discount: 0,
              ...v,
            })),
          } as any,
          w.s.principal,
        ),
      ),
    );
  };
  // The body of a save on the invoice edit page (apps/web: invoices/[id]/edit/page.tsx `hydrateLine`, _components/edit-body.ts
  // `editBody`); `composer`: a second save of the draft from the new-invoice form (invoices/new/page.tsx `buildInvoiceDto`).
  const formEdit = async (w: any, ch: { unitPrice?: number; units?: number }, composer = false) => {
    const inv = await live(w);
    const day = (d: any) => (d ? d.toISOString().slice(0, 10) : undefined);
    const items = inv.items.map((y: any) => {
      const own = { qty: Number(y.qty), boxes: y.boxes, pieces: y.pieces };
      const pack = y.boxes != null ? Number(y.unitsPerBox ?? packFromOwnSplit(own) ?? 0) : 0;
      const qty = ch.units ? ch.units * (pack || 1) : own.qty;
      const cut = normalizeBoxesPieces({ qty, unitsPerBox: pack });
      return {
        ...(composer ? {} : { id: y.id }),
        productId: y.productId,
        description: y.description,
        qty,
        unitPrice: ch.unitPrice ?? Number(y.unitPrice),
        taxRate: Number(y.taxRate ?? 0),
        ...(pack > 1 ? { boxes: cut.boxes, pieces: cut.pieces ?? 0 } : {}),
      };
    });
    const head = composer
      ? {}
      : {
          discount: Number(inv.discount ?? 0),
          shippingFee: Number(inv.shippingFee ?? 0),
          notes: inv.notes ?? "",
          terms: inv.terms ?? "",
          paymentTermsLabel: inv.paymentTermsLabel ?? "",
          referenceNumber: inv.referenceNumber ?? "",
          subject: inv.subject ?? "",
        };
    out.push(`body | ${J(items.map(({ id, productId, description, ...x }: any) => x))}`);
    return tryIt(() =>
      w.as(() =>
        h.invoicesService.update(
          inv.id,
          {
            ...(composer ? { customerId: w.cust.id } : {}),
            expectedUpdatedAt: inv.updatedAt.toISOString(),
            issueDate: day(inv.issueDate),
            dueDate: day(inv.dueDate),
            ...head,
            items,
          } as any,
          w.s.principal,
        ),
      ),
    );
  };
  const pay = async (w: any, amount: number) => {
    const inv = await live(w);
    return tryIt(() =>
      w.as(() =>
        h.invoicesService.recordPayment(
          inv.id,
          { amount, method: "CASH" } as any,
          { by: recorderOf(w.s.principal, "STAFF") } as any,
        ),
      ),
    );
  };
  const start = async (sc: Sc, line: string, on = false) => {
    const w = await world(sc, on);
    return {
      w,
      say: async (label: string, a: string) =>
        out.push(`${line} | ${label} | ${a} | ${await w.look()}`),
    };
  };
  const soldAndSent = async (w: any, say: any) => {
    await say("a sold", await tryIt(() => sell(w)));
    await say("b delivered, sent", `${await w.deliver()}; ${await w.send()}`);
  };
  const heal = async (w: any, say: any, v: number) => {
    await say("y pack put back", await w.repack(true));
    await say(
      "z price saved after that",
      w.id() ? await price(w, v) : await invEdit(w, { unitPrice: v, overrideReason: OV }),
    );
  };

  for (const sc of SCS) {
    it(`1 paid | ${sc.name}`, async () => {
      const total = sc.price + (sc.from ? 2.4 : 0.1);
      for (const [pn, amt] of [
        ["part paid", 2],
        ["fully paid", total],
      ] as const)
        for (const ed of [
          "price",
          "save only",
          "qty 2",
          "invoice price",
          "invoice price, switch on",
          "bulk price",
        ]) {
          const { w, say } = await start(sc, `1 ${pn} | ${sc.name} | ${ed}`, ed.endsWith("on"));
          await soldAndSent(w, say);
          await say("c paid", await pay(w, amt));
          await say("d pack changed", await w.repack());
          const np = sc.price + 1;
          const r =
            ed === "price"
              ? await price(w, np)
              : ed === "save only"
                ? await save(w, { unitPrice: sc.price })
                : ed === "qty 2"
                  ? await save(w, { qty: 2 })
                  : ed === "bulk price"
                    ? await bulk(w, np)
                    : await invEdit(w, { unitPrice: np });
          await say("f edited", r);
          const i = await live(w);
          const left =
            Math.round(
              (Number(i.total) -
                i.payments
                  .filter((y: any) => y.status === "PAID")
                  .reduce((q: number, y: any) => q + Number(y.amount), 0)) *
                100,
            ) / 100;
          if (r === "ok" && left > 0) await say(`g rest paid ${left}`, await pay(w, left));
          if (ed === "price" || ed === "qty 2") await heal(w, say, sc.price + 1);
        }
    }, 600_000);
    it(`2 credit memo | ${sc.name}`, async () => {
      for (const edited of [false, true])
        for (const kind of [
          "amount memo on the line",
          "product memo, 1 piece",
          sc.to ? "product memo, 1 box" : "product memo, 24 pieces",
        ]) {
          const { w, say } = await start(
            sc,
            `2 ${edited ? "after a price edit" : "untouched"} | ${sc.name} | ${kind}`,
          );
          await soldAndSent(w, say);
          await say("d pack changed", await w.repack());
          if (edited) await say("e price edit", await price(w, sc.price + 1));
          const inv = await live(w);
          const it0 = inv.items[0];
          let r = "";
          if (kind.startsWith("amount"))
            r = await tryIt(() =>
              w.as(() =>
                credits.create({
                  customerId: w.cust.id,
                  invoiceId: inv.id,
                  amount: Number(it0.subtotal),
                  reason: "Came back",
                  items: [{ invoiceItemId: it0.id, amount: Number(it0.subtotal), qty: 1 }],
                } as any),
              ),
            );
          else {
            const q = kind.endsWith("box")
              ? { boxes: 1, pieces: 0 }
              : { boxes: 0, pieces: kind.endsWith("24 pieces") ? 24 : 1 };
            const body = {
              customerId: w.cust.id,
              orderId: w.id(),
              sourceOrderId: w.id(),
              returnKey: randomUUID(),
              reason: "EXCESS_ORDER",
              items: [{ productId: w.prod.id, qty: 1, ...q }],
            };
            r = await tryIt(async () => {
              const quote: any = await w.as(() =>
                memos.quote(body as any, w.s.principal, "credit-memo"),
              );
              out.push(`2 | ${sc.name} | ${kind} | quote | ${J(quote).slice(0, 900)}`);
            });
            if (r === "ok")
              r = await tryIt(() =>
                w.as(() =>
                  memos.capture(
                    { ...body, resolution: "STORE_CREDIT" } as any,
                    w.s.principal,
                    "credit-memo",
                  ),
                ),
              );
          }
          await say("f memo", r);
          const cn: any = await w.p.creditNote.findFirst({ where: { tenantId: w.t } });
          if ((cn && cn.status === "OPEN") || (cn && Number(cn.amountUsed) === 0))
            await say(
              "g memo used on its invoice",
              await tryIt(() =>
                w.as(() =>
                  credits.applyToInvoice(cn.id, inv.id, recorderOf(w.s.principal, "STAFF")),
                ),
              ),
            );
          await heal(w, say, sc.price + 2);
        }
    }, 600_000);
    it(`3 void and bill again | ${sc.name}`, async () => {
      for (const state of [
        "draft, not delivered",
        "draft, delivered",
        "sent",
        "sent, price edit first",
      ]) {
        const { w, say } = await start(sc, `3 ${state} | ${sc.name}`);
        if (state.startsWith("sent")) await soldAndSent(w, say);
        else {
          await say("a sold", await tryIt(() => sell(w)));
          if (!state.endsWith("not delivered")) await say("b delivered", await w.deliver());
        }
        await say("d pack changed", await w.repack());
        if (state.endsWith("first")) await say("e price edit", await price(w, sc.price + 1));
        const inv = await live(w);
        await say(
          "f voided",
          await tryIt(() =>
            w.as(() => h.invoicesService.voidInvoice(inv.id, w.s.principal, { reason: OV } as any)),
          ),
        );
        await say(
          "g billed again",
          await tryIt(() => w.as(() => h.invoicesService.createInvoiceFromOrder(w.id()))),
        );
        await say("h delivered, sent", `${await w.deliver()}; ${await w.send()}`);
        if (state === "sent") await say("i price edit", await price(w, sc.price + 1));
        await heal(w, say, sc.price + 2);
      }
    }, 600_000);
    it(`4 no order | ${sc.name}`, async () => {
      for (const state of ["draft", "sent"])
        for (const ed of ["untouched", "price", "qty 2", "bulk price", "notes only"]) {
          const { w, say } = await start(sc, `4 ${state} | ${sc.name} | ${ed}`);
          await say(
            "a billed",
            await tryIt(async () => {
              const i: any = await w.as(() =>
                h.invoicesService.create(
                  {
                    customerId: w.cust.id,
                    items: [
                      {
                        description: "Acme soda",
                        productId: w.prod.id,
                        qty: 1,
                        unitPrice: sc.price,
                      },
                    ],
                  } as any,
                  w.s.principal,
                ),
              );
              w.setInv(i.id);
            }),
          );
          if (state === "sent") await say("b sent", await w.send());
          await say("d pack changed", await w.repack());
          const np = sc.price + 1;
          if (ed === "price")
            await say("f edited", await invEdit(w, { unitPrice: np, overrideReason: OV }));
          if (ed === "qty 2") await say("f edited", await invEdit(w, { qty: 2 }));
          if (ed === "notes only") await say("f edited", await invEdit(w, {}));
          if (ed === "bulk price") await say("f edited", await bulk(w, np));
          await say("g sent after", await w.send());
          if (ed !== "untouched") await heal(w, say, sc.price + 2);
        }
    }, 600_000);
    it(`5 more | ${sc.name}`, async () => {
      const total = sc.price + (sc.from ? 2.4 : 0.1);
      const np = sc.price + 1;
      for (const [pn, amt] of [
        ["part paid", 2],
        ["fully paid", total],
      ] as const)
        for (const ed of ["price", "qty 2"]) {
          const { w, say } = await start(
            sc,
            `5 corrected before the rest is paid, ${pn} | ${sc.name} | ${ed}`,
          );
          await soldAndSent(w, say);
          await say("c paid", await pay(w, amt));
          await say("d pack changed", await w.repack());
          await say("f edited", ed === "price" ? await price(w, np) : await save(w, { qty: 2 }));
          await heal(w, say, np + (ed === "price" ? 0.01 : 0));
        }
      for (const how of ["amount memo, no line", "after a wrong edit paid in full: memo of 2.30"]) {
        const { w, say } = await start(sc, `5 ${how} | ${sc.name}`);
        await soldAndSent(w, say);
        await say("d pack changed", await w.repack());
        if (how.startsWith("after")) {
          await say("e price edit", await price(w, np));
          await say("e paid", await pay(w, Number((await live(w)).total)));
        }
        const inv = await live(w);
        const amount = how.startsWith("after") ? 2.3 : Number(inv.total);
        await say(
          "f memo",
          await tryIt(() =>
            w.as(() =>
              credits.create({
                customerId: w.cust.id,
                invoiceId: inv.id,
                amount,
                reason: "Tax",
              } as any),
            ),
          ),
        );
      }
      for (const fix of [
        "price again, pack left as it is",
        "pack put back, then bulk price",
        "qty back to 1 after qty 2",
      ])
        for (const first of ["price", "bulk price"]) {
          const { w, say } = await start(sc, `5 no order, sent, ${first} | ${sc.name} | ${fix}`);
          await say(
            "a billed",
            await tryIt(async () => {
              const i: any = await w.as(() =>
                h.invoicesService.create(
                  {
                    customerId: w.cust.id,
                    items: [
                      {
                        description: "Acme soda",
                        productId: w.prod.id,
                        qty: 1,
                        unitPrice: sc.price,
                      },
                    ],
                  } as any,
                  w.s.principal,
                ),
              );
              w.setInv(i.id);
            }),
          );
          await w.send();
          await say("d pack changed", await w.repack());
          await say(
            "f edited",
            first === "price"
              ? await invEdit(w, { unitPrice: np, overrideReason: OV })
              : await bulk(w, np),
          );
          if (fix.startsWith("price"))
            await say("z", await invEdit(w, { unitPrice: np + 1, overrideReason: OV }));
          else if (fix.startsWith("pack")) {
            await say("y", await w.repack(true));
            await say("z", await bulk(w, np + 1));
          } else {
            await say("y", await invEdit(w, { qty: 2 }));
            await say("z", await invEdit(w, { qty: 1 }));
          }
        }
    }, 600_000);
    it(`6 the web forms' own bodies | ${sc.name}`, async () => {
      const np = sc.price + 1;
      const total = sc.price + (sc.from ? 2.4 : 0.1);
      // How the line was stored: by the web form (a pack goes with its split), or by a caller that sent a bare count.
      for (const stored of sc.from ? ["split", "no split"] : ["no split"]) {
        const split = stored === "split" ? { qty: sc.from!, boxes: 1, pieces: 0 } : { qty: 1 };
        const noOrder = (w: any) =>
          tryIt(async () => {
            const i: any = await w.as(() =>
              h.invoicesService.create(
                {
                  customerId: w.cust.id,
                  items: [
                    {
                      productId: w.prod.id,
                      description: "Acme soda",
                      unitPrice: sc.price,
                      taxRate: 0,
                      ...split,
                    },
                  ],
                } as any,
                w.s.principal,
              ),
            );
            w.setInv(i.id);
          });
        const sale = async (w: any, say: any) => {
          await say(
            "a sold",
            await tryIt(async () => {
              await w.as(() =>
                h.orders.createSale(
                  {
                    customerId: w.cust.id,
                    items: [{ productId: w.prod.id, unitPrice: sc.price, ...split }],
                    deliveredNow: false,
                  } as any,
                  w.s.principal,
                ),
              );
              w.setOrder(await newOrderId(w));
            }),
          );
          await say("b delivered, sent", `${await w.deliver()}; ${await w.send()}`);
        };
        for (const state of ["draft", "sent"])
          for (const ed of [
            "price",
            "qty 2",
            "bulk price",
            "notes only",
            ...(state === "draft" ? ["composer price", "composer qty 2"] : []),
          ]) {
            const { w, say } = await start(
              sc,
              `6 no order, ${state} | ${sc.name} | ${stored} | ${ed}`,
            );
            await say("a billed", await noOrder(w));
            if (state === "sent") await say("b sent", await w.send());
            await say("d pack changed", await w.repack());
            const ch = ed.endsWith("price")
              ? { unitPrice: np }
              : ed.endsWith("qty 2")
                ? { units: 2 }
                : {};
            await say(
              "f edited",
              ed === "bulk price"
                ? await bulk(w, np)
                : await formEdit(w, ch, ed.startsWith("composer")),
            );
            await say("g sent after", await w.send());
            await say("y pack put back", await w.repack(true));
            await say("z price saved after that", await formEdit(w, { unitPrice: np + 1 }));
          }
        for (const [pn, amt] of [
          ["part paid", 2],
          ["fully paid", total],
        ] as const)
          for (const ed of ["price", "qty 2"]) {
            const { w, say } = await start(
              sc,
              `6 sale, switch on, ${pn} | ${sc.name} | ${stored} | invoice ${ed}`,
              true,
            );
            await sale(w, say);
            await say("c paid", await pay(w, amt));
            await say("d pack changed", await w.repack());
            await say(
              "f edited",
              await formEdit(w, ed === "price" ? { unitPrice: np } : { units: 2 }),
            );
          }
        for (const paid of [0, total])
          for (const ed of ["price", "price, screen body", "qty 2"]) {
            const { w, say } = await start(
              sc,
              `6 sale, ${paid ? "fully paid" : "unpaid"} | ${sc.name} | ${stored} | order ${ed}`,
            );
            await sale(w, say);
            if (paid) await say("c paid", await pay(w, paid));
            await say("d pack changed", await w.repack());
            const two =
              stored === "split" ? { qty: 2 * sc.from!, boxes: 2, pieces: 0 } : { qty: 2 };
            await say(
              "f edited",
              await save(
                w,
                ed !== "qty 2"
                  ? {
                      action: "UPDATE",
                      unitPrice: np,
                      ...(ed === "price"
                        ? { overrideReason: OV }
                        : stored === "split"
                          ? { qty: sc.from, boxes: 1, pieces: 0 }
                          : { qty: 1 }),
                    }
                  : { action: "UPDATE", ...two, correctDelivered: true },
              ),
            );
          }
      }
    }, 600_000);
  }
});
