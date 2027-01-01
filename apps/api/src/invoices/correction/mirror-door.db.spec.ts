/**
 * W-2592 (decision 2026-12-21, rule 3), real Postgres: an undelivered order's DRAFT invoice takes a line edit through
 * PATCH /invoices/:id as ONE order edit, so the invoice door and the order door leave the same rows, totals and stock.
 *
 * Parity cases seed one shape on two tenants, make the same change through each door and compare everything written.
 * The door is open only for a tenant whose stored mode row `invoice_edit_before_delivery` reads "on".
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2592-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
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
import type { UpdateFromOrderChoice } from "@routeflow/types";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { describeDb } from "../../common/testing/db-spec";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { openBalancesByCustomer } from "../../customers/open-balances";
import { latestEditRevisionNumber } from "../../orders/order-revisions";
import { UpdateFromOrderService } from "../update-from-order";
import { SYSTEM_RECORDER } from "../payment-row-writer";
import { InvoiceSaleEditor } from "./invoice-line-to-order-edit";
import { buildInvoiceLedHarness, deleteTestTenants } from "./testing/invoice-led-db-harness";
import { attachInvoicesNeedReview } from "../../orders/order-invoices-review";
import { PickupCompleteService } from "../../orders/counter-sale/pickup-complete.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const MODE_KEY = "invoice_edit_before_delivery";
const LOCKED_400 =
  /^This invoice mirrors order #.* and can't be sent or edited until the order is delivered\. Edit the order instead — the invoice updates automatically\.$/;
let seq = 0;
/** Consecutive starts: payment numbers carry an id's first six characters and are unique across businesses. */
const ID_FROM = parseInt(randomUUID().slice(0, 6), 16);
const nextId = () =>
  ((ID_FROM + seq) % 0x1000000).toString(16).padStart(6, "0") + randomUUID().slice(6);

type Role = "TENANT_ADMIN" | "OPERATOR" | "DRIVER" | "CUSTOMER";
interface Shape {
  mode?: "on" | "off" | null;
  status?: "PENDING" | "CONFIRMED" | "OUT_FOR_DELIVERY";
  path?: "PICKUP" | "ROUTE" | "SHIP";
  run?: "SCHEDULED" | "IN_PROGRESS";
  /** B is a separate-invoice category line on its own -R1 draft, its SALE row booked. */
  split?: boolean;
  /** Two part drafts with no category: A on the first, B on -R1 (`lineC` on the first too). */
  partials?: boolean;
  /** A hand-added $10 fee line on every draft; or on the standard draft of a split only, twice there, or on -R1 only. */
  fee?: boolean | "standard" | "two" | "sibling";
  /** 2 x C at $3 on the standard draft too. */
  lineC?: boolean;
  /** With `split`: 2 x D at $6, of a second separate-invoice category, on its own -R2 draft. */
  third?: boolean;
  /** The draft isn't fully linked: B's row names no order line, or A is billed 6 of 10. */
  loose?: "unlinked" | "short";
  /** Free units on A (a "buy N get M" offer). */
  free?: number;
  /** A line sold by the Case of 24, in place of A. */
  unit?: boolean;
  /** A deposit: the invoice is issued, PARTIAL, with this much CASH on it. */
  deposit?: number;
  /** A credit memo of this many pieces of A, on the draft's line. */
  credited?: number;
  /** The memo names no invoice: it hangs on a return, as the products path writes it. */
  memoAlone?: boolean;
  /** The invoice-led switch (`invoice_edit_moves_stock`). */
  led?: boolean;
  /** B already delivered (a reopened order). */
  deliveredB?: boolean;
}

describeDb("W-2592: an invoice's lines edited before delivery, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const created: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    // the harness answers the invoice-led switch only; the carrier case needs a business that bills at shipment
    const inner = h.orders.featureConfig;
    const featureConfig = {
      getEffectiveMode: (t: string, key: string) =>
        key === "fulfilment_model" ? Promise.resolve("both") : inner.getEffectiveMode(t, key),
    };
    h.orders.featureConfig = featureConfig;
    (h.invoicesService as any).featureConfig = featureConfig;
    new InvoiceSaleEditor(
      h.prisma,
      h.invoicesService,
      h.orders,
      featureConfig as any,
    ).onModuleInit();
  }, 120_000);
  let noTax: unknown;
  beforeEach(() => void (noTax ??= h.orders.systemConfig));
  afterEach(() => {
    h.orders.systemConfig = noTax;
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    if (h) await deleteTestTenants(h.prisma, created);
    await h?.prisma.$disconnect();
  }, 600_000); // one business per test, over 600 of them

  /** An undelivered sale of 10 x A at $5 and 5 x B at $4, its SALE rows and its draft invoice(s). */
  async function seed(o: Shape = {}) {
    const prisma: any = h.prisma;
    seq += 1;
    const slug = assertTestTenant(`qa-w2592-${RUN}-${seq}`, "mirror-door.db.spec.ts");
    const tenantId = (
      await prisma.tenant.create({ data: { id: nextId(), slug, name: `Acme ${slug}` } })
    ).id;
    created.push(tenantId);
    if (o.led) h.switchOn.add(tenantId);
    if (o.deposit)
      await prisma.systemConfig.create({
        data: { tenantId, key: "invoices.correctIssued", value: "true" },
      });
    if (o.mode !== null)
      await prisma.tenantFeatureConfig.create({
        data: { tenantId, featureKey: MODE_KEY, mode: o.mode ?? "on", reason: "test" },
      });
    const users = {} as Record<Role, string>;
    for (const role of ["TENANT_ADMIN", "OPERATOR", "DRIVER", "CUSTOMER"] as const)
      // eslint-disable-next-line no-await-in-loop
      users[role] = (
        await prisma.user.create({
          data: {
            email: `${role.toLowerCase()}-${slug}@example.invalid`,
            username: `${role.toLowerCase()}-${slug}`,
            role,
            tenantId,
          },
        })
      ).id;
    const customer = await prisma.customer.create({
      data: { userId: users.CUSTOMER, businessName: "Acme Retail", contactName: "T", tenantId },
    });
    const product = (tag: string, price: number, more = {}) =>
      prisma.product.create({
        data: {
          name: tag,
          unit: "ea",
          pricePerUnit: price,
          currentStock: 500,
          tenantId,
          ...more,
        },
      });
    const category = o.split
      ? await prisma.trackedCategory.create({
          data: { tenantId, name: `cat-${slug}`, invoiceTreatment: "SEPARATE_INVOICE" },
        })
      : null;
    const pA = await product("A", o.unit ? 1 : 5);
    const pB = await product("B", 4, category ? { trackedCategoryId: category.id } : {});
    const pC = await product("C", 3);
    // B's own category, on no draft of the sale yet
    const pE = await product("E", 7, category ? { trackedCategoryId: category.id } : {});
    // a second separate-invoice category, on no draft of the sale
    const pD = category
      ? await product("D", 6, {
          trackedCategoryId: (
            await prisma.trackedCategory.create({
              data: { tenantId, name: `cat2-${slug}`, invoiceTreatment: "SEPARATE_INVOICE" },
            })
          ).id,
        })
      : null;
    if (o.unit)
      await prisma.productUnit.create({
        data: { tenantId, productId: pA.id, label: "Case", factorToBase: 24, price: "24.00" },
      });
    const run = o.run
      ? await prisma.routeRun.create({
          data: {
            tenantId,
            status: o.run,
            scheduledDate: new Date(),
            routeId: (await prisma.route.create({ data: { tenantId, name: `R ${slug}` } })).id,
          },
        })
      : null;
    const lines = [
      o.unit
        ? {
            p: pA,
            qty: 72,
            sum: 72,
            split: { unitLabel: "Case", unitsPerBox: 24, boxes: 3, pieces: 0, unitPrice: 24 },
          }
        : {
            p: pA,
            qty: 10,
            sum: 50 - 5 * (o.free ?? 0),
            split: { unitPrice: 5, ...(o.free ? { promoFreeUnits: o.free } : {}) },
          },
      { p: pB, qty: 5, sum: 20, split: { unitPrice: 4 } },
      ...(o.lineC ? [{ p: pC, qty: 2, sum: 6, split: { unitPrice: 3 } }] : []),
      ...(o.third ? [{ p: pD, qty: 2, sum: 12, split: { unitPrice: 6 } }] : []),
    ];
    const total = lines.reduce((s, l) => s + l.sum, 0);
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        status: o.status ?? "PENDING",
        fulfillPath: o.path ?? "PICKUP",
        routeRunId: run?.id ?? null,
        subtotal: total,
        total,
        hasRegulated: !!category,
      },
    });
    const items: any[] = [];
    for (const l of lines)
      items.push(
        // eslint-disable-next-line no-await-in-loop
        await prisma.orderItem.create({
          data: {
            tenantId,
            orderId: order.id,
            position: items.length,
            productId: l.p.id,
            status: o.deliveredB && l.p === pB ? "DELIVERED" : "PENDING",
            qty: l.qty,
            deliveredQty: o.deliveredB && l.p === pB ? l.qty : 0,
            invoicedQty: o.loose === "short" && l.p === pA ? 6 : l.qty,
            subtotal: l.sum,
            trackedCategoryId: l.p.trackedCategoryId ?? null,
            ...l.split,
          },
        }),
      );
    await h.bookSale(
      tenantId,
      order.id,
      lines.map((l) => ({ productId: l.p.id, qty: l.qty })),
    );
    const invoiceGroupId = o.split ? randomUUID() : null;
    const parted = !!o.split || !!o.partials;
    const invoiceOf = (suffix: string, idx: number[]) => {
      const here = suffix ? ["sibling"] : ["standard", "two"];
      const fees = o.fee === true || here.includes(o.fee as string) ? (o.fee === "two" ? 2 : 1) : 0;
      const short = (i: number) => (o.loose === "short" && i === 0 ? { qty: 6, sum: 30 } : null);
      const sum = idx.reduce((s, i) => s + (short(i) ?? lines[i]).sum, 0) + fees * 10;
      return prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-W2592-${RUN}-${seq}${suffix}`,
          invoiceGroupId,
          status: o.deposit ? "PARTIAL" : "DRAFT",
          ...(o.deposit ? { depositPercent: 80 } : {}),
          subtotal: sum,
          total: sum,
          items: {
            create: [
              ...idx.map((i) => ({
                tenantId,
                orderItemId: o.loose === "unlinked" && i === 1 ? null : items[i].id,
                productId: lines[i].p.id,
                description: lines[i].p.name,
                qty: (short(i) ?? lines[i]).qty,
                subtotal: (short(i) ?? lines[i]).sum,
                trackedCategoryId: items[i].trackedCategoryId,
                position: i,
                ...lines[i].split,
              })),
              ...Array.from({ length: fees }, (_, k) => ({
                tenantId,
                description: "Delivery fee",
                qty: 1,
                unitPrice: 10,
                subtotal: 10,
                position: 9 + k,
              })),
            ],
          },
        },
        include: { items: true },
      });
    };
    const onC = o.lineC ? [2] : [];
    const invoice = await invoiceOf("", parted ? [0, ...onC] : [0, 1, ...onC]);
    const sibling = parted ? await invoiceOf("-R1", [1]) : null;
    if (o.third) await invoiceOf("-R2", [lines.length - 1]);
    if (sibling && category)
      await prisma.regulatedSalesLedger.create({
        data: {
          tenantId,
          trackedCategoryId: category.id,
          entryType: "SALE",
          orderId: order.id,
          orderItemId: items[1].id,
          invoiceId: sibling.id,
          invoiceItemId: sibling.items[0].id,
          qty: 5,
          netSales: 20,
          soldAt: new Date(),
          periodBucket: new Date().toISOString().slice(0, 7),
        },
      });
    if (o.deposit)
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: o.deposit.toFixed(2),
          method: "CASH",
          status: "PAID",
        },
      });
    const creditedLine = invoice.items.find((i: any) => i.productId === pA.id).id;
    if (o.credited) {
      const note = await prisma.creditNote.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceId: o.memoAlone ? null : invoice.id,
          creditNoteNumber: `CN-W2592-${RUN}-${seq}`,
          amount: o.credited * 5,
          status: "ISSUED",
          ...(o.memoAlone
            ? {}
            : {
                items: {
                  create: [
                    {
                      tenantId,
                      invoiceItemId: creditedLine,
                      qty: o.credited,
                      amount: o.credited * 5,
                    },
                  ],
                },
              }),
        },
      });
      if (o.memoAlone)
        await prisma.return.create({
          data: {
            tenantId,
            customerId: customer.id,
            orderId: order.id,
            kind: "INLINE",
            reason: "DAMAGED",
            status: "PENDING",
            creditNoteId: note.id,
            items: {
              create: [
                {
                  tenantId,
                  productId: pA.id,
                  qty: o.credited,
                  sourceInvoiceItemId: creditedLine,
                  sourceOrderId: order.id,
                },
              ],
            },
          },
        });
    }
    const principal = (role: Role = "TENANT_ADMIN", more = {}): JwtPayload =>
      ({
        sub: users[role],
        username: role,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
        ...more,
      }) as unknown as JwtPayload;
    return {
      tenantId,
      users,
      order,
      items,
      invoice,
      sibling,
      category,
      pA,
      pB,
      pC,
      pD,
      pE,
      principal,
      b7: false, // two more of B on the order (`moreB`)
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  type Change = {
    a?: Record<string, unknown> | "REMOVE";
    b?: Record<string, unknown> | "REMOVE";
    /** The stored C line (`lineC`) taken off. */
    c?: Record<string, unknown> | "REMOVE";
    addC?: number;
    addD?: number;
    /** A's line becomes this many C. */
    swapA?: number;
    /** B's line becomes this many E. */
    swapB?: number;
    dropFee?: boolean;
    fee?: Record<string, unknown>;
    /** W-2653: a line with no product, $10. */
    charge?: boolean;
  };
  const CUT_AND_ADD: Change = { a: { qty: 8 }, addC: 2 };

  /** The body the invoice page would send for `change`: the stored lines, both tokens as read now. */
  async function bodyOf(s: Seeded, change: Change, invoiceId = s.invoice.id) {
    const inv: any = await h.prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { items: { orderBy: { position: "asc" } } },
    });
    const swap = change.swapA && { productId: s.pC.id, qty: change.swapA, unitPrice: 3 };
    const swapB = change.swapB && { productId: s.pE.id, qty: change.swapB, unitPrice: 7 };
    const of = (r: any) =>
      r.productId === s.pA.id
        ? (change.a ?? swap)
        : r.productId === s.pB.id
          ? (change.b ?? swapB)
          : r.productId === s.pC.id
            ? change.c
            : change.dropFee
              ? "REMOVE"
              : change.fee;
    return {
      items: [
        ...inv.items
          .filter((r: any) => of(r) !== "REMOVE")
          .map((r: any) => ({
            id: r.id,
            ...(r.productId ? { productId: r.productId } : {}),
            description: r.description,
            qty: r.unitLabel ? r.boxes : Number(r.qty),
            unitPrice: Number(r.unitPrice),
            ...(r.unitLabel ? { unitLabel: r.unitLabel } : {}),
            ...(r.promoFreeUnits ? { promoFreeUnits: r.promoFreeUnits } : {}),
            ...((of(r) as object) ?? {}),
          })),
        ...(change.addC
          ? [{ productId: s.pC.id, description: "C", qty: change.addC, unitPrice: 3 }]
          : []),
        ...(change.addD
          ? [{ productId: s.pD.id, description: "D", qty: change.addD, unitPrice: 6 }]
          : []),
        ...(change.charge ? [{ description: "Delivery", qty: 1, unitPrice: 10 }] : []),
      ],
      expectedUpdatedAt: inv.updatedAt.toISOString(),
      expectedOrderRevisionNumber: await latestEditRevisionNumber(h.prisma as any, s.order.id),
    } as any;
  }
  const save = (s: Seeded, dto: any, actor = s.principal(), id = s.invoice.id) =>
    h.tenantCtx.run(s.tenantId, () => h.invoicesService.update(id, dto, actor));
  const preview = (s: Seeded, dto: any, actor = s.principal(), id = s.invoice.id) =>
    h.tenantCtx.run(s.tenantId, () => h.invoicesService.previewEdit(id, dto, actor));
  const byInvoice = async (s: Seeded, change: Change, id = s.invoice.id) =>
    save(s, await bodyOf(s, change, id), s.principal(), id);
  /** The same change as the order page sends it. */
  const byOrder = (s: Seeded, change: Change) => {
    const entry = (line: any, c: Change["a"]) =>
      !c
        ? []
        : [c === "REMOVE" ? { id: line.id, action: "CANCEL" } : { id: line.id, ...(c as object) }];
    return h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        {
          replaceAll: false,
          items: [
            ...entry(s.items[0], change.swapA ? "REMOVE" : change.a),
            ...entry(s.items[1], change.swapB ? "REMOVE" : change.b),
            ...entry(s.items[2], change.c),
            ...(change.addC ? [{ productId: s.pC.id, qty: change.addC, unitPrice: 3 }] : []),
            ...(change.swapA ? [{ productId: s.pC.id, qty: change.swapA, unitPrice: 3 }] : []),
            ...(change.swapB ? [{ productId: s.pE.id, qty: change.swapB, unitPrice: 7 }] : []),
          ],
        },
        s.principal(),
      ),
    );
  };
  const outcome = async (p: Promise<unknown>) => {
    try {
      await p;
      return "saved" as const;
    } catch (e: any) {
      if (typeof e?.getStatus !== "function") throw e;
      const r = e.getResponse();
      return {
        status: e.getStatus(),
        code: r.code ?? null,
        ...(r.reason ? { reason: r.reason } : {}),
        message: r.message,
      };
    }
  };

  /** What the invoice page is told: may this person change this invoice's lines here? */
  const offered = async (s: Seeded, actor = s.principal(), id = s.invoice.id) =>
    ((await h.tenantCtx.run(s.tenantId, () => h.invoicesService.findOne(id, actor))) as any)
      .linesEditableBeforeDelivery;

  /** Everything either door may write, with no ids or times, so two tenants compare. */
  async function book(s: Seeded) {
    const p: any = h.prisma;
    const w = { tenantId: s.tenantId };
    const n = (v: unknown) => (v == null ? null : Number(v));
    const tag = (id: string | null) =>
      ({ [s.pA.id]: "A", [s.pB.id]: "B", [s.pC.id]: "C" })[id ?? ""] ?? null;
    const invoices = await p.invoice.findMany({
      where: w,
      orderBy: { invoiceNumber: "asc" },
      include: { items: { orderBy: [{ position: "asc" }, { description: "asc" }] } },
    });
    const order = await p.order.findUniqueOrThrow({ where: { id: s.order.id } });
    const lines = await p.orderItem.findMany({ where: w });
    const stock = await p.stockMovement.findMany({ where: w, orderBy: { createdAt: "asc" } });
    const ledger = await p.regulatedSalesLedger.findMany({ where: w });
    const key = (x: object) => JSON.stringify(x);
    const sorted = (xs: any[]): any[] => xs.sort((a, b) => (key(a) < key(b) ? -1 : 1));
    return {
      invoices: invoices.map((i: any) => ({
        no: i.invoiceNumber.replace(/^INV-W2592-[0-9a-f]+-\d+/, ""),
        status: i.status,
        subtotal: n(i.subtotal),
        tax: n(i.taxAmount),
        shipping: n(i.shippingFee),
        discount: n(i.discount),
        total: n(i.total),
        items: i.items.map((r: any) => ({
          p: tag(r.productId),
          text: r.description,
          qty: n(r.qty),
          price: n(r.unitPrice),
          subtotal: n(r.subtotal),
          tax: n(r.taxRate),
          unit: [r.unitLabel, r.unitsPerBox, r.boxes, r.pieces],
          linked: !!r.orderItemId,
        })),
      })),
      order: {
        status: order.status,
        subtotal: n(order.subtotal),
        tax: n(order.tax),
        total: n(order.total),
        revision: await latestEditRevisionNumber(p, s.order.id),
      },
      lines: sorted(
        lines.map((l: any) => ({
          p: tag(l.productId),
          status: l.status,
          qty: n(l.qty),
          invoiced: n(l.invoicedQty),
          price: n(l.unitPrice),
          subtotal: n(l.subtotal),
          unit: [l.unitLabel, l.unitsPerBox, l.boxes, l.pieces],
        })),
      ),
      stock: sorted(
        stock.map((m: any) => ({ p: tag(m.productId), type: m.type, q: n(m.quantity) })),
      ),
      ledger: sorted(
        ledger.map((l: any) => ({ type: l.entryType, qty: n(l.qty), net: n(l.netSales) })),
      ),
      credits: (await p.creditNote.findMany({ where: w })).map((c: any) => n(c.amount)).sort(),
      payments: (await p.invoicePayment.findMany({ where: w }))
        .map((x: any) => `${x.method} ${x.status} ${n(x.amount)}`)
        .sort(),
    };
  }
  /** What a refusal or a preview must leave alone, tokens included. */
  const everything = async (s: Seeded) => ({
    book: await book(s),
    tokens: (await h.prisma.invoice.findMany({ where: { tenantId: s.tenantId } }))
      .map((i) => `${i.id} ${i.updatedAt.toISOString()} ${i.notes}`)
      .sort(),
    rows: (await h.prisma.invoiceItem.findMany({ where: { tenantId: s.tenantId } }))
      .map((i) => i.id)
      .sort(),
    audits: await h.prisma.auditLog.count({ where: { tenantId: s.tenantId } }),
  });

  // --- 4: the two doors write the same ------------------------------------------------------------------------------

  it.each<[string, Shape, Change]>([
    ["a plain draft: a cut and an added line", {}, CUT_AND_ADD],
    ["the invoice-led switch on as well", { led: true }, CUT_AND_ADD],
    ["a price", {}, { a: { unitPrice: 4.5, overrideReason: "agreed" } }],
    ["a line taken off", {}, { b: "REMOVE" }],
    ["a hand-added fee", { fee: true }, CUT_AND_ADD],
    ["a regulated split, the standard draft", { split: true }, CUT_AND_ADD],
    ["a line swapped for another product", {}, { swapA: 4 }],
    ["a price of 0", {}, { a: { unitPrice: 0, overrideReason: "sample" } }],
    ["a line with free units", { free: 2 }, { a: { qty: 8 } }],
    ["a line sold by the Case", { unit: true }, { a: { qty: 2, unitLabel: "Case" } }],
    [
      "CONFIRMED on a SCHEDULED run",
      { status: "CONFIRMED", path: "ROUTE", run: "SCHEDULED" },
      CUT_AND_ADD,
    ],
    ["CONFIRMED with no run", { status: "CONFIRMED", path: "ROUTE" }, CUT_AND_ADD],
  ])(
    "two doors, equal books: %s",
    async (_name, shape, change) => {
      const viaOrder = await seed(shape);
      const viaInvoice = await seed(shape);
      const start = await book(viaInvoice);
      expect(start).toEqual(await book(viaOrder));
      await byOrder(viaOrder, change);
      await byInvoice(viaInvoice, change);
      const after = await book(viaInvoice);
      expect(after).toEqual(await book(viaOrder));
      expect(after).not.toEqual(start);
    },
    120_000,
  );

  /** A draft of 100.00: 80 pieces of A at 24.00 a Case, stored as 3 Cases of 24, and 5 B at 4.00. */
  const seedEighty = async () => {
    const s = await seed({ unit: true });
    const p: any = h.prisma;
    const mine = { where: { tenantId: s.tenantId, productId: s.pA.id } };
    const eighty = { qty: 80, subtotal: 80 };
    await p.orderItem.updateMany({ ...mine, data: { ...eighty, invoicedQty: 80 } });
    await p.invoiceItem.updateMany({ ...mine, data: eighty });
    await p.stockMovement.updateMany({ ...mine, data: { quantity: -80 } });
    for (const model of ["order", "invoice"])
      await p[model].updateMany({
        where: { tenantId: s.tenantId },
        data: { subtotal: 100, total: 100 },
      });
    return s;
  };

  it.each<[string, Change, number, number, number]>([
    ["a note on it keeps 80.00 of 100.00", { a: { notes: "Top shelf" } }, 80, 100, 0],
    ["another line changed keeps its 80.00", { b: { qty: 4 } }, 80, 96, 0],
    ["4 Cases are 96.00", { a: { qty: 4 } }, 96, 116, -16],
  ])(
    "W-3832: 80 pieces stored as 3 Cases of 24: %s",
    async (_name, change, amount, total, shelf) => {
      const s = await seedEighty();
      const p: any = h.prisma;
      const onShelf = async () =>
        Number((await p.product.findUnique({ where: { id: s.pA.id } })).currentStock);
      const before = await onShelf();
      await byInvoice(s, change);
      const { invoices, order } = await book(s);
      const line = invoices[0].items.find((r: any) => r.p === "A");
      expect([line.qty, line.price, line.subtotal]).toEqual([amount, 24, amount]);
      expect([invoices[0].total, order.total]).toEqual([total, total]);
      expect((await onShelf()) - before).toBe(shelf);
    },
    90_000,
  );

  it.each<[string, object, number]>([
    ["no size stored", { unitsPerBox: null }, 80],
    ["stored at 72.00", { subtotal: 72 }, 72],
  ])(
    "W-3832: a note on 80 pieces stored as 3 Cases of 24, %s: its amount stays",
    async (_name, stored, amount) => {
      const s = await seedEighty();
      const p: any = h.prisma;
      const mine = { where: { tenantId: s.tenantId, productId: s.pA.id }, data: stored };
      await p.invoiceItem.updateMany(mine);
      await p.orderItem.updateMany(mine);
      await byInvoice(s, { a: { notes: "Top shelf" } });
      const { invoices, order } = await book(s);
      const line = invoices[0].items.find((r: any) => r.p === "A");
      expect([line.qty, line.subtotal]).toEqual([80, amount]);
      expect([invoices[0].total, order.total]).toEqual([amount + 20, amount + 20]);
    },
    90_000,
  );

  it("W-3832: 80 pieces billed 40 and 40 on two drafts, a note on one: the order and the other draft stay as they are", async () => {
    const s = await seedEighty();
    const p: any = h.prisma;
    const mine = { where: { tenantId: s.tenantId, productId: s.pA.id } };
    const forty = { qty: 40, boxes: 1, pieces: 16, subtotal: 40 };
    await p.invoiceItem.updateMany({ ...mine, data: forty });
    await p.invoice.update({ where: { id: s.invoice.id }, data: { subtotal: 60, total: 60 } });
    const [row] = await p.invoiceItem.findMany(mine);
    const { id: _row, invoiceId: _on, ...line } = row;
    const { id: _id, items: _items, ...inv } = s.invoice as any;
    const other = { ...inv, invoiceNumber: `${inv.invoiceNumber}-2`, subtotal: 40, total: 40 };
    const second = await p.invoice.create({ data: other });
    await p.invoiceItem.create({ data: { ...line, invoiceId: second.id } });
    const start = await book(s);
    expect(start.invoices.map((i: any) => i.total)).toEqual([60, 40]);
    await outcome(byInvoice(s, { a: { notes: "Top shelf" } }));
    expect(await book(s)).toEqual(start);
  }, 90_000);

  it.each<[string, Change, string, number | "refused"]>([
    [
      "5 B to 6, over the limit of 100.00: the true total is 104.00",
      { b: { qty: 6 } },
      "100.00",
      "refused",
    ],
    ["5 B to 6, at a limit of 104.00", { b: { qty: 6 } }, "104.00", 104],
    ["a note on it, at the limit of 100.00", { a: { notes: "Top shelf" } }, "100.00", 100],
    ["a note on it, over the limit of 90.00", { a: { notes: "Top shelf" } }, "90.00", 100],
  ])(
    "W-3832: 80 pieces stored as 3 Cases of 24, credit limit: %s",
    async (_name, change, creditLimit, total) => {
      const s = await seedEighty();
      const p: any = h.prisma;
      await p.customer.updateMany({ where: { tenantId: s.tenantId }, data: { creditLimit } });
      const start = await book(s);
      const said = await outcome(byInvoice(s, change));
      const after = await book(s);
      if (total === "refused") {
        expect(said).toMatchObject({
          status: 409,
          message: expect.stringMatching(/credit limit/i),
        });
        expect(after).toEqual(start);
      } else {
        expect(said).toBe("saved");
        const line = after.invoices[0].items.find((r: any) => r.p === "A");
        expect([line.qty, line.subtotal, after.invoices[0].total]).toEqual([80, 80, total]);
        expect(after.order.total).toBe(total);
      }
    },
    90_000,
  );

  it.each<["order" | "invoice"]>([["order"], ["invoice"]])(
    "a hand-added fee on one draft of a split stays, saved from the %s: $50, the fee row still there",
    async (door) => {
      const s = await seed({ split: true, fee: "standard" });
      expect((await book(s)).invoices[0].total).toBe(60);
      if (door === "invoice") {
        const p: any = await preview(s, await bodyOf(s, { a: { qty: 8 } }));
        expect(p.saleEdit.byAnswer.KEPT.totalAfter).toBe(50);
        await byInvoice(s, { a: { qty: 8 } });
      } else await byOrder(s, { a: { qty: 8 } });
      const [standard, sibling] = (await book(s)).invoices;
      expect([standard.total, standard.subtotal, sibling.total]).toEqual([50, 50, 20]);
      expect(standard.items.map((i: any) => [i.text, i.subtotal])).toEqual([
        ["A", 40],
        ["Delivery fee", 10],
      ]);
    },
    90_000,
  );

  it.each<["order" | "invoice"]>([["order"], ["invoice"]])(
    "a line taken off a split draft that holds a fee, from the %s: the fee stays on the next cut and on delivery",
    async (door) => {
      const change = door === "order" ? byOrder : byInvoice;
      const seeded = () => seed({ split: true, fee: "standard", lineC: true });
      const total = async (s: Seeded) => (await book(s)).invoices[0].total;
      const [cut, delivered] = [await seeded(), await seeded()];
      for (const s of [cut, delivered]) {
        expect(await total(s)).toBe(66);
        // eslint-disable-next-line no-await-in-loop
        await change(s, { c: "REMOVE" });
        // eslint-disable-next-line no-await-in-loop
        expect([await total(s), await offered(s)]).toEqual([60, true]);
      }
      await change(cut, { a: { qty: 8 } });
      // the whole order delivered, as "mark delivered" restates its drafts
      const lines = { orderId: delivered.order.id, status: { not: "CANCELLED" as const } };
      for (const l of await h.prisma.orderItem.findMany({ where: lines }))
        // eslint-disable-next-line no-await-in-loop
        await h.prisma.orderItem.update({
          where: { id: l.id },
          data: { status: "DELIVERED", deliveredQty: l.qty },
        });
      await h.prisma.order.update({
        where: { id: delivered.order.id },
        data: { status: "DELIVERED" },
      });
      await h.tenantCtx.run(delivered.tenantId, () =>
        h.invoicesService.reconcileOrderDraftInvoice(delivered.order.id, { basis: "delivered" }),
      );
      expect([await total(cut), await total(delivered), await offered(cut)]).toEqual([
        50,
        60,
        true,
      ]);
    },
    120_000,
  );

  it.each<[string, Shape, Change, number[]]>([
    ["a fee on the second draft", { fee: "sibling" }, { b: { qty: 3 } }, [50, 22]],
    ["two fees on one draft", { fee: "two" }, { a: { qty: 8 } }, [60, 20]],
    ["three drafts", { fee: "standard", third: true }, { a: { qty: 8 } }, [50, 20, 12]],
    ["the only line of the first draft swapped", { fee: "standard" }, { swapA: 4 }, [22, 20]],
    ["the only line of the second draft swapped", { fee: "sibling" }, { swapB: 3 }, [50, 31]],
  ])(
    "a split sale, %s: the same fixed totals through either door",
    async (_n, shape, change, totals) => {
      const viaOrder = await seed({ split: true, ...shape });
      const viaInvoice = await seed({ split: true, ...shape });
      await byOrder(viaOrder, change);
      const id = change.b || change.swapB ? viaInvoice.sibling.id : viaInvoice.invoice.id;
      await byInvoice(viaInvoice, change, id);
      const books = [await book(viaOrder), await book(viaInvoice)];
      for (const b of books) expect(b.invoices.map((i: any) => i.total)).toEqual(totals);
      expect(books[1]).toEqual(books[0]);
    },
    120_000,
  );

  it("a regulated split edited from its -R1 draft: equal books, the ledger too", async () => {
    const [viaOrder, viaInvoice] = [await seed({ split: true }), await seed({ split: true })];
    await byOrder(viaOrder, { b: { qty: 3 } });
    await byInvoice(viaInvoice, { b: { qty: 3 } }, viaInvoice.sibling.id);
    const after = await book(viaInvoice);
    expect(after).toEqual(await book(viaOrder));
    expect(after.ledger.length).toBeGreaterThan(1);
  }, 120_000);

  it("a second save after the first works on the new copy: 10 to 12, then to 7", async () => {
    const s = await seed();
    await byInvoice(s, { a: { qty: 12 } });
    await byInvoice(s, { a: { qty: 7 } });
    const b = await book(s);
    expect(b.invoices[0].total).toBe(55);
    expect(b.stock.filter((m) => m.p === "A").reduce((n, m) => n + m.q, 0)).toBe(-7);
    expect(b.order.revision).toBe(2);
  }, 120_000);

  it("REG-W2635 pin: taking B off a 60.00 draft under a 50.00 memo on A is refused", async () => {
    const s = await seed();
    const lineA = await h.prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, productId: s.pA.id },
    });
    await h.prisma.order.update({
      where: { id: s.order.id },
      data: { discountAmount: 10, total: 60 },
    });
    await h.prisma.invoice.update({
      where: { id: s.invoice.id },
      data: { discount: 10, total: 60 },
    });
    await h.prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: (s.invoice as any).customerId,
        invoiceId: s.invoice.id,
        creditNoteNumber: `CN-W2635-${s.invoice.id.slice(0, 8)}`,
        amount: 50,
        status: "ISSUED",
        items: {
          create: [{ tenantId: s.tenantId, invoiceItemId: lineA.id, qty: 10, amount: 50 }],
        },
      },
    });

    expect(await outcome(byInvoice(s, { b: "REMOVE" }))).toMatchObject({
      status: 409,
      code: "ORDER_EDIT_BELOW_CREDIT",
    });
    expect((await book(s)).invoices[0].total).toBe(60);
  }, 90_000);

  it("W-2628: a draft holding a payment of 100.00, cut to 60.00: 409, nothing written", async () => {
    const s = await seed({ led: true });
    await byInvoice(s, { a: { qty: 16 } }); // 80.00 + 20.00
    await h.prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        amount: "100.00",
        method: "CASH",
        status: "PAID",
      },
    });
    const before = await book(s);
    expect(await outcome(byInvoice(s, { a: { qty: 8 } }))).toMatchObject({
      status: 409,
      code: "ORDER_EDIT_WOULD_OVERPAY",
    });
    expect(await book(s)).toEqual(before);
  }, 90_000);

  it("notes and due date ride with the line change", async () => {
    const s = await seed();
    const dto = {
      ...(await bodyOf(s, { a: { qty: 8 } })),
      notes: "Ring twice",
      dueDate: "2027-01-31",
    };
    await save(s, dto);
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    expect([inv.notes, inv.dueDate?.toISOString().slice(0, 10), Number(inv.total)]).toEqual([
      "Ring twice",
      "2027-01-31",
      60,
    ]);
  }, 60_000);

  it("notes alone beside unchanged lines: saved, no order edit and no stock row", async () => {
    const s = await seed();
    const before = await book(s);
    await save(s, { ...(await bodyOf(s, {})), notes: "Ring twice" });
    expect(await book(s)).toEqual(before);
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    expect(inv.notes).toBe("Ring twice");
  }, 60_000);

  it("details without lines, sent with both tokens: saved as before", async () => {
    const s = await seed();
    const { items: _items, ...tokens } = await bodyOf(s, {});
    await save(s, { ...tokens, notes: "Ring twice" });
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    expect(inv.notes).toBe("Ring twice");
  }, 60_000);

  // --- 5 and 6: the preview -----------------------------------------------------------------------------------------

  it("the preview writes nothing and its figures are the save's", async () => {
    const s = await seed({ fee: true });
    const dto = await bodyOf(s, CUT_AND_ADD);
    const before = await everything(s);
    const p: any = await preview(s, dto);
    expect(await everything(s)).toEqual(before);
    const a = p.saleEdit.byAnswer.KEPT;
    expect(a).toMatchObject({ route: "in_place", wouldRefuse: null, statusAfter: "DRAFT" });
    expect(a.orderBackToPending).toBeUndefined();
    await save(s, dto);
    const after = await book(s);
    expect([a.totalAfter, a.subtotalAfter, a.taxAfter]).toEqual([
      after.invoices[0].total,
      after.invoices[0].subtotal,
      after.invoices[0].tax,
    ]);
    const wrote = after.stock.filter(
      (m) => !before.book.stock.some((x) => x.p === m.p && x.q === m.q),
    );
    expect(a.stock.map((m: any) => m.pieces).sort()).toEqual(wrote.map((m) => m.q).sort());
    expect(a.stock).toHaveLength(2);
  }, 90_000);

  it("the preview says when the save puts a CONFIRMED order back to Pending", async () => {
    const s = await seed({ status: "CONFIRMED", path: "ROUTE", run: "SCHEDULED" });
    const p: any = await preview(s, await bodyOf(s, { a: { qty: 8 } }));
    expect(p.saleEdit.byAnswer.KEPT.orderBackToPending).toBe(true);
    expect((await book(s)).order.status).toBe("CONFIRMED");
  }, 60_000);

  // --- 7: stale copies and double saves -----------------------------------------------------------------------------

  it("the order changed since the page opened: 409, the order's change stands, no new stock row", async () => {
    const s = await seed();
    const dto = await bodyOf(s, { a: { qty: 12 } });
    await byOrder(s, { a: { qty: 8 } });
    const before = await everything(s);
    expect(await outcome(save(s, dto))).toMatchObject({ status: 409 });
    expect(await everything(s)).toEqual(before);
    // the invoice token alone is current: the order revision still refuses
    const fresh = await bodyOf(s, { a: { qty: 12 } });
    expect(await outcome(save(s, { ...fresh, expectedOrderRevisionNumber: 0 }))).toMatchObject({
      status: 409,
      code: "ORDER_REVISION_STALE",
    });
    expect(await everything(s)).toEqual(before);
  }, 90_000);

  it.each([
    ["no order revision", { expectedOrderRevisionNumber: undefined }, "ORDER_REVISION_STALE"],
    ["no invoice token", { expectedUpdatedAt: undefined }, "INVOICE_STALE"],
    ["an old invoice token", { expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }, "INVOICE_STALE"],
  ])(
    "%s: 409, nothing written",
    async (_n, over, code) => {
      const s = await seed();
      const dto = { ...(await bodyOf(s, { a: { qty: 8 } })), ...over };
      const before = await everything(s);
      expect(await outcome(save(s, dto))).toMatchObject({ status: 409, code });
      expect(await everything(s)).toEqual(before);
    },
    60_000,
  );

  it("the invoice changed while the edit waited for the lock: 409, nothing written", async () => {
    const s = await seed();
    const dto = await bodyOf(s, { a: { qty: 8 } });
    const real = h.orders.updateOrderItems.bind(h.orders);
    jest.spyOn(h.orders, "updateOrderItems").mockImplementation(async (...args: any[]) => {
      await h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { notes: "other" } });
      return real(...args);
    });
    const before = await book(s);
    expect(await outcome(save(s, dto))).toMatchObject({ status: 409, code: "INVOICE_STALE" });
    expect(await book(s)).toEqual(before);
  }, 60_000);

  it("the run left while the edit waited for the lock: 409, nothing written", async () => {
    const s = await seed({ status: "CONFIRMED", path: "ROUTE", run: "SCHEDULED" });
    const dto = await bodyOf(s, { a: { qty: 8 } });
    const real = h.orders.updateOrderItems.bind(h.orders);
    jest.spyOn(h.orders, "updateOrderItems").mockImplementation(async (...args: any[]) => {
      await h.prisma.routeRun.update({
        where: { id: s.order.routeRunId! },
        data: { status: "IN_PROGRESS" },
      });
      return real(...args);
    });
    const before = await book(s);
    expect(await outcome(save(s, dto))).toMatchObject({
      status: 409,
      code: "ORDER_CHANGED_DURING_EDIT",
    });
    expect(await book(s)).toEqual(before);
  }, 60_000);

  it("the same save sent twice at once: one new line, one stock row for it", async () => {
    const s = await seed();
    const dto = await bodyOf(s, { addC: 2 });
    const ends = await Promise.all([outcome(save(s, dto)), outcome(save(s, dto))]);
    expect(ends.filter((e) => e === "saved")).toHaveLength(1);
    expect(ends.find((e) => e !== "saved")).toMatchObject({ status: 409 });
    const b = await book(s);
    expect(b.lines.filter((l) => l.p === "C")).toHaveLength(1);
    expect(b.stock.filter((m) => m.p === "C")).toEqual([{ p: "C", type: "SALE", q: -2 }]);
  }, 90_000);

  // --- 8: a filed month ---------------------------------------------------------------------------------------------

  const fileThisMonth = async (s: Seeded) => {
    const now = new Date();
    await h.prisma.regulatedFiling.create({
      data: {
        tenantId: s.tenantId,
        trackedCategoryId: s.category.id,
        reportTemplate: "GENERIC",
        periodKey: now.toISOString().slice(0, 7),
        periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
        periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
        status: "LOCKED",
        lockedAt: now,
        rows: [],
      } as any,
    });
  };
  it("a regulated draft in a locked period: 409 FILED_PERIOD_LOCKED from the save and the preview, nothing written", async () => {
    const s = await seed({ split: true });
    expect(await offered(s, s.principal(), s.sibling.id)).toBe(true);
    await fileThisMonth(s);
    const dto = await bodyOf(s, { b: { qty: 3 } }, s.sibling.id);
    const before = await everything(s);
    expect(await offered(s, s.principal(), s.sibling.id)).toBe(false);
    const p: any = await preview(s, dto, s.principal(), s.sibling.id);
    expect(p.saleEdit.byAnswer.KEPT.wouldRefuse).toBe("FILED_PERIOD_LOCKED");
    expect(await outcome(save(s, dto, s.principal(), s.sibling.id))).toMatchObject({
      status: 409,
      code: "FILED_PERIOD_LOCKED",
    });
    expect(await everything(s)).toEqual(before);
  }, 90_000);

  // --- 9: the states the door leaves alone --------------------------------------------------------------------------

  it.each<[string, Shape]>([
    ["out for delivery", { status: "OUT_FOR_DELIVERY", path: "ROUTE", run: "IN_PROGRESS" }],
    ["on a run that has left", { status: "CONFIRMED", path: "ROUTE", run: "IN_PROGRESS" }],
    ["a carrier order", { status: "CONFIRMED", path: "SHIP" }],
    ["a delivered line held", { status: "CONFIRMED", path: "ROUTE", deliveredB: true }],
    ["a product row that names no order line", { loose: "unlinked" }],
    ["a draft that bills less than its order", { loose: "short" }],
  ])(
    "%s: today's 400, nothing written",
    async (_n, shape) => {
      const s = await seed(shape);
      const dto = await bodyOf(s, { a: { qty: 8 } });
      const before = await everything(s);
      expect(await outcome(save(s, dto))).toMatchObject({
        status: 400,
        message: expect.stringMatching(LOCKED_400),
      });
      expect(await everything(s)).toEqual(before);
      expect(await offered(s)).toBe(false);
    },
    60_000,
  );

  it.each<[string, Shape]>([
    ["no mode row", { mode: null }],
    ["the mode row off", { mode: "off" }],
  ])(
    "%s (W-3773): the admin's cut is the order's own, an operator the policy leaves out gets today's 400",
    async (_n, shape) => {
      const [s, order] = [await seed(shape), await seed(shape)];
      const operator = s.principal("OPERATOR");
      const dto = await bodyOf(s, { a: { qty: 8 } });
      const before = await everything(s);
      expect(await outcome(save(s, dto, operator))).toMatchObject({
        status: 400,
        message: expect.stringMatching(LOCKED_400),
      });
      expect(await offered(s, operator)).toBe(false);
      expect(await everything(s)).toEqual(before);
      expect(await offered(s)).toBe(true);
      expect(await outcome(save(s, dto))).toBe("saved");
      await byOrder(order, { a: { qty: 8 } });
      expect(await book(s)).toEqual(await book(order));
    },
    60_000,
  );

  it("a category no longer billed apart since the split: today's 400 for a plain cut, and no offer", async () => {
    const s = await seed({ split: true });
    await h.prisma.trackedCategory.update({
      where: { id: s.category.id },
      data: { invoiceTreatment: "LINE_TAX" },
    });
    const dto = await bodyOf(s, { a: { qty: 8 } });
    const before = await everything(s);
    expect(await outcome(save(s, dto))).toMatchObject({
      status: 400,
      message: expect.stringMatching(LOCKED_400),
    });
    expect(await offered(s)).toBe(false);
    expect(await everything(s)).toEqual(before);
  }, 60_000);

  it("the shipping setting can't be read: today's 400 on a carrier order, and no offer", async () => {
    const s = await seed({ status: "CONFIRMED", path: "SHIP" });
    jest.spyOn(h.orders.featureConfig, "getEffectiveMode").mockRejectedValue(new Error("down"));
    expect(await outcome(byInvoice(s, { a: { qty: 8 } }))).toMatchObject({
      status: 400,
      message: expect.stringMatching(LOCKED_400),
    });
    expect(await offered(s)).toBe(false);
  }, 60_000);

  it("a mode value nobody knows is an error, never a guess", async () => {
    const s = await seed();
    await h.prisma.tenantFeatureConfig.updateMany({
      where: { tenantId: s.tenantId },
      data: { mode: "maybe" },
    });
    await expect(byInvoice(s, { a: { qty: 8 } })).rejects.toThrow(/maybe/);
    expect(await offered(s)).toBe(false); // the page still opens
  }, 60_000);

  it.each<[string, Shape]>([
    ["a credit memo on the line", { credited: 4 }],
    ["a products memo that names no invoice", { credited: 4, memoAlone: true }],
  ])(
    "a cut below what %s took: the same refusal through either door",
    async (_n, shape) => {
      const [viaOrder, viaInvoice] = [await seed(shape), await seed(shape)];
      const before = await everything(viaInvoice);
      const order = await outcome(byOrder(viaOrder, { a: { qty: 3 } }));
      const invoice = await outcome(byInvoice(viaInvoice, { a: { qty: 3 } }));
      expect(order).toMatchObject({ status: 409 });
      expect(invoice).toEqual(order);
      expect(await everything(viaInvoice)).toEqual(before);
    },
    90_000,
  );

  it("a deposit already collected, cut below it: the same lines, totals and stock, the excess kept as credit", async () => {
    const shape: Shape = { deposit: 60, led: true };
    const [viaOrder, viaInvoice] = [await seed(shape), await seed(shape)];
    await byOrder(viaOrder, { a: { qty: 4 } });
    await byInvoice(viaInvoice, { a: { qty: 4 } });
    const { payments, ...after } = await book(viaInvoice);
    const other = await book(viaOrder);
    const facts = (b: Pick<typeof other, "invoices" | "order" | "lines" | "stock">) => [
      b.invoices.map(({ status: _status, ...i }) => i),
      b.order,
      b.lines,
      b.stock,
    ];
    expect(facts(after)).toEqual(facts(other));
    // the sent invoice's own door settles the payment to the new total
    expect([after.invoices[0].status, payments]).toEqual(["PAID", ["CASH PAID 40"]]);
  }, 90_000);

  it("W-2591: a picked credit memo and own credit on the draft, lowered then raised: settled after the save, as on the order page", async () => {
    const p: any = h.prisma;
    const noop: any = new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : jest.fn()) });
    const commission: any = { syncInvoiceCommissionSafe: async () => undefined };
    const real = new CreditNotesService(h.prisma, noop, noop, commission, noop);
    const double = h.orders.creditNotes;
    h.orders.creditNotes = real; // the real settle: the harness doubles it
    try {
      const [viaOrder, viaInvoice] = [await seed(), await seed()];
      for (const s of [viaOrder, viaInvoice]) {
        const own = { tenantId: s.tenantId, customerId: s.order.customerId };
        const note = { ...own, creditNoteNumber: "CN-1", amount: 60, status: "ISSUED" };
        const memo = await p.creditNote.create({ data: note });
        const pick = { tenantId: s.tenantId, orderId: s.order.id, creditNoteId: memo.id };
        await p.orderCreditNote.create({ data: pick });
        await h.tenantCtx.run(s.tenantId, () =>
          p.tenantTransaction((tx: any) =>
            real.settleOrderCreditsInTx(tx, s.order.id, SYSTEM_RECORDER, s.tenantId),
          ),
        );
        const row = await p.invoicePayment.findFirstOrThrow({ where: { invoiceId: s.invoice.id } });
        await p.advancePayment.create({
          data: { ...own, amount: 25, balance: 25, method: "CASH", sourcePaymentId: row.id },
        });
      }
      const money = async (s: Seeded) => {
        const w = { where: { tenantId: s.tenantId } };
        return {
          ...(await book(s)),
          used: (await p.creditNote.findMany(w)).map((c: any) => Number(c.amountUsed)),
          own: (await p.advancePayment.findMany(w)).map((c: any) => Number(c.balance)),
        };
      };
      // the draft bills 70.00 with 60.00 of the memo on it; A is 5.00 each beside 20.00 of B
      for (const [qty, total, used] of [
        [4, 40, 40],
        [12, 80, 60],
      ]) {
        const change: Change = { a: { qty } };
        const seen: any = await preview(viaInvoice, await bodyOf(viaInvoice, change));
        const answer = seen.saleEdit.byAnswer.KEPT;
        expect(answer).toMatchObject({
          wouldRefuse: null,
          statusAfter: "DRAFT",
          totalAfter: total,
        });
        const saved: any = await byInvoice(viaInvoice, change);
        // nothing of the sent sale's money steps ran in the edit
        for (const said of [answer, ...(saved.invoicesRestated ?? [])])
          for (const moved of ["creditCreated", "creditReturned", "creditUsed", "memoUsed"])
            expect(said).not.toHaveProperty(moved);
        await byOrder(viaOrder, change);
        const after = await money(viaInvoice);
        expect(after).toEqual(await money(viaOrder));
        expect(after.invoices.map((i: any) => [i.status, i.total])).toEqual([["DRAFT", total]]);
        expect([after.used, after.own]).toEqual([[used], [25]]);
      }
    } finally {
      h.orders.creditNotes = double;
    }
  }, 120_000);

  // --- who may ------------------------------------------------------------------------------------------------------

  it("an operator who holds both rights saves", async () => {
    const s = await seed();
    expect(
      await outcome(save(s, await bodyOf(s, { a: { qty: 8 } }), s.principal("OPERATOR"))),
    ).toBe("saved");
    expect((await book(s)).invoices[0].total).toBe(60);
    expect(await offered(s, s.principal("OPERATOR"))).toBe(true);
  }, 60_000);

  it.each<[string, Role, string[]]>([
    ["an operator without orders", "OPERATOR", ["ORDERS"]],
    ["an operator without finance", "OPERATOR", ["FINANCE"]],
    ["a driver who carries both rights", "DRIVER", []],
    ["a customer who carries both rights", "CUSTOMER", []],
  ])(
    "%s: refused by the save and the preview, nothing written",
    async (_n, role, denied) => {
      const s = await seed();
      await h.prisma.user.update({
        where: { id: s.users[role] },
        data: { deniedPermissionGroups: denied as any },
      });
      const actor = s.principal(role, { groups: ["ORDERS", "FINANCE"], permissions: ["FINANCE"] });
      const dto = await bodyOf(s, { a: { qty: 8 } });
      const before = await everything(s);
      const refused = { status: 403, code: "INVOICE_LINES_NOT_ALLOWED" };
      expect(await outcome(preview(s, dto, actor))).toMatchObject(refused);
      expect(await outcome(save(s, dto, actor))).toMatchObject(refused);
      if (role === "OPERATOR") expect(await offered(s, actor)).toBe(false);
      expect(await everything(s)).toEqual(before);
    },
    60_000,
  );

  // --- W-2653: a charge (a line with no product) added on the draft ------------------------------------------------

  it("W-2653 a charge on a plain draft: billed, on the order, nothing delivered, no stock row", async () => {
    const s = await seed();
    const stock = (await book(s)).stock;
    await byInvoice(s, { charge: true });
    const after = await book(s);
    expect(after.invoices[0].total).toBe(80);
    expect(after.order.total).toBe(80);
    expect(after.stock).toEqual(stock);
    const line: any = await h.prisma.orderItem.findFirstOrThrow({
      where: { orderId: s.order.id, productId: null },
    });
    expect([Number(line.qty), Number(line.deliveredQty)]).toEqual([1, 0]);
  }, 60_000);

  it("W-2653 a charge beside a hand-added fee: refused, or the rebuild would drop the fee row", async () => {
    const s = await seed({ fee: true });
    const dto = await bodyOf(s, { charge: true });
    const before = await everything(s);
    expect(await outcome(save(s, dto))).toMatchObject({
      code: "INVOICE_SALE_LINE_REFUSED",
      message:
        "“Delivery fee” was added by hand, so a charge can't be added to this draft. Bill the charge on a new invoice.",
    });
    expect(await everything(s)).toEqual(before);
  }, 60_000);

  it("W-2653 a charge on one draft of a split: refused while another draft holds a hand-added fee", async () => {
    const s = await seed({ split: true, fee: "sibling" });
    const before = await everything(s);
    const dto = await bodyOf(s, { charge: true });
    const [, sibling] = (await book(s)).invoices;
    expect(await outcome(save(s, dto))).toMatchObject({
      code: "INVOICE_SALE_LINE_REFUSED",
      message: expect.stringContaining(`“Delivery fee” on invoice INV-W2592-`),
    });
    expect(sibling.items.map((i: any) => i.text)).toContain("Delivery fee");
    expect(await everything(s)).toEqual(before);
  }, 60_000);

  it("W-2653 a charge on a draft whose products all have a category", async () => {
    const s = await seed();
    const prisma: any = h.prisma;
    const category = await prisma.trackedCategory.create({
      data: {
        tenantId: s.tenantId,
        name: `all-${s.tenantId}`,
        invoiceTreatment: "SEPARATE_INVOICE",
      },
    });
    const where = { where: { tenantId: s.tenantId }, data: { trackedCategoryId: category.id } };
    for (const model of ["product", "orderItem", "invoiceItem"])
      // eslint-disable-next-line no-await-in-loop
      await prisma[model].updateMany(where);
    const dto = await bodyOf(s, { charge: true });
    const before = await everything(s);
    expect(await outcome(save(s, dto))).toMatchObject({
      code: "INVOICE_SALE_LINE_REFUSED",
      message: "A charge can't go on this draft. Add it after the goods are delivered.",
    });
    expect(await everything(s)).toEqual(before);
  }, 60_000);

  it("W-2653 an operator without the price right: a hand-made charge is refused", async () => {
    const s = await seed();
    await h.prisma.user.update({
      where: { id: s.users.OPERATOR },
      data: { deniedPermissionGroups: ["PRICING"] as any },
    });
    const dto = await bodyOf(s, { charge: true });
    const before = await everything(s);
    expect(await outcome(save(s, dto, s.principal("OPERATOR")))).toMatchObject({ status: 403 });
    expect(await everything(s)).toEqual(before);
  }, 60_000);

  // --- refusals the page puts into words, and what it reads ---------------------------------------------------------

  it("every refused line or detail carries a code", async () => {
    const s = await seed({ fee: true });
    const dto = await bodyOf(s, {});
    const fee = dto.items.findIndex((i: any) => !i.productId);
    const feeUp = {
      ...dto,
      items: dto.items.map((i: any, k: number) => (k === fee ? { ...i, qty: 2 } : i)),
    };
    const line = { status: 400, code: "INVOICE_SALE_LINE_REFUSED" };
    expect(await outcome(save(s, feeUp))).toMatchObject(line);
    expect(await outcome(save(s, await bodyOf(s, { a: { qty: 8, taxRate: 0.2 } })))).toMatchObject(
      line,
    );
    expect(await outcome(save(s, { ...dto, issueDate: "2026-01-02" }))).toMatchObject({
      status: 400,
      code: "INVOICE_SALE_DETAIL_REFUSED",
      message: expect.not.stringContaining("sent sale"),
    });
  }, 60_000);

  it.each<[string, (s: Seeded) => Change]>([
    ["added", () => ({ addD: 2 })],
    ["swapped in", (s) => ({ a: { productId: s.pD.id, qty: 2, unitPrice: 6 } })],
  ])(
    "a product of a separate-invoice category no draft bills, %s: its own words, nothing written",
    async (_n, change) => {
      const s = await seed({ split: true, lineC: true });
      const dto = await bodyOf(s, change(s));
      const before = await everything(s);
      const p: any = await preview(s, dto);
      expect(p.saleEdit.byAnswer.KEPT.wouldRefuse).toBe("INVOICE_LINE_NEEDS_OWN_INVOICE");
      expect(await outcome(save(s, dto))).toEqual({
        status: 409,
        code: "INVOICE_LINE_NEEDS_OWN_INVOICE",
        message:
          "A product you added needs a separate invoice. Take it off here, then add it on a new invoice.",
      });
      expect(await everything(s)).toEqual(before);
    },
    90_000,
  );

  const ONLY = (it: string, them: string) =>
    `${it} on this invoice. Void this invoice, then take ${them} off on the order.`;
  it.each<[string, Shape, Change, string]>([
    [
      "one draft of a split, its fee left",
      { split: true, fee: "sibling" },
      { b: "REMOVE" },
      ONLY("This is the only product", "it"),
    ],
    [
      "one draft of a split, beside a line another draft bills",
      { split: true },
      { b: "REMOVE", addC: 2 },
      ONLY("This is the only product", "it"),
    ],
    [
      "a sale of one draft, both lines",
      { fee: true },
      { a: "REMOVE", b: "REMOVE" },
      ONLY("These are the only products", "them"),
    ],
  ])(
    "every product taken off %s: refused with the way on, nothing written",
    async (_n, shape, change, message) => {
      const s = await seed(shape);
      const id = s.sibling?.id ?? s.invoice.id;
      const dto = await bodyOf(s, change, id);
      const before = await everything(s);
      const p: any = await preview(s, dto, s.principal(), id);
      expect(p.saleEdit.byAnswer.KEPT.wouldRefuse).toBe("ORDER_EDIT_EMPTIES_INVOICE");
      expect(await outcome(save(s, dto, s.principal(), id))).toEqual({
        status: 409,
        code: "ORDER_EDIT_EMPTIES_INVOICE",
        message,
      });
      expect(await everything(s)).toEqual(before);
    },
    90_000,
  );

  it.each<[string, Shape, Change, number[], Record<string, number>]>([
    ["a sale of one draft", {}, { a: "REMOVE", b: "REMOVE" }, [], { A: 0, B: 0 }],
    ["one draft of a split", { split: true }, { b: "REMOVE" }, [50], { A: -10, B: 0 }],
  ])(
    "the way on, invoice-led switch on, %s: void the draft, then take its goods off on the order",
    async (_n, shape, change, totals, stock) => {
      const s = await seed({ led: true, ...shape });
      const net = async () => {
        const out: Record<string, number> = { A: 0, B: 0 };
        for (const m of (await book(s)).stock) out[m.p] += m.q;
        return out;
      };
      const live = async () =>
        (await book(s)).invoices.filter((i: any) => i.status !== "VOID").map((i: any) => i.total);
      // the other order of steps: the order keeps its last line while an invoice bills it
      if (!shape.split)
        expect(await outcome(byOrder(s, change))).toMatchObject({
          code: "ORDER_EDIT_EMPTIES_INVOICE",
        });
      const before = await net();
      const id = s.sibling?.id ?? s.invoice.id;
      await h.tenantCtx.run(s.tenantId, () =>
        h.invoicesService.voidInvoice(id, s.principal() as never),
      );
      await byOrder(s, change);
      expect({ live: await live(), before, net: await net() }).toEqual({
        live: totals,
        before: { A: -10, B: -5 },
        net: stock,
      });
      const lines = (await book(s)).lines.filter((l: any) => l.status !== "CANCELLED");
      expect(lines.map((l: any) => [l.p, l.qty, l.invoiced])).toEqual(
        shape.split ? [["A", 10, 10]] : [],
      );
    },
    90_000,
  );

  it("a regulated line gone from a draft in a filed month: no offer, as every line save is refused", async () => {
    const s = await seed({ split: true });
    // what a taken-off regulated line leaves behind: the draft's row in the ledger, no line of its own
    const row: any = await h.prisma.regulatedSalesLedger.findFirstOrThrow({
      where: { tenantId: s.tenantId, invoiceId: s.sibling.id },
    });
    const { id: _id, ...rest } = row;
    await h.prisma.regulatedSalesLedger.create({
      data: { ...rest, invoiceId: s.invoice.id, invoiceItemId: null },
    });
    expect(await offered(s)).toBe(true);
    await fileThisMonth(s);
    expect(await outcome(save(s, await bodyOf(s, { a: { qty: 8 } })))).toMatchObject({
      status: 409,
      code: "FILED_PERIOD_LOCKED",
    });
    expect(await offered(s)).toBe(false);
  }, 60_000);

  const FEE_OFF =
    "“Delivery fee” was added by hand, so it can only come off after the goods are delivered. Put it back, then save your other changes.";
  const FEE_CHANGED =
    "“Delivery fee” was added by hand, so it can only change after the goods are delivered. Put it back as it was, then save your other changes.";
  it.each<[string, Change, string]>([
    ["taken off alone", { dropFee: true }, FEE_OFF],
    ["taken off beside a cut", { dropFee: true, a: { qty: 8 } }, FEE_OFF],
    ["given a new price", { fee: { unitPrice: 12 } }, FEE_CHANGED],
  ])(
    "a hand-added fee %s: refused in true words, nothing written",
    async (_n, change, message) => {
      const s = await seed({ fee: true });
      const dto = await bodyOf(s, change);
      const before = await everything(s);
      const refused = { status: 400, code: "INVOICE_SALE_LINE_REFUSED", message };
      expect(await outcome(preview(s, dto))).toEqual(refused);
      expect(await outcome(save(s, dto))).toEqual(refused);
      expect(await everything(s)).toEqual(before);
    },
    60_000,
  );

  it("the detail read gives staff the order's revision number, never a customer", async () => {
    const s = await seed();
    const read = (role: Role) =>
      h.tenantCtx.run(s.tenantId, () => h.invoicesService.findOne(s.invoice.id, s.principal(role)));
    expect(((await read("OPERATOR")) as any).orderRevisionNumber).toBe(0);
    await byInvoice(s, { a: { qty: 8 } });
    expect(((await read("TENANT_ADMIN")) as any).orderRevisionNumber).toBe(1);
    await h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "SENT" } });
    expect(await read("CUSTOMER")).not.toHaveProperty("orderRevisionNumber");
    expect(await read("CUSTOMER")).not.toHaveProperty("linesEditableBeforeDelivery");
  }, 60_000);

  // --- W-2646: the order door, one part of an order on several invoices ----------------------------------------------

  const ONE = "ORDER_EDIT_EMPTIES_ONE_INVOICE";
  const onlyOn = (no: string) =>
    `This is the only product on invoice ${no}. Void that invoice, then make this change on the order.`;
  /** A staff save from the order page that lists every line it keeps. */
  const replaceAll = (s: Seeded, lines: Array<[{ id: string }, number]>) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: true, items: lines.map(([p, qty]) => ({ productId: p.id, qty })) },
        s.principal(),
      ),
    );
  const totals = async (s: Seeded) =>
    (await book(s)).invoices.filter((i: any) => i.status !== "VOID").map((i: any) => i.total);
  const voidPart = (s: Seeded, id: string) =>
    h.tenantCtx.run(s.tenantId, () => h.invoicesService.voidInvoice(id, s.principal() as never));
  const strikeB = (s: Seeded) => byOrder(s, { b: "REMOVE" });

  it.each<[string, Shape, (s: Seeded) => Promise<unknown>]>([
    ["a category split, struck off", { split: true }, strikeB],
    [
      "a split saved as a full list without it",
      { split: true },
      (s) => replaceAll(s, [[s.pA, 10]]),
    ],
    ["a split, its line deleted", { split: true }, (s) => byOrder(s, { b: { action: "DELETE" } })],
  ])(
    "W-2646 %s: 409 with the invoice number, nothing written",
    async (_n, shape, change) => {
      const s = await seed(shape);
      const before = await everything(s);
      expect(await outcome(change(s))).toEqual({
        status: 409,
        code: ONE,
        message: onlyOn(s.sibling!.invoiceNumber),
      });
      expect(await everything(s)).toEqual(before);
    },
    90_000,
  );

  it("W-2646 the other invoice already SENT: 409, nothing written", async () => {
    const s = await seed({ split: true });
    await h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "SENT" } });
    const before = await everything(s);
    // the order door already refuses any edit that would reach a sent invoice
    expect(await outcome(strikeB(s))).toMatchObject({
      status: 409,
      code: "ORDER_EDIT_REVERTS_SENT_INVOICE",
    });
    expect(await everything(s)).toEqual(before);
  }, 90_000);

  it.each<[string, Role]>([
    ["staff who confirm", "TENANT_ADMIN"],
    ["a buyer", "CUSTOMER"],
  ])(
    "W-2646 the emptied part was SENT and goes back to draft (%s): 409, nothing written",
    async (_n, role) => {
      const s = await seed({ split: true });
      await h.prisma.invoice.update({ where: { id: s.sibling!.id }, data: { status: "SENT" } });
      const before = await everything(s);
      const strike = h.tenantCtx.run(s.tenantId, () =>
        h.orders.updateOrderItems(
          s.order.id,
          {
            replaceAll: false,
            items: [{ id: s.items[1].id, action: "CANCEL" }],
            ...(role === "CUSTOMER" ? {} : { ackSentRevert: true }),
          },
          s.principal(role),
        ),
      );
      expect(await outcome(strike)).toMatchObject({ status: 409, code: ONE });
      expect(await everything(s)).toEqual(before);
    },
    90_000,
  );

  const substituteB = (s: Seeded, to: { id: string }) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [{ id: s.items[1].id, substituteProductId: to.id }] },
        s.principal(),
      ),
    );

  it("W-2646 a substitute from outside the part's category: 409, nothing written", async () => {
    const s = await seed({ split: true });
    const before = await everything(s);
    expect(await outcome(substituteB(s, s.pC))).toEqual({
      status: 409,
      code: ONE,
      message: onlyOn(s.sibling!.invoiceNumber),
    });
    expect(await everything(s)).toEqual(before);
  }, 90_000);

  it("W-2646 a substitute inside the part's category: saved, the part bills the new product", async () => {
    const s = await seed({ split: true });
    expect(await outcome(substituteB(s, s.pE))).toBe("saved");
    const rows = await h.prisma.invoiceItem.findMany({ where: { invoiceId: s.sibling!.id } });
    expect(rows.map((r: any) => r.productId)).toEqual([s.pE.id]);
  }, 90_000);

  it("W-2646 out for delivery: the resync empties the part, so the save goes through", async () => {
    const s = await seed({
      split: true,
      status: "OUT_FOR_DELIVERY",
      path: "ROUTE",
      run: "IN_PROGRESS",
    });
    expect(await outcome(strikeB(s))).toBe("saved");
    expect(await totals(s)).toEqual([50, 0]);
  }, 90_000);

  it("W-2646 a buyer is told to ask the office", async () => {
    const s = await seed({ split: true });
    const before = await everything(s);
    const save = h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [{ id: s.items[1].id, action: "CANCEL" }] },
        s.principal("CUSTOMER"),
      ),
    );
    expect(await outcome(save)).toEqual({
      status: 409,
      code: ONE,
      reason: "ASK_OFFICE",
      message: "This product is on its own invoice. Ask the office to remove it.",
    });
    expect(await everything(s)).toEqual(before);
  }, 90_000);

  it.each<[string, Shape, (s: Seeded) => Promise<unknown>, number[]]>([
    [
      "the part keeps another product",
      { split: true, lineC: true },
      (s) => byOrder(s, { c: "REMOVE" }),
      [50, 20],
    ],
    [
      "a split saved as a full list with both",
      { split: true },
      (s) =>
        replaceAll(s, [
          [s.pA, 8],
          [s.pB, 5],
        ]),
      [40, 20],
    ],
    [
      "the only line swapped inside its category",
      { split: true },
      (s) => byOrder(s, { swapB: 3 }),
      [50, 21],
    ],
    [
      "the only line cut, not removed",
      { split: true },
      (s) => byOrder(s, { b: { qty: 3 } }),
      [50, 12],
    ],
  ])(
    "W-2646 %s: saved as before",
    async (_n, shape, change, after) => {
      const s = await seed(shape);
      expect(await outcome(change(s))).toBe("saved");
      expect(await totals(s)).toEqual(after);
    },
    90_000,
  );

  it("W-2646 a draft that was already empty never blocks an unrelated edit", async () => {
    const s = await seed({ split: true });
    await h.prisma.orderItem.update({
      where: { id: s.items[1].id },
      data: { status: "CANCELLED", qty: 0, subtotal: 0 },
    });
    expect(await outcome(byOrder(s, { a: { qty: 8 } }))).toBe("saved");
  }, 90_000);

  it("W-2646 an at-stop removal approved by the office: 409, the request stays pending", async () => {
    const s = await seed({
      split: true,
      status: "OUT_FOR_DELIVERY",
      path: "ROUTE",
      run: "IN_PROGRESS",
    });
    const request = await h.prisma.changeRequest.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.order.id,
        orderItemId: s.items[1].id,
        type: "REMOVE_ITEM",
        payload: { orderItemId: s.items[1].id },
      },
    });
    const before = await everything(s);
    const approve = h.tenantCtx.run(s.tenantId, () =>
      h.orders.approveChangeRequestAtStop(request.id, s.principal()),
    );
    expect(await outcome(approve)).toMatchObject({ status: 409, code: ONE });
    expect(await everything(s)).toEqual(before);
    const after = await h.prisma.changeRequest.findUniqueOrThrow({ where: { id: request.id } });
    expect(after.status).toBe("PENDING");
  }, 90_000);

  it("W-2646 every product off a one-invoice order: not this refusal", async () => {
    const s = await seed();
    const end: any = await outcome(byOrder(s, { a: "REMOVE", b: "REMOVE" }));
    expect(end.code ?? end).not.toBe(ONE);
  }, 90_000);

  it("W-2646 invoice-led switch on: the same edit answers as before", async () => {
    const s = await seed({ split: true, led: true });
    const end: any = await outcome(strikeB(s));
    expect(end.code ?? end).not.toBe(ONE);
  }, 90_000);

  it.each<[string, Shape]>([
    ["a category split", { split: true }],
    ["two part drafts", { partials: true }],
  ])(
    "W-2646 the way on, %s: void that part, then strike the product off",
    async (_n, shape) => {
      const s = await seed(shape);
      await voidPart(s, s.sibling!.id);
      expect(await outcome(strikeB(s))).toBe("saved");
      expect(await totals(s)).toEqual([50]);
      const b = await book(s);
      expect(b.invoices.map((i: any) => i.status)).toEqual(["DRAFT", "VOID"]);
      expect(b.stock.filter((m) => m.p === "B").reduce((n, m) => n + m.q, 0)).toBe(0);
    },
    90_000,
  );

  it("W-2646 money on the part: refused here, Void names reverse or refund, then both steps work", async () => {
    const s = await seed({ split: true });
    const paid = await h.prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.sibling!.id,
        amount: "5.00",
        method: "CASH",
        status: "PAID",
      },
    });
    await h.prisma.invoice.update({ where: { id: s.sibling!.id }, data: { status: "PARTIAL" } });
    const before = await everything(s);
    // today's answer: an order with money on an invoice is not edited
    expect(await outcome(strikeB(s))).toMatchObject({ status: 400 });
    expect(await everything(s)).toEqual(before);
    await expect(voidPart(s, s.sibling!.id)).rejects.toThrow(/Reverse or refund those payments/);
    await h.prisma.invoicePayment.update({ where: { id: paid.id }, data: { status: "VOID" } });
    await voidPart(s, s.sibling!.id);
    expect(await outcome(strikeB(s))).toBe("saved");
    expect(await totals(s)).toEqual([50]);
  }, 90_000);

  it.each<[string, Shape, string]>([
    ["names the invoice", { split: true, credited: 4 }, "VOID"],
    ["names no invoice", { split: true, credited: 4, memoAlone: true }, "ISSUED"],
  ])(
    "W-2646 a credit memo that %s: 409 here, then void and remove",
    async (_n, shape, note) => {
      const s = await seed({ ...shape, lineC: true });
      // the credited product (A) is the only goods of its part once C is gone
      expect(await outcome(byOrder(s, { c: "REMOVE" }))).toBe("saved");
      const refused: any = await outcome(byOrder(s, { a: "REMOVE" }));
      const voided: any = await outcome(voidPart(s, s.invoice.id));
      const removed: any = await outcome(byOrder(s, { a: "REMOVE" }));
      const notes = await h.prisma.creditNote.findMany({ where: { tenantId: s.tenantId } });
      expect(refused).toMatchObject({ status: 409, code: "ORDER_EDIT_BELOW_CREDIT" });
      expect(voided).toBe("saved");
      expect(removed).toBe("saved");
      // as voiding any invoice today: a memo that names it is voided, a products memo stays issued
      expect(notes.map((n: any) => n.status)).toEqual([note]);
      expect(await totals(s)).toEqual([20]);
    },
    90_000,
  );

  // W-2667: A and C on one draft made by hand (56), B on the other (20); no category.
  const PARTS: Shape = { partials: true, lineC: true };
  const itemsBy = (s: Seeded, items: object[], role: Role = "TENANT_ADMIN") =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(s.order.id, { replaceAll: false, items }, s.principal(role)),
    );

  it.each<[string, Role, (s: Seeded) => object[], number[]]>([
    [
      "staff take a product off",
      "TENANT_ADMIN",
      (s) => [{ id: s.items[2].id, action: "CANCEL" }],
      [50, 20],
    ],
    [
      "a buyer takes a product off",
      "CUSTOMER",
      (s) => [{ id: s.items[2].id, action: "CANCEL" }],
      [50, 20],
    ],
    ["staff cut a quantity", "TENANT_ADMIN", (s) => [{ id: s.items[0].id, qty: 8 }], [46, 20]],
    ["staff raise a quantity", "TENANT_ADMIN", (s) => [{ id: s.items[0].id, qty: 12 }], [66, 20]],
  ])(
    "W-2667 %s: the draft that holds it follows",
    async (_n, role, items, after) => {
      const s = await seed(PARTS);
      expect(await outcome(itemsBy(s, items(s), role))).toBe("saved");
      expect(await totals(s)).toEqual(after);
    },
    90_000,
  );

  it("W-2667 a raise beside a credit memo: no total falls, so the drafts follow", async () => {
    const s = await seed({ ...PARTS, credited: 4 });
    const saved: any = await itemsBy(s, [{ id: s.items[0].id, qty: 12 }]);
    expect(await totals(s)).toEqual([66, 20]);
    expect(saved.invoiceOutOfStep).toBeUndefined();
  }, 90_000);

  // W-2667: beside a memo on another line, taking a product off cuts nothing credited, so it follows.
  it("W-2667 a line taken off beside a credit memo: the draft follows", async () => {
    const s = await seed({ ...PARTS, credited: 4 });
    const saved: any = await itemsBy(s, [{ id: s.items[2].id, action: "CANCEL" }]);
    expect(await totals(s)).toEqual([50, 20]);
    expect(saved.invoiceOutOfStep).toBeUndefined();
  }, 90_000);

  it("W-2667 a credit memo on a draft's line, a cut below it: saved, the draft follows", async () => {
    const s = await seed({ ...PARTS, credited: 4 });
    expect(await outcome(itemsBy(s, [{ id: s.items[0].id, qty: 3 }]))).toBe("saved");
    expect(await totals(s)).toEqual([21, 20]);
  }, 90_000);

  const notice = (s: Seeded) => ({ invoiceId: s.invoice.id, reason: "RESYNC_BAILED" });
  /** What the office's order read answers: "Invoices need review", on or off. */
  const flagged = async (s: Seeded) => {
    const order: any = { id: s.order.id, tenantId: s.tenantId };
    await h.tenantCtx.run(s.tenantId, () =>
      attachInvoicesNeedReview(h.prisma as any, order, s.principal()),
    );
    return order.invoicesNeedReview?.flagged;
  };
  const fullList = (s: Seeded, items: object[], more: object = {}, role?: Role) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: true, items, ...more },
        s.principal(role),
      ),
    );

  it.each([false, true])(
    "W-2667 a full list beside an unbilled C, switch %s (false: the links go, as on master)",
    async (led) => {
      const s = await seed({ partials: true, led });
      const prisma: any = h.prisma;
      const { id, createdAt, updatedAt, ...held } = s.items[1];
      await prisma.orderItem.create({
        data: { ...held, productId: s.pC.id, qty: 3, unitPrice: 10, subtotal: 30, invoicedQty: 0 },
      });
      const kept = [
        { productId: s.pA.id, qty: 10, unitPrice: 5 },
        { productId: s.pB.id, qty: 5, unitPrice: 4 },
      ];
      await fullList(s, [...kept, { productId: s.pC.id, qty: 3, unitPrice: 10 }]);
      expect(await totals(s)).toEqual([50, 20]);
      const c = await prisma.orderItem.findFirstOrThrow({
        where: { orderId: s.order.id, productId: s.pC.id, status: { not: "CANCELLED" } },
      });
      const saved: any = await itemsBy(s, [{ id: c.id, qty: 2 }]);
      expect(await totals(s)).toEqual([50, 20]);
      // switch on, the list links A and B again and C stays to bill; off, their links go, as on master, and the save says so
      expect(saved.invoiceOutOfStep?.reason).toBe(led ? undefined : "RESYNC_BAILED");
      expect(await flagged(s)).toBe(!led);
    },
    90_000,
  );

  it("W-2667 custom rows replaced by a product in a full list: the first draft bills it, the other stays at 0.00", async () => {
    const s = await seed({ partials: true });
    const prisma: any = h.prisma;
    for (const [i, name] of ["X", "Y"].entries()) {
      const custom = { productId: null };
      await prisma.invoiceItem.updateMany({
        where: { orderItemId: s.items[i].id },
        data: { ...custom, description: name },
      });
      await prisma.orderItem.update({ where: { id: s.items[i].id }, data: { ...custom, name } });
    }
    await fullList(s, [{ productId: s.pC.id, qty: 10, unitPrice: 3 }]);
    expect(await totals(s)).toEqual([30, 0]);
    expect(await handOver(s)).toBe(30);
  }, 90_000);

  it("W-2667 a full-list save that lowers the shipping fee: the drafts follow", async () => {
    const s = await seed({ partials: true });
    const prisma: any = h.prisma;
    await prisma.order.update({ where: { id: s.order.id }, data: { shippingFee: 10, total: 80 } });
    await prisma.invoice.update({
      where: { id: s.invoice.id },
      data: { shippingFee: 10, total: 60 },
    });
    const saved: any = await fullList(
      s,
      [
        { productId: s.pA.id, qty: 10, unitPrice: 5 },
        { productId: s.pB.id, qty: 5, unitPrice: 4 },
      ],
      { shippingFee: 4 },
    );
    expect(await totals(s)).toEqual([54, 20]);
    expect(saved.invoiceOutOfStep).toBeUndefined();
    expect(await flagged(s)).toBe(false);
  }, 90_000);

  it.each<[string, number, number, number[]]>([
    ["cut: approved, the draft follows", 0, 2, [10, 20]],
    ["raise: approved, the draft follows", 0, 12, [60, 20]],
    ["a memo on the line, cut below it: approved, the draft follows", 5, 2, [10, 20]],
  ])(
    "W-2667 an approved change request on hand-split drafts, %s",
    async (_name, credited, newQty, after) => {
      const s = await seed({ partials: true, credited });
      const prisma: any = h.prisma;
      const own = { tenantId: s.tenantId };
      const route = await prisma.route.create({ data: { ...own, name: `r-${s.tenantId}` } });
      const routeStop = await prisma.routeStop.create({
        data: { ...own, routeId: route.id, stopNumber: 1, customerId: s.order.customerId },
      });
      const run = await prisma.routeRun.create({
        data: { ...own, routeId: route.id, scheduledDate: new Date(), status: "IN_PROGRESS" },
      });
      const stop = await prisma.routeRunStop.create({
        data: { ...own, routeRunId: run.id, routeStopId: routeStop.id, stopNumber: 1 },
      });
      await prisma.order.update({
        where: { id: s.order.id },
        data: { routeRunId: run.id, routeRunStopId: stop.id },
      });
      const cr = await prisma.changeRequest.create({
        data: {
          ...own,
          orderId: s.order.id,
          orderItemId: s.items[0].id,
          type: "CHANGE_QTY",
          payload: { newQty },
        },
      });
      const got = await h.tenantCtx
        .run(s.tenantId, () => h.orders.approveChangeRequestAtStop(cr.id, s.principal()))
        .then(
          () => "approved",
          (e: any) => e.response?.code,
        );
      expect(got).toBe("approved");
      expect(await totals(s)).toEqual(after);
    },
    90_000,
  );

  /** The order on an active run with a driver. */
  async function onRoute(s: Seeded) {
    const prisma: any = h.prisma;
    const own = { tenantId: s.tenantId };
    let order = await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
    if (!order.routeRunId) {
      const route = await prisma.route.create({ data: { ...own, name: `r-${s.tenantId}` } });
      const routeStop = await prisma.routeStop.create({
        data: { ...own, routeId: route.id, stopNumber: 1, customerId: order.customerId },
      });
      const run = await prisma.routeRun.create({
        data: { ...own, routeId: route.id, scheduledDate: new Date(), status: "IN_PROGRESS" },
      });
      const stop = await prisma.routeRunStop.create({
        data: { ...own, routeRunId: run.id, routeStopId: routeStop.id, stopNumber: 1 },
      });
      const driver = await prisma.driver.create({
        data: { ...own, userId: s.principal("DRIVER").sub },
      });
      await prisma.routeRun.update({ where: { id: run.id }, data: { driverId: driver.id } });
      order = await prisma.order.update({
        where: { id: order.id },
        data: { routeRunId: run.id, routeRunStopId: stop.id },
      });
    }
    return order;
  }
  /** A change request on line A, approved at the door. */
  async function approveA(s: Seeded, newQty: number, role: Role = "DRIVER") {
    const prisma: any = h.prisma;
    const own = { tenantId: s.tenantId };
    const order = await onRoute(s);
    const cr = await prisma.changeRequest.create({
      data: {
        ...own,
        orderId: order.id,
        orderItemId: s.items[0].id,
        type: "CHANGE_QTY",
        payload: { newQty },
      },
    });
    return h.tenantCtx.run(s.tenantId, () =>
      h.orders.approveChangeRequestAtStop(cr.id, s.principal(role)),
    );
  }

  // R-4515, ruling 12-25: a cut saves above and below what a memo took, and the drafts follow.
  const MEMOS: Array<[string, Shape, boolean]> = [
    ["on the line", { credited: 5 }, false],
    ["naming no line", { credited: 5 }, true],
    ["naming no invoice", { credited: 5, memoAlone: true }, false],
  ];
  const memoSeed = async (shape: Shape, noLine: boolean, led: boolean) => {
    const s = await seed({ partials: true, ...shape, led });
    if (noLine)
      await (h.prisma as any).creditNoteItem.deleteMany({ where: { tenantId: s.tenantId } });
    return s;
  };

  it.each(MEMOS)(
    "W-2667 switch on, a memo %s: A approved to 12, the office sets it back to 10",
    async (_n, shape, noLine) => {
      const s = await memoSeed(shape, noLine, true);
      await approveA(s, 12);
      expect(await outcome(itemsBy(s, [{ id: s.items[0].id, qty: 10 }]))).toBe("saved");
      expect(await totals(s)).toEqual([50, 20]);
    },
    90_000,
  );

  const COUNTED = MEMOS.filter(([, , noLine]) => !noLine);
  it.each(COUNTED.flatMap((m) => [false, true].map((led) => [...m, led] as const)))(
    "W-2667 a memo %s: approved 10 to 8, then to 4: the draft follows (%#)",
    async (_n, shape, noLine, led) => {
      const s = await memoSeed(shape, noLine, led);
      await approveA(s, 8);
      expect(await outcome(approveA(s, 4))).toBe("saved");
      expect(await totals(s)).toEqual([20, 20]);
      expect(await flagged(s)).toBe(false);
    },
    90_000,
  );

  it("W-2667 a memo naming no line: the first cut at the door is saved, the draft follows", async () => {
    const s = await memoSeed({ credited: 5 }, true, false);
    expect(await outcome(approveA(s, 8))).toBe("saved");
    expect(await totals(s)).toEqual([40, 20]); // judged on the total: 25 credited
  }, 90_000);

  // R-4515 note 3: with the switch on an approval is followed, and a full list back to 10 saves.
  it.each([12, 8])(
    "W-2667 switch on: approved to %s, then a staff full list back to 10 saves",
    async (newQty) => {
      const s = await seed({ partials: true, led: true });
      await approveA(s, newQty, "TENANT_ADMIN");
      const list = [
        { productId: s.pA.id, qty: 10, unitPrice: 5 },
        { productId: s.pB.id, qty: 5, unitPrice: 4 },
      ];
      expect(await outcome(fullList(s, list))).toBe("saved");
      expect(await totals(s)).toEqual([50, 20]);
    },
    90_000,
  );

  // R-4514: the memo made after the drafts followed.
  const memoAfter = async (s: Seeded, noLine: boolean, alone = false) => {
    const p: any = h.prisma;
    const inv = await p.invoice.findUniqueOrThrow({
      where: { id: s.invoice.id },
      include: { items: true },
    });
    const line = inv.items.find((i: any) => i.productId === s.pA.id).id;
    return p.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: inv.customerId,
        invoiceId: alone ? null : inv.id,
        creditNoteNumber: `CN-W2667-${s.invoice.id.slice(0, 8)}`,
        amount: 25,
        status: "ISSUED",
        ...(noLine
          ? {}
          : {
              items: {
                create: [{ tenantId: s.tenantId, invoiceItemId: line, qty: 5, amount: 25 }],
              },
            }),
      },
    });
  };
  const voidMemo = (note: { id: string }) =>
    (h.prisma as any).creditNote.update({ where: { id: note.id }, data: { status: "VOID" } });
  const officeSets = (s: Seeded, qty: number, more: object = {}): Promise<any> =>
    itemsBy(s, [{ id: s.items[0].id, qty, ...more }]) as Promise<any>;
  const AFTER: Array<[string, boolean, boolean]> = [
    ["on the line, switch off", false, false],
    ["naming no line, switch off", true, false],
    ["on the line, switch on", false, true],
    ["naming no line, switch on", true, true],
  ];

  it.each(AFTER)(
    "W-2667 memo made after the approval, %s: A 12, memo, back to 10 saves",
    async (_n, noLine, led) => {
      const s = await seed({ partials: true, led });
      await approveA(s, 12);
      expect(await totals(s)).toEqual([60, 20]);
      await memoAfter(s, noLine);
      const saved = await officeSets(s, 10);
      expect(await totals(s)).toEqual([50, 20]);
      expect(saved.invoiceOutOfStep).toBeUndefined();
    },
    90_000,
  );
  it.each(AFTER)(
    "W-2667 memo made after the approval, %s: A 8, memo, then 4 at the door saves",
    async (_n, noLine, led) => {
      const s = await seed({ partials: true, led });
      await approveA(s, 8);
      await memoAfter(s, noLine);
      expect(await outcome(approveA(s, 4))).toBe("saved");
      expect(await totals(s)).toEqual([20, 20]);
    },
    90_000,
  );
  const OFF = AFTER.filter(([, , led]) => !led);

  it.each(OFF)(
    "W-2667 memo made after the driver's own edit, %s: A 8, memo, then 4 saves",
    async (_n, noLine, led) => {
      const s = await seed({ partials: true, led });
      await onRoute(s);
      const driverSets = (qty: number) => itemsBy(s, [{ id: s.items[0].id, qty }], "DRIVER");
      await driverSets(8);
      await memoAfter(s, noLine);
      expect(await outcome(driverSets(4))).toBe("saved");
      expect(await totals(s)).toEqual([20, 20]);
    },
    90_000,
  );
  it.each(AFTER)(
    "W-2667 that memo voided before the last save, %s: the draft follows again",
    async (_n, noLine, led) => {
      const s = await seed({ partials: true, led });
      await approveA(s, 12);
      await voidMemo(await memoAfter(s, noLine));
      const saved = await officeSets(s, 10);
      expect(await totals(s)).toEqual([50, 20]);
      expect(saved.invoiceOutOfStep).toBeUndefined();
    },
    90_000,
  );
  it.each(AFTER)(
    "W-2667 memo %s: a price cut and a driver's cut below it save, the draft follows",
    async (_n, noLine, led) => {
      const s = await seed({ partials: true, led });
      await memoAfter(s, noLine);
      await onRoute(s);
      expect(await outcome(officeSets(s, 10, { unitPrice: 1 }))).toBe("saved");
      expect(await totals(s)).toEqual([10, 20]);
      const driver = outcome(itemsBy(s, [{ id: s.items[0].id, qty: 4 }], "DRIVER"));
      expect(await driver).toBe("saved");
      expect(await totals(s)).toEqual([4, 20]);
    },
    90_000,
  );
  // The full-list doors: approved, maybe a memo, then the whole list back to 10.
  const listBack = (s: Seeded, door: string) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        {
          replaceAll: true,
          items: [
            { productId: s.pA.id, qty: 10, unitPrice: 5 },
            { productId: s.pB.id, qty: 5, unitPrice: 4 },
          ],
        },
        s.principal(door === "buyer list" ? "CUSTOMER" : "TENANT_ADMIN"),
        door === "order merged in" ? { isCreateMerge: true } : undefined,
      ),
    );
  const BACK = ["staff list", "buyer list", "order merged in"].flatMap((door) =>
    [12, 8].flatMap((qty) =>
      ["no memo", "a memo on the line", "a memo naming no line"].flatMap((memo) =>
        [false, true].map((led): [string, number, string, boolean] => [door, qty, memo, led]),
      ),
    ),
  );
  it.each(BACK)(
    "W-2667 %s after A approved to %s, %s, switch %s: back to 10 saves",
    async (door, qty, memo, led) => {
      const s = await seed({ partials: true, led });
      await approveA(s, qty, "TENANT_ADMIN");
      if (memo !== "no memo") await memoAfter(s, memo === "a memo naming no line");
      expect(await outcome(listBack(s, door))).toBe("saved");
      expect(await totals(s)).toEqual([50, 20]);
    },
    90_000,
  );

  // R-4514 round 2: a plain save and an amount change after each.
  const note = (s: Seeded): Promise<any> => itemsBy(s, [{ id: s.items[1].id, qty: 5 }]) as any;
  const bSix = (s: Seeded) => outcome(itemsBy(s, [{ id: s.items[1].id, qty: 6 }]));
  it.each(AFTER.flatMap((a) => [4, 8].map((cut) => [...a, cut] as const)))(
    "W-2667 a raise under a memo, %s: cut, memo, back to 10 bills 10 again (%s, %s: %s)",
    async (_n, noLine, led, cut) => {
      const s = await seed({ partials: true, led });
      await approveA(s, cut);
      await memoAfter(s, noLine);
      expect(await outcome(approveA(s, 10))).toBe("saved");
      await note(s);
      expect(await totals(s)).toEqual([50, 20]);
      expect(await bSix(s)).toBe("saved");
      expect(await totals(s)).toEqual([50, 24]);
    },
    90_000,
  );
  it.each(MEMOS)(
    "W-2667 switch on, a memo %s after the office raised A to 12: approval to 4, later saves go through",
    async (_n, shape, noLine) => {
      const s = await seed({ partials: true, led: true });
      await officeSets(s, 12);
      await memoAfter(s, noLine, !!shape.memoAlone);
      expect(await outcome(approveA(s, 4))).toBe("saved");
      const noted: any = await h.tenantCtx.run(s.tenantId, () =>
        h.orders.updateOrderItems(
          s.order.id,
          { items: [], notes: "W-2667 note" },
          s.principal("TENANT_ADMIN"),
        ),
      );
      expect(noted.invoiceOutOfStep).toBeUndefined();
      expect(await outcome(itemsBy(s, [{ id: s.items[1].id, qty: 5, unitPrice: 3 }]))).toBe(
        "saved",
      );
      expect(await totals(s)).toEqual([20, 15]);
    },
    90_000,
  );
  // a memo on the line and a cheaper case is refused, as on master
  it.each([
    [false, 30],
    [true, 20],
    [true, 30],
  ] as const)(
    "W-2667 pieces changed to cases under a memo (no line %s, %s a case): the draft bills the order",
    async (noLine, price) => {
      const s = await seed({ partials: true });
      const p: any = h.prisma;
      await p.product.update({ where: { id: s.pA.id }, data: { unitsPerBox: 24 } });
      const pieces = { qty: 72, unitPrice: 1, subtotal: 72, boxes: null, pieces: null };
      await p.orderItem.update({
        where: { id: s.items[0].id },
        data: { ...pieces, invoicedQty: 72 },
      });
      await p.invoiceItem.updateMany({
        where: { orderItemId: s.items[0].id },
        data: { ...pieces, unitsPerBox: null },
      });
      await p.invoice.update({ where: { id: s.invoice.id }, data: { subtotal: 72, total: 72 } });
      await memoAfter(s, noLine);
      const saved: any = await itemsBy(s, [
        { id: s.items[0].id, boxes: 3, pieces: 0, unitPrice: price },
      ]);
      // above the 25 credited, so the price follow writes the money, as on master for the dearer case
      expect(saved.invoiceOutOfStep).toBeUndefined();
      expect((await totals(s))[0]).toBe(3 * price);
      expect((await note(s)).invoiceOutOfStep).toBeUndefined();
      expect(await bSix(s)).toBe("saved");
      expect((await totals(s))[0]).toBe(3 * price);
    },
    90_000,
  );

  // Round 10, the class: with every live invoice an open draft, later saves and the delivery go through.
  const anyNote = (s: Seeded) =>
    outcome(
      h.tenantCtx.run(s.tenantId, () =>
        h.orders.updateOrderItems(
          s.order.id,
          { items: [], notes: "W-2667 later note" },
          s.principal("TENANT_ADMIN"),
        ),
      ),
    );
  /** What the lists and statements say the customer owes, and what the order says is still owed. */
  const owed = async (s: Seeded) => {
    const p: any = h.prisma;
    const id = s.invoice.customerId;
    const open = await h.tenantCtx.run(s.tenantId, () =>
      openBalancesByCustomer(h.prisma, [id], new Date()),
    );
    const { total } = await p.order.findUniqueOrThrow({ where: { id: s.order.id } });
    const paid = await p.invoicePayment.findMany({ where: { tenantId: s.tenantId } });
    const left = paid.reduce((n: number, x: any) => n - Number(x.amount), Number(total));
    return { customer: cents(open.get(id) ?? 0), order: cents(left) + 0 }; // + 0: never -0
  };
  /** Delivered without a pickup; the customer then owes what the order says, less a discount `typed` on a draft. */
  const deliver = async (s: Seeded, typed = 0) => {
    await (h.prisma as any).order.update({
      where: { id: s.order.id },
      data: { status: "OUT_FOR_DELIVERY" },
    });
    const done = await outcome(
      h.tenantCtx.run(s.tenantId, () =>
        (h.orders as any).changeStatus(
          s.order.id,
          { status: "DELIVERED" },
          s.principal("TENANT_ADMIN"),
        ),
      ),
    );
    const { customer, order } = await owed(s);
    if (done === "saved") expect(customer).toBe(cents(order - typed));
    return done;
  };
  const memoOnB = async (s: Seeded, noLine: boolean) => {
    const p: any = h.prisma;
    const row = await p.invoiceItem.findFirstOrThrow({
      where: { tenantId: s.tenantId, productId: s.pB.id },
      include: { invoice: true },
    });
    await p.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: row.invoice.customerId,
        invoiceId: row.invoiceId,
        creditNoteNumber: `CN-W2667B-${s.invoice.id.slice(0, 8)}`,
        amount: 4,
        status: "ISSUED",
        ...(noLine
          ? {}
          : {
              items: {
                create: [{ tenantId: s.tenantId, invoiceItemId: row.id, qty: 1, amount: 4 }],
              },
            }),
      },
    });
  };
  it("W-2667 r10 p1: out for delivery, a note and a B change save after two approvals", async () => {
    const s = await seed({ partials: true });
    await memoAfter(s, false);
    await approveA(s, 12);
    await approveA(s, 10);
    await onRoute(s);
    expect(await anyNote(s)).toBe("saved");
    expect(await bSix(s)).toBe("saved");
  }, 90_000);
  it.each([false, true])(
    "W-2667 r10 p2: Mark Delivered goes through, memo on draft 2 (no line %s)",
    async (noLine) => {
      const s = await seed({ partials: true });
      await memoOnB(s, noLine);
      await officeSets(s, 12);
      await officeSets(s, 10);
      expect(await deliver(s)).toBe("saved");
      expect(await anyNote(s)).toBe("saved");
    },
    90_000,
  );
  it.each([false, true])(
    "W-2667 r10 p3: a memo on B only never holds the A draft (switch %s)",
    async (led) => {
      const s = await seed({ partials: true, led });
      await memoOnB(s, false);
      await officeSets(s, 4);
      expect(await totals(s)).toEqual([20, 20]);
    },
    90_000,
  );
  it.each([false, true])(
    "W-2667 r10 p3: a driver's cut above the credited 5 follows (switch %s)",
    async (led) => {
      const s = await seed({ partials: true, led });
      await memoAfter(s, false);
      await onRoute(s);
      await itemsBy(s, [{ id: s.items[0].id, qty: 8 }], "DRIVER");
      expect(await totals(s)).toEqual([40, 20]);
    },
    90_000,
  );
  it.each([false, true])(
    "W-2667 r10 p3: B cut reaches its own draft beside a memo on A (switch %s)",
    async (led) => {
      const s = await seed({ partials: true, led });
      await memoAfter(s, false);
      await officeSets(s, 12);
      await itemsBy(s, [{ id: s.items[1].id, qty: 3 }]);
      expect(await totals(s)).toEqual([60, 12]);
    },
    90_000,
  );
  it("W-2667 r10 p1: a note after Mark Delivered beside a credit, switch on", async () => {
    const s = await seed({ partials: true, led: true });
    await officeSets(s, 12);
    await memoAfter(s, false);
    await officeSets(s, 10);
    expect(await deliver(s)).toBe("saved");
    expect(await anyNote(s)).toBe("saved");
  }, 90_000);
  it("W-2667 r10 p1: a note after Mark Delivered following a full list, no memo", async () => {
    const s = await seed({ partials: true });
    await officeSets(s, 8);
    await listBack(s, "staff list");
    expect(await deliver(s)).toBe("saved");
    expect(await anyNote(s)).toBe("saved");
  }, 90_000);

  // Round 11. Each chain ends with the delivery, a plain note, then a price change on B.
  const priceB = async (s: Seeded, unitPrice = 4.5) => {
    const b = await lineOf(s, s.pB.id);
    return outcome(itemsBy(s, [{ id: b.id, unitPrice }]));
  };
  const lineOf = (s: Seeded, productId: string): Promise<any> =>
    (h.prisma as any).orderItem.findFirstOrThrow({
      where: { orderId: s.order.id, productId, status: { not: "CANCELLED" } },
    });
  const pickup = (s: Seeded, amount?: number, key = "k1", method = "CASH"): Promise<any> => {
    const till = new PickupCompleteService(h.orders, h.invoicesService, h.prisma, {
      get: async () => ({ methods: ["ROUTE", "SHIP", "PICKUP"], counter: "off" }),
    } as any);
    return h.tenantCtx.run(s.tenantId, () =>
      till.complete(
        s.order.id,
        { payment: { method, amount, ...(method === "CHECK" ? { reference: key } : {}) } } as any,
        s.principal(),
        key,
      ),
    );
  };
  const LISTS = ["staff list", "buyer list", "order merged in"];
  it.each(
    LISTS.flatMap((door) =>
      [8, 12].flatMap((qty) =>
        [false, true].map((led): [string, number, boolean] => [door, qty, led]),
      ),
    ),
  )(
    "W-2667 r11 p1: a %s back to 10 after %s (switch %s): the drafts bill the order again",
    async (door, qty, led) => {
      const s = await seed({ partials: true, led });
      if (led) await officeSets(s, qty);
      else await approveA(s, qty, "TENANT_ADMIN");
      expect(await totals(s)).toEqual([qty * 5, 20]);
      for (let n = 0; n < 2; n++) {
        const saved: any = await listBack(s, door);
        expect(saved.invoiceOutOfStep).toBeUndefined();
        expect(await totals(s)).toEqual([50, 20]);
      }
      await (h.prisma as any).order.update({
        where: { id: s.order.id },
        data: { routeRunStopId: null, routeRunId: null },
      });
      expect(await deliver(s)).toBe("saved");
      expect(await anyNote(s)).toBe("saved");
      expect(await priceB(s)).toBe("saved");
      // W-3175: with the switch off too, a price sent with no quantity is saved, never dropped
      expect(await totals(s)).toEqual([50, 22.5]);
      expect(await flagged(s)).toBe(false);
    },
    90_000,
  );
  it("W-2667 r11 p1: a product on two lines of the list stays as it is, with the notice", async () => {
    const s = await seed({ partials: true });
    await officeSets(s, 12);
    const saved: any = await fullList(s, [
      { productId: s.pA.id, id: s.items[0].id, qty: 6, unitPrice: 5 },
      { productId: s.pA.id, qty: 4, unitPrice: 5 },
      { productId: s.pB.id, qty: 5, unitPrice: 4 },
    ]);
    expect(await totals(s)).toEqual([60, 20]);
    expect(saved.invoiceOutOfStep).toEqual(notice(s));
    expect(await flagged(s)).toBe(true);
  }, 90_000);
  it("W-2667 r11 p1: a list with A in another unit leaves its draft as it is, with the notice", async () => {
    const s = await seed({ partials: true });
    await (h.prisma as any).product.update({ where: { id: s.pA.id }, data: { unitsPerBox: 24 } });
    const saved: any = await fullList(s, [
      { productId: s.pA.id, boxes: 3, pieces: 0, unitPrice: 20 },
      { productId: s.pB.id, qty: 5, unitPrice: 4 },
    ]);
    expect(await totals(s)).toEqual([50, 20]);
    expect(saved.invoiceOutOfStep).toEqual(notice(s));
    expect(Number((await lineOf(s, s.pA.id)).invoicedQty)).toBe(0);
  }, 90_000);
  it("W-2667 r11 p4: the same with the switch on: a price change on B after delivery saves", async () => {
    const s = await seed({ partials: true, led: true });
    await fullList(s, [
      { productId: s.pA.id, id: s.items[0].id, qty: 6, unitPrice: 5 },
      { productId: s.pA.id, qty: 4, unitPrice: 5 },
      { productId: s.pB.id, qty: 5, unitPrice: 4 },
    ]);
    // delivered, but told: A on two lines has no invoice of its own (master refuses this list)
    expect(await deliver(s)).toMatchObject({ code: "ORDER_INVOICES_NEED_REVIEW" });
    expect(await anyNote(s)).toBe("saved");
    expect(await priceB(s)).toBe("saved");
  }, 90_000);
  it.each(AFTER)(
    "W-2667 r11 p2: memo %s: an office cut from 12 to 10 follows",
    async (_n, noLine, led) => {
      const s = await seed({ partials: true, led });
      await officeSets(s, 12);
      await memoAfter(s, noLine);
      expect((await officeSets(s, 10)).invoiceOutOfStep).toBeUndefined();
      expect(await totals(s)).toEqual([50, 20]);
      expect(await deliver(s)).toBe("saved");
      expect(await anyNote(s)).toBe("saved");
      expect(await priceB(s)).toBe("saved");
      // W-3175: with the switch off too, a price sent with no quantity is saved, never dropped
      expect(await totals(s)).toEqual([50, 22.5]);
    },
    90_000,
  );

  // Round 12. The pickup asks for every draft; the window's own sum (the order read) agrees.
  const offRun = (s: Seeded) =>
    (h.prisma as any).order.update({
      where: { id: s.order.id },
      data: { routeRunStopId: null, routeRunId: null },
    });
  const cents = (n: number) => Math.round(n * 100) / 100;
  /** What the pickup window asks for: the order read's own sum, else what its live invoices still owe. */
  const windowAsks = (s: Seeded): Promise<number> =>
    h.tenantCtx.run(s.tenantId, async () => {
      const order: any = await h.orders.findOne(s.order.id, s.principal() as any);
      const live = order.invoices.filter((i: any) => i.status !== "VOID");
      return order.pickupDue ?? cents(live.reduce((n: number, i: any) => n + Number(i.total), 0));
    });
  /**
   * The pickup paid as the window asks: what is asked, billed, sent and recorded is one sum, which is returned, and the
   * customer owes nothing more. `typed`: money typed on a draft, which the order does not carry.
   */
  const handOver = async (s: Seeded, method = "CASH", typed = 0): Promise<number> => {
    await offRun(s);
    const asked = await windowAsks(s);
    const done = await pickup(s, method === "CASH" ? asked : undefined, "k1", method);
    const p: any = h.prisma;
    const own = { where: { tenantId: s.tenantId } };
    const [bills, paid] = [await p.invoice.findMany(own), await p.invoicePayment.findMany(own)];
    const sum = (rows: any[], of: string) => cents(rows.reduce((n, r) => n + Number(r[of]), 0));
    const sent = bills.filter((i: any) => !["DRAFT", "VOID"].includes(i.status));
    const shown = {
      billed: done.total,
      due: done.balanceDue,
      sent: sum(sent, "total"),
      recorded: sum(paid, "amount"),
    };
    expect(shown).toEqual({ billed: asked, due: 0, sent: asked, recorded: asked });
    expect(await owed(s)).toEqual({ customer: 0, order: cents(0 - typed) });
    return asked;
  };
  /** 8.25% on the order, its drafts and every later save. */
  const taxed = async (s: Seeded, rate = 0.0825) => {
    const p: any = h.prisma;
    for (const i of await p.invoice.findMany({ where: { tenantId: s.tenantId } })) {
      const taxAmount = cents(Number(i.subtotal) * rate);
      const total = cents(Number(i.subtotal) + taxAmount);
      await p.invoice.update({ where: { id: i.id }, data: { taxAmount, total } });
      await p.invoiceItem.updateMany({ where: { invoiceId: i.id }, data: { taxRate: rate } });
    }
    const o = await p.order.findUniqueOrThrow({ where: { id: s.order.id } });
    const tax = cents(Number(o.subtotal) * rate);
    const total = cents(Number(o.subtotal) + tax);
    await p.order.update({ where: { id: o.id }, data: { tax, total } });
    h.orders.systemConfig = {
      get: async (k: string) => (k === "settings.taxRate" ? String(rate * 100) : null),
      getAll: async () => ({}),
    };
  };
  const asksAll = async (s: Seeded, bill: number[], cash: number | null) => {
    await offRun(s);
    const total = bill.reduce((n, x) => n + x, 0);
    const done = await (cash === null ? pickup(s, 0, "k1", "ON_ACCOUNT") : pickup(s, cash));
    expect(done).toMatchObject({ total, balanceDue: cash === null ? total : 0 });
    expect(done.invoiceIds).toHaveLength(2);
    expect(await totals(s)).toEqual(bill);
    expect(await flagged(s)).toBe(false);
    expect(await anyNote(s)).toBe("saved");
    expect(await totals(s)).toEqual(bill);
  };
  const ROLES: Role[] = ["TENANT_ADMIN", "DRIVER"];
  it.each(
    ROLES.flatMap((role) =>
      [8, 4].flatMap((qty) =>
        [true, false].flatMap((led) =>
          [true, false].map((paid): [string, number, boolean, boolean] => [role, qty, led, paid]),
        ),
      ),
    ),
  )(
    "W-2667 r12: %s approved A to %s (switch %s), pickup paid %s: both invoices go out",
    async (role, qty, led, paid) => {
      const s = await seed({ partials: true, led });
      await approveA(s, qty, role as Role);
      const bill = [qty * 5, 20];
      expect(await windowAsks(s)).toBe(qty * 5 + 20);
      await asksAll(s, bill, paid ? qty * 5 + 20 : null);
    },
    90_000,
  );
  it.each([false, true])(
    "W-2667 r12: 5 credited and the line at 8 (switch %s): the pickup asks for both",
    async (led) => {
      const s = await seed({ partials: true, led });
      await memoAfter(s, false);
      await approveA(s, 8);
      expect(await windowAsks(s)).toBe(60);
      await offRun(s);
      const done = await pickup(s, 60);
      expect(done.total).toBe(60);
      expect(done.invoiceIds).toHaveLength(2);
      expect(await totals(s)).toEqual([40, 20]);
    },
    90_000,
  );
  it.each([false, true])(
    "W-2667 r12: a list to 8, an approval back to 10, pickup (switch %s): two invoices, a note saves",
    async (led) => {
      const s = await seed({ partials: true, led });
      await fullList(s, [
        { productId: s.pA.id, qty: 8, unitPrice: 5 },
        { productId: s.pB.id, qty: 5, unitPrice: 4 },
      ]);
      s.items[0].id = (await lineOf(s, s.pA.id)).id;
      await approveA(s, 10, "TENANT_ADMIN");
      expect(await windowAsks(s)).toBe(70);
      await asksAll(s, [50, 20], 70);
    },
    90_000,
  );
  /** A line cut that left the drafts behind, as an order saved before this release. */
  const cutBehind = async (s: Seeded, qty: number) => {
    const p: any = h.prisma;
    const where = { id: s.items[0].id };
    const less = {
      decrement: Number((await p.orderItem.findUnique({ where })).subtotal) - qty * 5,
    };
    await p.orderItem.update({ where, data: { qty, subtotal: qty * 5 } });
    await p.order.update({ where: { id: s.order.id }, data: { subtotal: less, total: less } });
  };
  it.each([false, true])(
    "W-2667 r12: a draft left behind with no credit is brought in step by the pickup (switch %s)",
    async (led) => {
      const s = await seed({ partials: true, led });
      await cutBehind(s, 8);
      await asksAll(s, [40, 20], 60);
    },
    90_000,
  );
  it.each(AFTER)(
    "W-2667 r18: a cut stored before this release, then a memo %s: a cut above it and one below it are asked for",
    async (_n, noLine, led) => {
      const above = await seed({ ...PARTS, led });
      await cutBehind(above, 8);
      await memoAfter(above, noLine);
      expect(await anyNote(above)).toBe("saved");
      expect(await handOver(above)).toBe(66);
      const below = await seed({ ...PARTS, led });
      await cutBehind(below, 3);
      await memoAfter(below, noLine);
      expect(await handOver(below)).toBe(41);
      const noted = await seed({ ...PARTS, led });
      await cutBehind(noted, 3);
      await memoAfter(noted, noLine);
      expect(await anyNote(noted)).toBe("saved");
      expect(await totals(noted)).toEqual([21, 20]);
      expect(await outcome(officeSets(noted, 10))).toBe("saved");
      expect(await handOver(noted)).toBe(76);
    },
    90_000,
  );
  it("W-2667 r12: a draft that can't be brought in step keeps today's answer", async () => {
    const s = await seed({ partials: true });
    await officeSets(s, 12);
    await fullList(s, [
      { productId: s.pA.id, id: s.items[0].id, qty: 6, unitPrice: 5 },
      { productId: s.pA.id, qty: 4, unitPrice: 5 },
      { productId: s.pB.id, qty: 5, unitPrice: 4 },
    ]);
    expect(await outcome(pickup(s, 70))).toMatchObject({
      status: 409,
      code: "ORDER_INVOICES_NEED_REVIEW",
    });
    expect(await totals(s)).toEqual([60, 20]);
  }, 90_000);
  const without = (s: Seeded, role: Role, more: object[] = []) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        {
          replaceAll: true,
          items: [
            { productId: s.pA.id, qty: 10, unitPrice: 5 },
            { productId: s.pB.id, qty: 5, unitPrice: 4 },
            ...more,
          ],
        } as any,
        s.principal(role),
      ),
    ) as Promise<any>;
  it.each(
    (["TENANT_ADMIN", "CUSTOMER"] as Role[]).flatMap((role) =>
      [false, true].map((led): [Role, boolean] => [role, led]),
    ),
  )(
    "W-2667 r12: a full list by %s without C (switch %s): the draft drops it, both go out",
    async (role, led) => {
      const s = await seed({ ...PARTS, led });
      expect((await without(s, role)).invoiceOutOfStep).toBeUndefined();
      expect(await totals(s)).toEqual([50, 20]);
      expect((await without(s, role)).invoiceOutOfStep).toBeUndefined();
      expect(await windowAsks(s)).toBe(70);
      await asksAll(s, [50, 20], 70);
    },
    90_000,
  );
  it("W-2667 r12: a list without C, then C ordered again: billed once", async () => {
    const s = await seed(PARTS);
    await without(s, "TENANT_ADMIN");
    await without(s, "TENANT_ADMIN", [{ productId: s.pC.id, qty: 1, unitPrice: 3 }]);
    await offRun(s);
    expect(await pickup(s, 73)).toMatchObject({ total: 73, balanceDue: 0 });
    expect(await anyNote(s)).toBe("saved");
  }, 90_000);
  it("W-2667 r12: C typed on the invoice by hand stays after a list without it", async () => {
    const s = await seed({ partials: true });
    const p: any = h.prisma;
    await p.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        productId: s.pC.id,
        description: "C",
        qty: 2,
        unitPrice: 3,
        subtotal: 6,
        position: 5,
      },
    });
    await p.invoice.update({ where: { id: s.invoice.id }, data: { subtotal: 56, total: 56 } });
    await without(s, "TENANT_ADMIN");
    expect(await totals(s)).toEqual([56, 20]);
    expect(await p.orderItem.count({ where: { orderId: s.order.id } })).toBe(2);
  }, 90_000);
  it.each([false, true])(
    "W-2667 r12: B at 7 with two not billed yet, then A cut to 9 (switch %s): asks for the whole order",
    async (led) => {
      const s = await seed({ partials: true, led });
      const p: any = h.prisma;
      await p.orderItem.update({ where: { id: s.items[1].id }, data: { qty: 7, subtotal: 28 } });
      await p.order.update({ where: { id: s.order.id }, data: { subtotal: 78, total: 78 } });
      await officeSets(s, 9);
      await offRun(s);
      const done = await pickup(s, 73);
      expect(done).toMatchObject({ total: 73, balanceDue: 0 });
      expect((await totals(s)).reduce((n: number, x: number) => n + x, 0)).toBe(73);
      expect(await anyNote(s)).toBe("saved");
    },
    90_000,
  );
  // Every way a draft can fall behind, then the real pickup paid as the window asks, by cash and (taxed) by check, or the
  // delivery without a pickup, then a plain note. Drafts that follow take a cut below a credit too.
  const listOf = (s: Seeded, qty: number, role: Role) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        {
          replaceAll: true,
          items: [
            { productId: s.pA.id, qty, unitPrice: 5 },
            { productId: s.pB.id, qty: s.b7 ? 7 : 5, unitPrice: 4 },
            { productId: s.pC.id, qty: 2, unitPrice: 3 },
          ],
        } as any,
        s.principal(role),
      ),
    );
  const cutA = (role: Role) => (s: Seeded, qty: number) =>
    itemsBy(s, [{ id: s.items[0].id, qty }], role);
  /** Two more of B ordered than any draft bills. */
  const moreB = async (s: Seeded) => {
    const p: any = h.prisma;
    s.b7 = true;
    await p.orderItem.update({ where: { id: s.items[1].id }, data: { qty: 7, subtotal: 28 } });
    const o = await p.order.findUniqueOrThrow({ where: { id: s.order.id } });
    const rate = Number(o.tax) / Number(o.subtotal);
    const subtotal = Number(o.subtotal) + 8;
    const tax = cents(subtotal * rate);
    const data = { subtotal, tax, total: cents(subtotal + tax) };
    await p.order.update({ where: { id: o.id }, data });
  };
  type Way = [string, (s: Seeded, qty: number) => Promise<unknown>];
  const CUTS: Way[] = [
    ["an office cut", cutA("TENANT_ADMIN")],
    ["a driver cut", async (s, qty) => (await onRoute(s), cutA("DRIVER")(s, qty))],
    ["an approval", (s, qty) => approveA(s, qty)],
    ["a staff list", (s, qty) => listOf(s, qty, "TENANT_ADMIN")],
    ["a buyer list", (s, qty) => listOf(s, qty, "CUSTOMER")],
  ];
  const WAYS: Way[] = [
    ...CUTS,
    ["a staff list without C", (s) => without(s, "TENANT_ADMIN")],
    ["a buyer list without C", (s) => without(s, "CUSTOMER")],
    ...CUTS.map(([way, cut]): Way => [
      `${way}, B partly billed`,
      async (s, qty) => (await moreB(s), cut(s, qty)),
    ]),
  ];
  const CREDITS = ["no credit", "a memo on A", "a memo naming no line"];
  it.each(
    WAYS.flatMap(([way]) =>
      CREDITS.flatMap((credit) =>
        (way.endsWith("without C") ? [10] : [8, 3]).flatMap((qty) =>
          [false, true].flatMap((led) =>
            ["CASH", "CHECK", "DELIVERY"].map((by): [string, number, string, boolean, string] => [
              way,
              qty,
              credit,
              led,
              by,
            ]),
          ),
        ),
      ),
    ),
  )(
    "W-2667 r13 pickup table: %s (A %s), %s, switch %s, by %s: asked = billed = recorded (a list, B partly billed, switch false: refused, as on master)",
    async (way, qty, credit, led, by) => {
      const s = await seed({ ...PARTS, led });
      if (by === "CHECK") await taxed(s);
      if (credit !== CREDITS[0]) await memoAfter(s, credit === CREDITS[2]);
      // partly billed drafts follow only with the switch on, and never an approval; else master's floor holds: nobody may
      // cut below a credit, staff not lower a credited line, nobody lower an invoice beside a memo naming no line
      const partly = way.endsWith("partly billed");
      const follows = !partly || (led && !way.startsWith("an approval"));
      const staff = /^(an office|a staff)/.test(way);
      const below =
        !follows && credit !== CREDITS[0] && (qty === 3 || staff || credit === CREDITS[2]);
      const cut = await outcome(WAYS.find(([w]) => w === way)![1](s, qty));
      if (below) expect(cut).toMatchObject({ code: "ORDER_EDIT_BELOW_CREDIT" });
      else expect(cut).toBe("saved");
      const p: any = h.prisma;
      const where = { orderId: s.order.id, status: { not: "CANCELLED" } };
      const lines = await p.orderItem.findMany({ where });
      const a = lines.find((l: any) => l.productId === s.pA.id);
      expect(Number(a.qty)).toBe(below ? 10 : qty);
      const goods = lines.reduce((n: number, l: any) => n + Number(l.subtotal), 0);
      if (by === "DELIVERY") {
        await offRun(s);
        const done = await deliver(s);
        // delivered, but told, as on master: these drafts didn't follow, or the two of B are left to bill by hand
        if (partly && !below && !follows)
          return expect(done).toMatchObject({ code: "ORDER_INVOICES_NEED_REVIEW" });
        expect(done).toBe("saved");
        expect(await owed(s)).toEqual({ customer: goods, order: goods });
      } else if (partly && !led && !below && way.includes("list")) {
        // switch off, the list took the drafts' links: the pickup sends the office to the invoice, as on master
        return expect(await outcome(handOver(s, by))).toMatchObject({
          code: "ORDER_INVOICES_NEED_REVIEW",
        });
      } else expect(await handOver(s, by)).toBe(cents(goods * (by === "CHECK" ? 1.0825 : 1)));
      // nothing was cut and B is on two invoices now: beside a credit a later note is refused, as on master
      if (partly && below) expect(await anyNote(s)).toMatchObject({ reason: "SHARED_LINE" });
      else expect(await anyNote(s)).toBe("saved");
    },
    90_000,
  );
  // Ruling 12-25: a cut below what a credit memo took saves by every door, the draft follows, the memo stays the customer's.
  it("W-2667 approved to 8, a memo for 5 of A, then a driver cut to 4: saved, delivered at 46, the whole memo left", async () => {
    const s = await seed({ ...PARTS, led: true });
    await approveA(s, 8);
    const memo = await memoAfter(s, false);
    expect(await outcome(cutA("DRIVER")(s, 4))).toBe("saved");
    expect(await totals(s)).toEqual([26, 20]);
    expect(await anyNote(s)).toBe("saved");
    await offRun(s);
    expect(await deliver(s)).toBe("saved");
    expect(await owed(s)).toEqual({ customer: 46, order: 46 });
    const kept = await h.prisma.creditNote.findUniqueOrThrow({ where: { id: memo.id } });
    expect([kept.status, Number(kept.amount) - Number(kept.amountUsed)]).toEqual(["ISSUED", 25]);
  }, 90_000);
  it.each(
    ["the credited", "the other"].flatMap((which) =>
      (["a driver", "a buyer list", "an approval"] as const).flatMap((door) =>
        [false, true].map((led) => [which, door, led] as const),
      ),
    ),
  )(
    "W-2667 %s invoice was sent, %s cuts below the memo (switch %s): refused as on master, still sent",
    async (which, door, led) => {
      const s = await seed({ ...PARTS, led });
      await memoAfter(s, false);
      await onRoute(s);
      await h.prisma.invoice.update({
        where: { id: which === "the credited" ? s.invoice.id : s.sibling!.id },
        data: { status: "SENT", sentAt: new Date() },
      });
      const before = await everything(s);
      const cut =
        door === "a buyer list"
          ? listOf(s, 4, "CUSTOMER")
          : door === "an approval"
            ? approveA(s, 4)
            : cutA("DRIVER")(s, 4);
      expect(await outcome(cut)).toMatchObject({ code: "ORDER_EDIT_BELOW_CREDIT" });
      expect(await everything(s)).toEqual(before);
    },
    90_000,
  );
  it("W-2667 a driver's own cut to 8, a memo for 5 of A, then a buyer list to 4: saved, the pickup takes 46", async () => {
    const s = await seed({ ...PARTS, led: false });
    await onRoute(s);
    await cutA("DRIVER")(s, 8);
    await memoAfter(s, false);
    expect(await outcome(listOf(s, 4, "CUSTOMER"))).toBe("saved");
    expect(await totals(s)).toEqual([26, 20]);
    expect(await handOver(s)).toBe(46);
  }, 90_000);
  it.each(
    [false, true].flatMap((led) =>
      ["approval", "buyer list"].flatMap((way) =>
        ["pickup", "delivery"].map((end) => [way, led, end] as const),
      ),
    ),
  )(
    "W-2667 r18: a memo for 5 of A, then an %s cuts A from 10 to 7 (switch %s): saved, the %s bills 61",
    async (way, led, end) => {
      const s = await seed({ ...PARTS, led });
      await memoAfter(s, false);
      const cut = way === "approval" ? approveA(s, 7) : listOf(s, 7, "CUSTOMER");
      expect(await outcome(cut)).toBe("saved");
      expect(await totals(s)).toEqual([41, 20]);
      if (end === "pickup") expect(await handOver(s)).toBe(61);
      else {
        await offRun(s);
        expect(await deliver(s)).toBe("saved");
        expect(await owed(s)).toEqual({ customer: 61, order: 61 });
      }
    },
    90_000,
  );

  // Round 13.
  const BY = [false, true].flatMap((led) =>
    ["CASH", "CHECK"].map((by): [boolean, string] => [led, by]),
  );
  it.each(BY)(
    "W-2667 r13: an order of 60 saved before this release, drafts 50 and 20 (switch %s, %s): asks 60",
    async (led, by) => {
      const s = await seed({ partials: true, led });
      await cutBehind(s, 8);
      expect(await handOver(s, by)).toBe(60);
      expect(await totals(s)).toEqual([40, 20]);
    },
    90_000,
  );
  it.each(BY)(
    "W-2667 r13: two of B on no invoice, no edit (switch %s, %s): asks 78, bills 78",
    async (led, by) => {
      const s = await seed({ partials: true, led });
      await moreB(s);
      expect(await handOver(s, by)).toBe(78);
    },
    90_000,
  );
  it("W-2667 r13: one part draft and four of A on no invoice: asks for both", async () => {
    const s = await seed({ loose: "short" });
    expect(await handOver(s, "CHECK")).toBe(70);
  }, 90_000);
  it.each(BY)(
    "W-2667 r13: a fee typed on a draft is asked for (switch %s, %s)",
    async (led, by) => {
      const s = await seed({ partials: true, fee: "standard", led });
      await cutBehind(s, 8);
      expect(await handOver(s, by, 10)).toBe(70);
      expect(await totals(s)).toEqual([50, 20]);
    },
    90_000,
  );
  it("W-2667 r13: the order's delivery fee is asked for once, beside a credit too", async () => {
    const s = await seed({ partials: true });
    const p: any = h.prisma;
    await p.order.update({ where: { id: s.order.id }, data: { shippingFee: 7, total: 77 } });
    await p.invoice.update({
      where: { id: s.invoice.id },
      data: { shippingFee: 7, total: 57 },
    });
    await memoAfter(s, false);
    await officeSets(s, 6);
    expect(await handOver(s)).toBe(57);
  }, 90_000);
  const EITHER: Role[] = ["TENANT_ADMIN", "CUSTOMER"];
  it.each(EITHER.flatMap((role) => [false, true].map((led): [Role, boolean] => [role, led])))(
    "W-2667 r13: %s leaves C out, the buyer adds it again (switch %s): saved, no line struck off",
    async (role, led) => {
      const s = await seed({ ...PARTS, led });
      await without(s, role);
      expect(await (h.prisma as any).orderItem.count({ where: { orderId: s.order.id } })).toBe(2);
      expect(await outcome(listOf(s, 10, "CUSTOMER"))).toBe("saved");
      expect(await handOver(s)).toBe(76);
      expect(await anyNote(s)).toBe("saved");
    },
    90_000,
  );
  const productF = async (s: Seeded): Promise<string> => {
    const data = { name: "F", unit: "ea", pricePerUnit: 6, currentStock: 9, tenantId: s.tenantId };
    return (await (h.prisma as any).product.create({ data })).id;
  };
  /** One of C credited, on the first draft's row of it. */
  const memoOnC = async (s: Seeded) => {
    const p: any = h.prisma;
    const row = await p.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, productId: s.pC.id },
    });
    const { id: creditNoteId } = await memoAfter(s, false);
    await p.creditNoteItem.updateMany({
      where: { creditNoteId },
      data: { invoiceItemId: row.id, qty: 1, amount: 3 },
    });
    await p.creditNote.update({ where: { id: creditNoteId }, data: { amount: 3 } });
  };
  /** E 1×7 on draft 1 too. Returns the full list of B, E and what is named beside them. */
  const withE = async (s: Seeded) => {
    const p: any = h.prisma;
    const E = { productId: s.pE.id, qty: 1, unitPrice: 7 };
    const row = { ...E, tenantId: s.tenantId, subtotal: 7 };
    const line = await p.orderItem.create({
      data: { ...row, orderId: s.order.id, name: "E", invoicedQty: 1 },
    });
    await p.invoiceItem.create({
      data: {
        ...row,
        invoiceId: s.invoice.id,
        orderItemId: line.id,
        description: "E",
        position: 6,
      },
    });
    const more7 = { subtotal: { increment: 7 }, total: { increment: 7 } };
    await p.invoice.update({ where: { id: s.invoice.id }, data: more7 });
    await p.order.update({ where: { id: s.order.id }, data: more7 });
    return (role: Role, ...more: object[]) =>
      outcome(
        h.tenantCtx.run(s.tenantId, () =>
          h.orders.updateOrderItems(
            s.order.id,
            {
              replaceAll: true,
              items: [{ productId: s.pB.id, qty: 5, unitPrice: 4 }, E, ...more],
            } as any,
            s.principal(role),
          ),
        ),
      );
  };
  it.each(
    ["office", "approval"].flatMap((then) =>
      [false, true].map((led): [string, boolean] => [then, led]),
    ),
  )(
    "W-2667 r13: one C credited, C cancelled, A 12 by %s (switch %s): note, pickup, note all save",
    async (then, led) => {
      const s = await seed({ ...PARTS, led });
      await memoOnC(s);
      const off = itemsBy(s, [{ id: s.items[2].id, action: "CANCEL" }]);
      expect(await outcome(off)).toBe("saved");
      const raise = then === "office" ? officeSets(s, 12) : approveA(s, 12, "TENANT_ADMIN");
      expect(await outcome(raise)).toBe("saved");
      expect(await anyNote(s)).toBe("saved");
      expect(await handOver(s)).toBe(80);
      expect(await totals(s)).toEqual([60, 20]);
      expect(await anyNote(s)).toBe("saved");
      expect(await flagged(s)).toBe(false);
    },
    90_000,
  );
  it.each(
    ["A", "C"].flatMap((on) =>
      ["nothing", "C to 3", "C at $4", "F added"].flatMap((first) =>
        EITHER.flatMap((role) =>
          [false, true].map((led): [string, string, Role, boolean] => [on, first, role, led]),
        ),
      ),
    ),
  )(
    "W-2667 r16: %s credited after %s, a list by %s without A and C (switch %s): saved, A put back, all of it asked for",
    async (on, first, role, led) => {
      const s = await seed({ ...PARTS, led });
      const list = await withE(s);
      await taxed(s);
      const F = await productF(s);
      const [c] = [s.items[2].id];
      const FIRST: Record<string, object> = {
        "C to 3": { id: c, qty: 3 },
        "C at $4": { id: c, unitPrice: 4 },
        "F added": { productId: F, qty: 1, unitPrice: 6 },
      };
      if (FIRST[first]) expect(await outcome(itemsBy(s, [FIRST[first]]))).toBe("saved");
      await (on === "A" ? memoAfter(s, false) : memoOnC(s));
      expect(await list(role)).toBe("saved");
      expect(await anyNote(s)).toBe("saved");
      const again = { productId: s.pA.id, qty: 10, unitPrice: 5 };
      expect(await outcome(itemsBy(s, [again]))).toBe("saved");
      const { total } = await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
      expect(await handOver(s, "CHECK")).toBe(Number(total));
      expect(await anyNote(s)).toBe("saved");
    },
    90_000,
  );
  it.each(EITHER.flatMap((role) => [false, true].map((led): [Role, boolean] => [role, led])))(
    "W-2667 r16: the credit voided first, a list by %s without A and C (switch %s): the draft follows",
    async (role, led) => {
      const s = await seed({ ...PARTS, led });
      const list = await withE(s);
      await voidMemo(await memoAfter(s, false));
      expect(await list(role)).toBe("saved");
      expect(await totals(s)).toEqual([7, 20]);
      expect(await handOver(s)).toBe(27);
    },
    90_000,
  );
  it.each([false, true])(
    "W-2667 r14: delivered, two of B on no invoice, A credited, E typed on the invoice (switch %s): E stays",
    async (led) => {
      const s = await seed({ ...PARTS, led });
      await moreB(s);
      await (h.prisma as any).order.update({
        where: { id: s.order.id },
        data: { status: "DELIVERED", deliveredAt: new Date() },
      });
      const body = await bodyOf(s, {});
      body.items.push({ productId: s.pE.id, description: "E", qty: 1, unitPrice: 6 });
      expect(await outcome(save(s, body))).toBe("saved");
      await memoAfter(s, false);
      // switch off: as on master, a delivered order's note waits for the row that names no order line
      const note = await anyNote(s);
      if (led) expect(note).toBe("saved");
      else expect(note).toMatchObject({ code: "ORDER_INVOICES_NEED_REVIEW" });
      expect(await totals(s)).toEqual([62, 20]); // no draft is rewritten beside a row that names no order line
    },
    90_000,
  );
  const toStatus = (s: Seeded, status: string, more: object = {}) =>
    outcome(
      h.tenantCtx.run(s.tenantId, () =>
        (h.orders as any).changeStatus(
          s.order.id,
          { status, reason: "test", ...more },
          s.principal("TENANT_ADMIN"),
        ),
      ),
    );
  /** One of a product no order line has, typed at $6 on the first draft's own page. */
  const typeOne = async (s: Seeded) =>
    typed(s, { productId: await productF(s), description: "F", qty: 1, unitPrice: 6 });
  const typed = async (s: Seeded, row: object, id = s.invoice.id) => {
    const body = await bodyOf(s, {}, id);
    body.items.push(row);
    return outcome(save(s, body, s.principal(), id));
  };
  /** What the first draft bills, by name. */
  const billedOn = async (s: Seeded) => {
    const rows = await (h.prisma as any).invoiceItem.findMany({
      where: { invoiceId: s.invoice.id },
      orderBy: { description: "asc" },
    });
    return rows.map((r: any) => `${r.description} ${Number(r.qty)}: ${Number(r.subtotal)}`);
  };
  const CREDITED: Array<[string, (s: Seeded) => Promise<unknown>]> = [
    ["a live credit", (s) => memoAfter(s, false)],
    ["a voided credit", async (s) => voidMemo(await memoAfter(s, false))],
    ["a credit naming no line", (s) => memoAfter(s, true)],
  ];
  const REVIEW = "ORDER_INVOICES_NEED_REVIEW";
  /** How the invoice page came to open, the way back, and what a note, B to 5, a note and the pickup then answer. */
  const OPENED: Array<
    [
      string,
      (s: Seeded) => Promise<void>,
      (s: Seeded) => Promise<unknown>,
      { off: string[]; on: string[] }, // off: as on master; on: what was typed is on the order too (W-3234)
    ]
  > = [
    [
      "partly delivered, out again",
      async (s) => {
        const p: any = h.prisma;
        await p.order.update({ where: { id: s.order.id }, data: { status: "OUT_FOR_DELIVERY" } });
        const deliveries = [{ orderItemId: s.items[1].id, quantityDelivered: 6 }];
        expect(await toStatus(s, "PARTIALLY_DELIVERED", { deliveries })).toBe("saved");
      },
      (s) => toStatus(s, "OUT_FOR_DELIVERY"),
      {
        off: [REVIEW, "LINE_ALREADY_DELIVERED", REVIEW, REVIEW],
        on: ["saved", "LINE_ALREADY_DELIVERED", "saved", "saved"],
      },
    ],
    [
      "delivered, reopened",
      async (s) => expect(await deliver(s)).toBe("saved"),
      (s) => toStatus(s, "CONFIRMED"),
      {
        off: [REVIEW, "LINE_ALREADY_DELIVERED", REVIEW, "saved"], // as on master: two of B went on a third draft
        on: [REVIEW, "LINE_ALREADY_DELIVERED", REVIEW, "saved"],
      },
    ],
    [
      "delivered without quantities, reopened",
      async (s) =>
        void (await (h.prisma as any).order.update({
          where: { id: s.order.id },
          data: { status: "DELIVERED", deliveredAt: new Date() },
        })),
      (s) => toStatus(s, "CONFIRMED"),
      {
        off: ["saved", "saved", "saved", REVIEW],
        on: ["saved", "saved", "saved", "saved"],
      },
    ],
  ];
  it.each(
    OPENED.flatMap((opened) =>
      CREDITED.flatMap((credited) =>
        [false, true].map((led): [string, string, boolean, typeof opened, typeof credited] => [
          opened[0],
          credited[0],
          led,
          opened,
          credited,
        ]),
      ),
    ),
  )(
    "W-2667 r15: %s, %s (switch %s): what staff typed stays through a note, B to 5 and the pickup",
    async (_w, _m, led, [, open, back, want], [, credit]) => {
      const s = await seed({ ...PARTS, led });
      await moreB(s);
      await open(s);
      expect(await typeOne(s)).toBe("saved");
      await credit(s);
      expect(await back(s)).toBe("saved");
      const says = async (...tries: Array<() => Promise<unknown>>) => {
        for (const go of tries) {
          // eslint-disable-next-line no-await-in-loop
          const answer: any = await go();
          // eslint-disable-next-line no-await-in-loop
          expect(await billedOn(s)).toEqual(["A 10: 50", "C 2: 6", "F 1: 6"]);
          answers.push(answer.code ?? answer);
        }
      };
      const answers: unknown[] = [];
      const bTo5 = () => outcome(itemsBy(s, [{ id: s.items[1].id, qty: 5 }]));
      const done = () => outcome(handOver(s));
      await says(
        () => anyNote(s),
        bTo5,
        () => anyNote(s),
        done,
      );
      expect(answers).toEqual(led ? want.on : want.off);
      const bills = (await totals(s)).reduce((n: number, t: number) => n + t, 0);
      const { total } = await (h.prisma as any).order.findUnique({ where: { id: s.order.id } });
      if (led) expect(bills).toBe(Number(total));
    },
    90_000,
  );
  const TYPED: Array<[string, (s: Seeded) => Promise<unknown>, string]> = [
    ["F", (s) => typeOne(s), "F 1: 6"],
    [
      "C, billed there already,",
      (s) => typed(s, { productId: s.pC.id, description: "C", qty: 2, unitPrice: 3 }),
      "C 2: 6",
    ],
  ];
  const WHEN = ["at once", "an hour later"];
  /** Staff open the page an hour after the last save. */
  const hourLater = async (s: Seeded) => {
    const p: any = h.prisma;
    const id = s.order.id;
    await p.$executeRaw`UPDATE "OrderRevision" SET "createdAt" = "createdAt" - interval '1 hour' WHERE "orderId" = ${id}`;
    await p.$executeRaw`UPDATE "OrderItem" SET "createdAt" = "createdAt" - interval '1 hour' WHERE "orderId" = ${id}`;
    await p.$executeRaw`UPDATE "Invoice" SET "createdAt" = "createdAt" - interval '1 hour' WHERE "orderId" = ${id}`;
    await p.$executeRaw`UPDATE "InvoiceItem" SET "createdAt" = "createdAt" - interval '1 hour', "updatedAt" = "updatedAt" - interval '1 hour' WHERE "invoiceId" IN (SELECT "id" FROM "Invoice" WHERE "orderId" = ${id})`;
  };
  it.each(
    ["REFUSED", "DELIVERED"].flatMap((status) =>
      WHEN.flatMap((when) =>
        TYPED.map((t): [string, string, string, (typeof TYPED)[number]] => [t[0], when, status, t]),
      ),
    ),
  )(
    "W-2667 r15: %s typed %s on a %s order, reopened, a list of B and A: it stays, the pickup names it",
    async (_n, when, status, [, type, bill]) => {
      const s = await seed(PARTS);
      await moreB(s); // so the order takes no line from what is typed
      expect(await anyNote(s)).toBe("saved");
      // no delivered quantities; closing a stop leaves the refused one with a delivery of none
      const { tenantId } = s;
      const p: any = h.prisma;
      await p.order.update({ where: { id: s.order.id }, data: { status } });
      if (status === "REFUSED")
        await p.deliveryMutation.create({
          data: { tenantId, orderId: s.order.id, type: "REFUSED", quantityDelivered: 0 },
        });
      if (when !== WHEN[0]) await hourLater(s);
      expect(await type(s)).toBe("saved");
      await memoAfter(s, false);
      expect(await toStatus(s, "CONFIRMED")).toBe("saved");
      const list = [
        { productId: s.pB.id, qty: 7, unitPrice: 4 },
        { productId: s.pA.id, qty: 10, unitPrice: 5 },
      ];
      expect(await outcome(fullList(s, list))).toBe("saved");
      expect(await anyNote(s)).toBe("saved");
      await offRun(s);
      expect(await outcome(pickup(s))).toMatchObject({
        code: "ORDER_INVOICES_NEED_REVIEW",
        message: expect.stringMatching(/^Check .* on invoice INV-\S+\. The invoice doesn't match/),
      });
      expect(await billedOn(s)).toEqual(expect.arrayContaining(["A 10: 50", bill]));
    },
    90_000,
  );
  /** E on the order too, delivered, B cut on its draft, a row typed on the first draft, then the stop undone. */
  const typedThenUndone = async (s: Seeded, when: string, credited: boolean, more: object = {}) => {
    const p: any = h.prisma;
    await withE(s);
    const delivered = { status: "DELIVERED", deliveredAt: new Date() };
    await p.order.update({ where: { id: s.order.id }, data: delivered });
    const other = s.sibling!.id;
    const cut = save(s, await bodyOf(s, { b: { qty: 3 } }, other), s.principal(), other);
    expect(await outcome(cut)).toBe("saved");
    expect(await anyNote(s)).toBe("saved");
    if (when !== WHEN[0]) await hourLater(s);
    const row = { productId: s.pE.id, description: "E", qty: 1, unitPrice: 7, ...more };
    expect(await typed(s, row)).toBe("saved"); // E: beside the row of the E the order has
    const where = { invoiceId: s.invoice.id, productId: row.productId, orderItemId: null };
    const { id } = await p.invoiceItem.findFirstOrThrow({ where });
    if (credited) await memoAfter(s, false);
    expect(await toStatus(s, "CONFIRMED")).toBe("saved");
    // an undone stop takes the delivered counts back
    await p.orderItem.updateMany({ where: { orderId: s.order.id }, data: { deliveredQty: 0 } });
    return id as string;
  };
  const rowNow = async (id: string) => {
    const row = await (h.prisma as any).invoiceItem.findUnique({ where: { id } });
    return row && [Number(row.qty), Number(row.subtotal), row.orderItemId];
  };
  const ABC = (s: Seeded) => [
    { productId: s.pA.id, qty: 10, unitPrice: 5 },
    { productId: s.pB.id, qty: 5, unitPrice: 4 },
    { productId: s.pC.id, qty: 2, unitPrice: 3 },
  ];
  it.each(
    WHEN.flatMap((when) =>
      ["nothing", "a note", "a staff list without E", "a buyer list without E"].flatMap((then) =>
        [false, true].flatMap((credited) =>
          [false, true].map((led): [string, string, boolean, boolean] => [
            when,
            then,
            credited,
            led,
          ]),
        ),
      ),
    ),
  )(
    "W-2667 r16: delivered, B cut, a second E typed %s, reopened, %s, pickup (A credited %s, switch %s): it stays",
    async (when, then, credited, led) => {
      const s = await seed({ ...PARTS, led });
      const id = await typedThenUndone(s, when, credited);
      if (then === "a note") await anyNote(s);
      if (then.endsWith("without E")) {
        const role = then.startsWith("a staff") ? "TENANT_ADMIN" : "CUSTOMER";
        expect(await outcome(fullList(s, ABC(s), {}, role))).toBe("saved");
      }
      expect(await anyNote(s)).toBe("saved");
      await offRun(s);
      await outcome(pickup(s));
      expect(await rowNow(id)).toEqual([1, 7, null]);
    },
    90_000,
  );
  // F is typed with the switch off only: with it on, the save links a product the order lacks
  it.each(
    EITHER.flatMap((role): Array<[string, Role, boolean]> => [
      ["E", role, false],
      ["E", role, true],
      ["F", role, false],
    ]),
  )(
    "W-2667 r16: %s typed on a draft a credit holds, a list by %s with every product (switch %s): saved, it stays (false: no row is linked again, as on master)",
    async (what, role, led) => {
      const s = await seed({ ...PARTS, led });
      const F = { productId: await productF(s), description: "F" };
      const id = await typedThenUndone(s, WHEN[0], true, what === "F" ? F : {});
      const all = [...ABC(s), { productId: s.pE.id, qty: 1, unitPrice: 7 }];
      expect(await outcome(fullList(s, all, {}, role))).toBe("saved");
      expect(await anyNote(s)).toBe("saved");
      await offRun(s);
      expect(await outcome(pickup(s))).toMatchObject({ code: "ORDER_INVOICES_NEED_REVIEW" }); // as on master
      // W-2846, switch on: E's typed row is the one row for the order line the list added: it takes the link
      const where = { orderId: s.order.id, productId: s.pE.id };
      const own = led && what === "E" && (await h.prisma.orderItem.findFirstOrThrow({ where })).id;
      expect(await rowNow(id)).toEqual([1, 7, own || null]);
      const loose = { invoice: { orderId: s.order.id }, orderItemId: null };
      expect(await (h.prisma as any).invoiceItem.count({ where: loose })).toBe(led ? 0 : 5); // off: no row is linked again, as on master
    },
    90_000,
  );
  /** E 1×7 as the third draft's only goods, with F 1×6 beside it, or a typed fee of 10. */
  const thirdDraft = async (s: Seeded, beside: string) => {
    const p: any = h.prisma;
    await withE(s);
    const {
      id: _id,
      items: _items,
      createdAt: _at,
      ...first
    } = await p.invoice.findUniqueOrThrow({
      where: { id: s.invoice.id },
      include: { items: true },
    });
    const last = await p.invoice.create({
      data: { ...first, invoiceNumber: `${first.invoiceNumber}-R2`, subtotal: 7, total: 7 },
    });
    const own = { invoiceId: s.invoice.id, productId: s.pE.id };
    await p.invoiceItem.updateMany({ where: own, data: { invoiceId: last.id } });
    const less7 = { subtotal: { decrement: 7 }, total: { decrement: 7 } };
    await p.invoice.update({ where: { id: s.invoice.id }, data: less7 });
    const base = { tenantId: s.tenantId, invoiceId: last.id, qty: 1 };
    if (beside === "a fee") {
      const fee = { ...base, description: "Delivery fee", unitPrice: 10, subtotal: 10 };
      await p.invoiceItem.create({ data: fee });
      const more10 = { subtotal: { increment: 10 }, total: { increment: 10 } };
      await p.invoice.update({ where: { id: last.id }, data: more10 });
    }
    if (beside !== "F") return [];
    const F = { productId: await productF(s), qty: 1, unitPrice: 6 };
    const row = { ...F, tenantId: s.tenantId, subtotal: 6 };
    const line = await p.orderItem.create({
      data: { ...row, orderId: s.order.id, name: "F", invoicedQty: 1 },
    });
    await p.invoiceItem.create({
      data: { ...row, invoiceId: last.id, orderItemId: line.id, description: "F" },
    });
    const more6 = { subtotal: { increment: 6 }, total: { increment: 6 } };
    await p.invoice.update({ where: { id: last.id }, data: more6 });
    await p.order.update({ where: { id: s.order.id }, data: more6 });
    return [F];
  };
  it.each(
    ["nothing", "F", "a fee"].flatMap((beside) =>
      [false, true].flatMap((credited) =>
        EITHER.flatMap((role) =>
          [false, true].map((led): [string, boolean, Role, boolean] => [
            beside,
            credited,
            role,
            led,
          ]),
        ),
      ),
    ),
  )(
    "W-2667 r16: a third draft with E and %s (A credited %s), a list by %s without E (switch %s): it keeps only what else is on it",
    async (beside, credited, role, led) => {
      const s = await seed({ ...PARTS, led });
      const more = await thirdDraft(s, beside);
      if (credited) await memoAfter(s, false);
      const left = beside === "F" ? 6 : beside === "a fee" ? 10 : 0;
      expect(await outcome(fullList(s, [...ABC(s), ...more], {}, role))).toBe("saved");
      expect(await totals(s)).toEqual([56, 20, left]);
      expect(await anyNote(s)).toBe("saved");
      expect(await handOver(s, "CASH", beside === "a fee" ? 10 : 0)).toBe(76 + left);
    },
    90_000,
  );

  /** Credit memos on A's row of the older draft: how many pieces, for how much each time. */
  const memosOnA = async (s: Seeded, memos: Array<[number, number]>, status = "ISSUED") => {
    const p: any = h.prisma;
    const row = await p.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, productId: s.pA.id },
    });
    for (const [n, [qty, amount]] of memos.entries())
      await p.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.invoice.customerId,
          invoiceId: s.invoice.id,
          creditNoteNumber: `CN-W2667-${n}-${s.invoice.id.slice(0, 8)}`,
          amount,
          status,
          items: { create: [{ tenantId: s.tenantId, invoiceItemId: row.id, qty, amount }] },
        },
      });
  };
  const ROW_MEMOS: Array<[string, Array<[number, number]>, string?]> = [
    ["no memo", []],
    ["a memo for 1 piece", [[1, 5]]],
    ["a memo larger than the row", [[10, 60]]],
    [
      "two memos",
      [
        [1, 5],
        [1, 5],
      ],
    ],
    ["a void memo", [[1, 5]], "VOID"],
  ];
  const mergeA = (s: Seeded, ...qtys: number[]) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        {
          replaceAll: true,
          items: [
            ...qtys.map((qty) => ({ productId: s.pA.id, qty, unitPrice: 5 })),
            { productId: s.pC.id, qty: 2, unitPrice: 3 },
            { productId: s.pB.id, qty: 5, unitPrice: 4 },
          ],
        } as any,
        s.principal(),
        { isCreateMerge: true } as any,
      ),
    );
  /** The pickup stops, names A, and nothing is charged or sent. */
  const pickupStopsAtA = async (s: Seeded) => {
    await offRun(s);
    const before = await everything(s);
    await expect(pickup(s, await windowAsks(s))).rejects.toMatchObject({
      response: {
        code: "ORDER_INVOICES_NEED_REVIEW",
        message: expect.stringMatching(/^Check ("A"|"A", "C"|"C", "A") on invoice/),
      },
    });
    expect(await everything(s)).toEqual(before);
  };

  it.each(
    ROW_MEMOS.flatMap(([name, memos, status]) =>
      [false, true].flatMap((led) =>
        [false, true].map(
          (first): [string, string, boolean, Array<[number, number]>, string | undefined] => [
            name,
            first ? "before" : "after",
            led,
            memos,
            status,
          ],
        ),
      ),
    ),
  )(
    "W-2667 r18: an order merged in brings A on a second line, %s %s it (switch %s): the pickup asks for all of it",
    async (_name, when, led, memos, status) => {
      const s = await seed({ ...PARTS, led });
      if (when === "before") await memosOnA(s, memos, status);
      await mergeA(s, 10, 3);
      if (when === "after") await memosOnA(s, memos, status);
      expect(await handOver(s)).toBe(91);
    },
    90_000,
  );
  it.each(ROW_MEMOS.flatMap(([n, m, st]) => [false, true].map((led) => [n, led, m, st] as const)))(
    "W-2667 r18: A merged in on two other lines, or its link lost long ago, %s (switch %s): the pickup stops and names A",
    async (_name, led, memos, status) => {
      const split = await seed({ ...PARTS, led });
      await memosOnA(split, memos, status);
      await mergeA(split, 6, 4);
      await pickupStopsAtA(split);
      const old = await seed({ ...PARTS, led });
      await memosOnA(old, memos, status);
      await (h.prisma as any).invoiceItem.updateMany({
        where: { invoiceId: old.invoice.id, productId: old.pA.id },
        data: { orderItemId: null },
      });
      await pickupStopsAtA(old);
      const cut = await outcome(officeSets(old, 8));
      if (memos.length && status !== "VOID")
        expect(cut).toMatchObject({ code: "ORDER_EDIT_BELOW_CREDIT" }); // staff, as on master
      else expect(cut).toBe("saved");
      await pickupStopsAtA(old);
    },
    180_000,
  );
  it.each([false, true])(
    "W-2667 r18: every link of a draft lost long ago, a memo on A, then a plain note (switch %s): each product is billed once",
    async (led) => {
      const s = await seed({ ...PARTS, led });
      await memosOnA(s, [[1, 5]]);
      await (h.prisma as any).invoiceItem.updateMany({
        where: { invoiceId: s.invoice.id },
        data: { orderItemId: null },
      });
      expect(await anyNote(s)).toBe("saved");
      expect(await totals(s)).toEqual([56, 20]);
      if (led) expect(await handOver(s)).toBe(76);
      else await pickupStopsAtA(s);
    },
    90_000,
  );

  // "Update from order" pressed on one draft leaves alone the order lines that draft doesn't bill.
  const orderNow = async (s: Seeded) => {
    const o: any = await (h.prisma as any).order.findUniqueOrThrow({
      where: { id: s.order.id },
      include: { lineItems: { where: { status: { not: "CANCELLED" } } } },
    });
    const qty = (id: string) => Number(o.lineItems.find((l: any) => l.productId === id)?.qty ?? 0);
    return [Number(o.total), qty(s.pA.id), qty(s.pB.id), qty(s.pE.id)];
  };
  const updateFromOrder = (s: Seeded, id: string, onDiffers = "USE_ORDER") => {
    const svc = new UpdateFromOrderService(h.prisma, h.invoicesService);
    return h.tenantCtx.run(s.tenantId, async () => {
      const { rows } = await svc.preview(id);
      const keep = rows.filter((r) => r.allowed.length);
      const choices = Object.fromEntries(
        keep.map((r) => [r.key, r.kind === "UNPAIRED" ? "KEEP_AS_EXTRA" : onDiffers]),
      ) as Record<string, UpdateFromOrderChoice>;
      const p = await svc.preview(id, choices);
      const done = await svc.apply(
        id,
        {
          choices,
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: p.newInvoiceTotal!,
          expectedOrderTotal: p.orderTotalAfter!,
        },
        s.users.TENANT_ADMIN,
      );
      expect(done.orderTotal).toBe(p.orderTotalAfter);
      return [p.orderTotalNow, p.orderTotalAfter];
    });
  };
  it.each(
    ["office", "driver", "buyer list"].flatMap((door) =>
      [false, true].flatMap((memo) => [false, true].map((led) => [door, memo, led] as const)),
    ),
  )(
    "W-2667 r18: B to 7, A cut by the %s (credit memo %s, switch %s), delivered, Update from order on the other draft: both send, as on master",
    async (door, memo, led) => {
      const s = await seed({ ...PARTS, led });
      await moreB(s); // two of B on no invoice: the drafts can't follow the cut
      if (door === "driver") await onRoute(s);
      const { id } = await lineOf(s, s.pA.id);
      const role = door === "driver" ? "DRIVER" : "TENANT_ADMIN";
      const cut = () =>
        door === "buyer list" ? listOf(s, 7, "CUSTOMER") : itemsBy(s, [{ id, qty: 7 }], role);
      expect(await outcome(cut())).toBe("saved");
      if (memo) await memoAfter(s, false);
      await offRun(s);
      await deliver(s);
      await updateFromOrder(s, s.sibling!.id);
      for (const invoiceId of [s.sibling!.id, s.invoice.id])
        await h.tenantCtx.run(s.tenantId, () =>
          (h.invoicesService as any).send(invoiceId, { principal: s.principal() }),
        );
      const { customer, order } = await owed(s);
      expect(customer).toBe(order);
    },
    90_000,
  );

  // The only product of one draft is taken off: that draft stays, empty at 0.00.
  const strike = async (s: Seeded, role?: Role) =>
    itemsBy(s, [{ id: (await lineOf(s, s.pB.id)).id, action: "CANCEL" }], role);
  const approveB = async (s: Seeded) => {
    const order = await onRoute(s);
    const { id: orderItemId } = await lineOf(s, s.pB.id);
    const cr = await (h.prisma as any).changeRequest.create({
      data: {
        tenantId: s.tenantId,
        orderId: order.id,
        orderItemId,
        type: "REMOVE_ITEM",
        payload: { orderItemId },
      },
    });
    return h.tenantCtx.run(s.tenantId, () =>
      h.orders.approveChangeRequestAtStop(cr.id, s.principal()),
    );
  };
  const TAKE_OFF_B: Array<[string, (s: Seeded) => Promise<unknown>]> = [
    ["the office", (s) => strike(s)],
    ["the buyer", (s) => strike(s, "CUSTOMER")],
    ["the driver", async (s) => (await onRoute(s), strike(s, "DRIVER"))],
    ["an approved request", (s) => approveB(s)],
    ["a list", async (s) => fullList(s, [{ productId: s.pA.id, qty: 10, unitPrice: 5 }])],
  ];
  const partB = async (s: Seeded) => {
    const i: any = await h.prisma.invoice.findUniqueOrThrow({
      where: { id: s.sibling!.id },
      include: { items: true },
    });
    return [i.invoiceNumber, i.status, Number(i.total), i.items.length];
  };
  it.each(
    TAKE_OFF_B.flatMap(([who, off]) =>
      [false, true].flatMap((led) =>
        [true, false].map((merged) => [who, led, merged, off] as const),
      ),
    ),
  )(
    "W-2667 r18: %s takes off a draft's only product (switch %s, merged before %s): it stays at 0.00, the pickup asks the rest",
    async (_who, led, merged, off) => {
      const s = await seed({ partials: true, led });
      const [number] = await partB(s);
      if (merged) await listBack(s, "order merged in");
      expect(await outcome(off(s))).toBe("saved");
      expect(await partB(s)).toEqual([number, "DRAFT", 0, 0]);
      expect([await totals(s), await flagged(s)]).toEqual([[50, 0], false]);
      expect(await updateFromOrder(s, s.invoice.id)).toEqual([50, 50]);
      expect(await orderNow(s)).toEqual([50, 10, 0, 0]);
      expect(await handOver(s)).toBe(50);
    },
    90_000,
  );
  it.each([false, true])(
    "W-2667 r18: the product taken off is put back (switch %s): the pickup asks for all of it",
    async (led) => {
      const s = await seed({ partials: true, led });
      await listBack(s, "order merged in");
      await TAKE_OFF_B[0][1](s);
      await fullList(s, [
        { productId: s.pA.id, qty: 10, unitPrice: 5 },
        { productId: s.pB.id, qty: 5, unitPrice: 4 },
      ]);
      expect(await handOver(s)).toBe(70);
    },
    90_000,
  );
  it.each(TAKE_OFF_B.flatMap(([who, off]) => [false, true].map((led) => [who, led, off] as const)))(
    "W-2667 r18: %s takes off the only product of a draft (switch %s): saved beside a credit memo, refused beside a payment",
    async (who, led, off) => {
      const p: any = h.prisma;
      for (const what of ["memo", "payment"]) {
        const s = await seed({ partials: true, led });
        await listBack(s, "order merged in");
        const own = { tenantId: s.tenantId, invoiceId: s.sibling!.id };
        if (what === "memo") {
          const row = await p.invoiceItem.findFirstOrThrow({ where: own });
          await p.creditNote.create({
            data: {
              ...own,
              customerId: s.invoice.customerId,
              creditNoteNumber: `CN-W2667-${s.invoice.id.slice(0, 8)}`,
              amount: 4,
              status: "ISSUED",
              items: {
                create: [{ tenantId: s.tenantId, invoiceItemId: row.id, qty: 1, amount: 4 }],
              },
            },
          });
        } else {
          await p.invoicePayment.create({
            data: { ...own, amount: 5, method: "CASH", status: "PAID", paidAt: new Date() },
          });
        }
        if (what === "memo") {
          expect(await outcome(off(s))).toBe("saved");
          expect(await totals(s)).toEqual([50, 0]);
          expect(await handOver(s)).toBe(50);
          continue;
        }
        const before = await everything(s);
        await expect(off(s)).rejects.toMatchObject({
          response: { code: "ORDER_EDIT_INVOICE_HAS_PAYMENTS" },
        });
        expect(await everything(s)).toEqual(before);
      }
    },
    90_000,
  );

  it("W-2667 Update from order that takes off a draft's only product: the preview says what the save does", async () => {
    (h.orders as any).fromOrder = new UpdateFromOrderService(h.prisma, h.invoicesService);
    const s = await seed({ partials: true });
    const before = await everything(s);
    const ask = (choices: Record<string, string>, more: object = { dryRun: true }): Promise<any> =>
      h.tenantCtx
        .run(s.tenantId, () =>
          h.orders.updateOrderItems(
            s.order.id,
            {
              replaceAll: false,
              items: [
                { id: s.items[1].id, action: "CANCEL" },
                { productId: s.pC.id, qty: 1, unitPrice: 3 },
              ],
              invoiceUpdate: { invoiceId: s.sibling!.id, choices, ...more },
            },
            s.principal(),
          ),
        )
        .catch((e: any) => e.result ?? Promise.reject(e));
    // The sheet asks once, answers each row that wants an answer, then asks again.
    const first = await ask({});
    const choices = Object.fromEntries(
      first.invoicePreview.rows
        .filter((r: any) => r.allowed.length)
        .map((r: any) => [r.key, r.allowed.includes("REMOVE") ? "REMOVE" : r.allowed[0]]),
    ) as Record<string, string>;
    const preview = await ask(choices);
    expect(preview.wouldRefuse).toBeNull();
    expect(await everything(s)).toEqual(before);
    const p = preview.invoicePreview;
    await ask(choices, {
      expectedUpdatedAt: p.updatedAt,
      expectedNewTotal: p.newInvoiceTotal,
      expectedOrderTotal: p.orderTotalAfter,
    });
    expect([(await orderNow(s))[0], (await totals(s))[1]]).toEqual([
      p.orderTotalAfter,
      p.newInvoiceTotal,
    ]);
    expect(await handOver(s)).toBe(53);
  }, 90_000);

  // A discount is more than the goods a cut leaves on its draft: the cut saves, the discount fits what is left and the other draft takes the rest (W-3086).
  const TWO = [
    { id: "A", qty: 10, unitPrice: 5 },
    { id: "B", qty: 5, unitPrice: 4 },
  ];
  const listWith = (s: Seeded, a: number, role?: Role) =>
    fullList(
      s,
      TWO.map(({ id, qty, unitPrice }) =>
        id === "A"
          ? { productId: s.pA.id, qty: a, unitPrice }
          : { productId: s.pB.id, qty, unitPrice },
      ),
      {},
      role,
    );
  /** Typed on the draft's own page after the delivery, which is then undone; or the order's own discount. */
  const discountOn = async (s: Seeded, how: string, id: string, discount: number) => {
    const p: any = h.prisma;
    if (how === "the order's") {
      const less = { total: { decrement: discount } };
      await p.order.update({
        where: { id: s.order.id },
        data: { discountAmount: discount, ...less },
      });
      await p.invoice.update({ where: { id }, data: { discount, ...less } });
      return;
    }
    await offRun(s);
    expect(await deliver(s)).toBe("saved");
    const body = { ...(await bodyOf(s, {}, id)), discount };
    expect(await outcome(save(s, body, s.principal(), id))).toBe("saved");
    expect(await toStatus(s, "CONFIRMED")).toBe("saved");
    const where = { orderId: s.order.id };
    await p.orderItem.updateMany({ where, data: { deliveredQty: 0 } });
  };
  /**
   * Nothing to review: a plain save goes through and the pickup asks, bills and records this. `typed`: a discount typed on
   * a draft, which the order's own total leaves out until it is worked out again, as on master.
   */
  const goesOut = async (s: Seeded, asked: number, typed = 0) => {
    expect([await outcome(anyNote(s) as never), await flagged(s)]).toEqual(["saved", false]);
    expect(await handOver(s, "CASH", 0 - typed)).toBe(asked);
  };

  it.each(
    TAKE_OFF_B.flatMap(([who, off]) =>
      ["its own", "the order's"].flatMap((how) =>
        [false, true].map((listed) => [who, how, listed, off] as const),
      ),
    ),
  )(
    "W-2667 r19: %s takes off the only product of a draft with a discount (%s, a list saved before %s)",
    async (_who, how, listed, off) => {
      const s = await seed({ partials: true });
      const b = s.sibling!.id;
      await discountOn(s, how, b, 3);
      if (listed) expect(await outcome(listWith(s, 10))).toBe("saved");
      expect(await outcome(off(s))).toBe("saved");
      expect(await totals(s)).toEqual([47, 0]);
      await goesOut(s, 47, how === "its own" ? 3 : 0);
    },
    90_000,
  );

  const CUT_TO_ONE: Array<[string, (s: Seeded) => Promise<unknown>]> = [
    ["the office", async (s) => itemsBy(s, [{ id: (await lineOf(s, s.pA.id)).id, qty: 1 }])],
    [
      "the driver",
      async (s) => {
        await onRoute(s);
        return itemsBy(s, [{ id: (await lineOf(s, s.pA.id)).id, qty: 1 }], "DRIVER");
      },
    ],
    [
      "an approved request",
      async (s) => {
        s.items[0].id = (await lineOf(s, s.pA.id)).id;
        return approveA(s, 1, "TENANT_ADMIN");
      },
    ],
    ["a staff list", (s) => listWith(s, 1)],
    ["a buyer list", (s) => listWith(s, 1, "CUSTOMER")],
  ];
  it.each(
    CUT_TO_ONE.flatMap(([who, cut]) => [false, true].map((listed) => [who, listed, cut] as const)),
  )(
    "W-2667 r19: %s cuts a draft below its discount (a list saved before %s): saved, nothing goes below 0.00",
    async (_who, listed, cut) => {
      const s = await seed({ partials: true });
      await discountOn(s, "its own", s.invoice.id, 30);
      if (listed) expect(await outcome(listWith(s, 10))).toBe("saved");
      expect(await outcome(cut(s))).toBe("saved");
      expect(await totals(s)).toEqual([0, 0]);
      await goesOut(s, 0, 25);
    },
    90_000,
  );

  it.each(TAKE_OFF_B)(
    "W-2667 r19: %s takes it off, then the delivery and Send go through",
    async (_who, off) => {
      const s = await seed({ partials: true });
      await discountOn(s, "the order's", s.sibling!.id, 3);
      expect(await outcome(off(s))).toBe("saved");
      await offRun(s);
      expect(await deliver(s)).toBe("saved");
      const send = h.tenantCtx.run(s.tenantId, () =>
        h.invoicesService.send(s.invoice.id, { principal: s.principal() as never } as never),
      );
      expect(await outcome(send)).toBe("saved");
      expect(await totals(s)).toEqual([47, 0]);
    },
    90_000,
  );

  /** B struck off before W-2646 (#5864): the line is cancelled, the draft keeps its row. */
  const oldB = async (s: Seeded) => {
    const p: any = h.prisma;
    const { id } = await lineOf(s, s.pB.id);
    await p.orderItem.update({ where: { id }, data: { status: "CANCELLED", invoicedQty: 0 } });
    const less = { subtotal: { decrement: 20 }, total: { decrement: 20 } };
    await p.order.update({ where: { id: s.order.id }, data: less });
  };
  it.each(["its own", "the order's"])(
    "W-2667 r20: a draft's only product taken off before W-2646 (discount: %s), E added later: the delivery bills E and asks for a review",
    async (how) => {
      const s = await seed({ partials: true });
      await discountOn(s, how, s.sibling!.id, 3);
      await oldB(s);
      expect(await outcome(itemsBy(s, [{ productId: s.pE.id, qty: 2, unitPrice: 7 }]))).toBe(
        "saved",
      );
      expect(await totals(s)).toEqual([50, 17]);
      await offRun(s);
      expect(await deliver(s)).toMatchObject({ code: REVIEW });
      expect((await totals(s)).sort()).toEqual([14, 17, 50]); // B's old draft still holds the 3.00
    },
    90_000,
  );

  it("W-2667 r20: the same taken off today: the other draft takes E and the 3.00, and the delivery goes through", async () => {
    const s = await seed({ partials: true });
    await discountOn(s, "the order's", s.sibling!.id, 3);
    await strike(s);
    expect(await outcome(itemsBy(s, [{ productId: s.pE.id, qty: 2, unitPrice: 7 }]))).toBe("saved");
    expect(await totals(s)).toEqual([61, 0]);
    await offRun(s);
    expect([await deliver(s), await totals(s)]).toEqual(["saved", [61, 0]]);
  }, 90_000);

  it("W-2667 r19: with the switch on, an approval that empties a draft with a discount saves", async () => {
    const s = await seed({ partials: true, led: true });
    await discountOn(s, "its own", s.sibling!.id, 3);
    expect(await outcome(approveB(s))).toBe("saved"); // 409 ORDER_EDIT_EMPTIES_ONE_INVOICE
    expect(await totals(s)).toEqual([47, 0]);
    await goesOut(s, 47, 3);
  }, 90_000);

  it.each(["OPERATOR", "CUSTOMER"] as Role[])(
    "W-2667 r19: with the switch on, a %s list below a draft's discount saves, and nothing goes below 0.00",
    async (role) => {
      const s = await seed({ partials: true, led: true });
      await discountOn(s, "its own", s.invoice.id, 30);
      expect(await outcome(listWith(s, 1, role))).toBe("saved");
      expect(await totals(s)).toEqual([0, 0]);
      await goesOut(s, 0, 25);
    },
    90_000,
  );

  it("W-2667 r19: with the order's own discount, voiding both drafts bills exactly the order", async () => {
    const s = await seed({ partials: true });
    await discountOn(s, "the order's", s.sibling!.id, 3);
    await strike(s);
    await offRun(s);
    for (const id of [s.sibling!.id, s.invoice.id]) await voidPart(s, id);
    expect(await pickup(s, 47)).toMatchObject({ total: 47, balanceDue: 0 });
    expect(await owed(s)).toEqual({ customer: 0, order: 0 });
  }, 90_000);

  it.each(["its own", "the order's"])(
    "W-3086: B taken off before W-2646, then A 10 to 12 (discount: %s): the delivery bills A and still asks for a review",
    async (how) => {
      const s = await seed({ partials: true });
      await discountOn(s, how, s.sibling!.id, 3);
      await oldB(s);
      expect(await outcome(itemsBy(s, [{ id: (await lineOf(s, s.pA.id)).id, qty: 12 }]))).toBe(
        "saved",
      );
      await offRun(s);
      expect([await deliver(s), await totals(s)]).toEqual([
        expect.objectContaining({ code: REVIEW }),
        [50, 10, 17],
      ]);
    },
    90_000,
  );

  const sendOf = (s: Seeded, id: string) =>
    outcome(
      h.tenantCtx.run(s.tenantId, () =>
        h.invoicesService.send(id, { principal: s.principal() as never } as never),
      ),
    );
  it.each(["its own", "the order's"])(
    "W-3086: a full list takes B off (discount: %s), E added later: the delivery bills E and the invoice goes out",
    async (how) => {
      const s = await seed({ partials: true });
      await discountOn(s, how, s.sibling!.id, 3);
      await fullList(s, [{ productId: s.pA.id, qty: 10, unitPrice: 5 }]);
      expect(await totals(s)).toEqual([47, 0]);
      expect(await outcome(itemsBy(s, [{ productId: s.pE.id, qty: 2, unitPrice: 7 }]))).toBe(
        "saved",
      );
      await offRun(s);
      expect([await deliver(s, how === "its own" ? 3 : 0), await totals(s)]).toEqual([
        "saved",
        [61, 0],
      ]);
      expect(await sendOf(s, s.invoice.id)).toBe("saved");
    },
    90_000,
  );

  it("W-3086: B taken off before W-2646, E added: once B's old draft is voided, the others go out", async () => {
    const s = await seed({ partials: true });
    await discountOn(s, "its own", s.sibling!.id, 3);
    await oldB(s);
    await itemsBy(s, [{ productId: s.pE.id, qty: 2, unitPrice: 7 }]);
    await offRun(s);
    expect(await deliver(s)).toMatchObject({ code: REVIEW });
    expect(await sendOf(s, s.invoice.id)).not.toBe("saved");
    await voidPart(s, s.sibling!.id);
    expect(await sendOf(s, s.invoice.id)).toBe("saved");
    expect((await totals(s)).sort()).toEqual([14, 50]);
  }, 90_000);

  it.each(CUT_TO_ONE)(
    "W-3086: with the switch on, %s cuts a draft below its discount: saved, nothing below 0.00",
    async (_who, cut) => {
      const s = await seed({ partials: true, led: true });
      await discountOn(s, "its own", s.invoice.id, 30);
      expect([await outcome(cut(s)), await totals(s)]).toEqual(["saved", [0, 0]]);
    },
    90_000,
  );

  it("W-3086: a cut below the discount, delivered: the next plain save goes through", async () => {
    const s = await seed({ partials: true });
    await discountOn(s, "its own", s.invoice.id, 30);
    expect(await outcome(CUT_TO_ONE[0][1](s))).toBe("saved");
    await offRun(s);
    expect(await deliver(s, 25)).toBe("saved");
    expect([await outcome(anyNote(s) as never), await totals(s)]).toEqual(["saved", [0, 0]]);
  }, 90_000);
});
