/**
 * W-2170 (lead's ruling: tests only), real Postgres: a store-pickup line nobody counted (the system stamped the count)
 * keeps W-2172's question ("customer has them" / "never left") after its quantity is cut through each door, and "never
 * left" then puts the count and the shelf right, once. #5607's own specs seed the already-cut line and cover the answers;
 * these cover the doors that cut it.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2170-<run>-<n>` tenants approved by `assertTestTenant`.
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
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { AnalyticsService } from "../../analytics/analytics.service";
import { describeDb } from "../../common/testing/db-spec";
import { attachLineEditModes } from "../../orders/delivered-line-facts";
import { assertCancelDeliveryStateUnderLock } from "../../orders/order-cancel-tx";
import { ReturnsService } from "../../returns/returns.service";
import { UpdateFromOrderService } from "../update-from-order";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";
import { InvoiceSaleVoider, voidSaleAccepts } from "./void-sale";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

interface Line {
  /** In pieces (a box or Case line: the pieces of its split). */
  qty: number;
  price: number;
  subtotal?: number;
  /** The stored delivered count; absent = none on record. */
  count?: number;
  /** false: the order wrote no stock row for it (and the shelf stays at 100). */
  booked?: false;
  boxes?: number;
  pack?: number;
  unitLabel?: string;
  /** The product's average cost. */
  cost?: number;
  /** The product of an earlier line (its index). */
  sameAs?: number;
  /** A typed charge with no product (W-2606); it goes last, so the products keep the lines' indexes. */
  charge?: true;
}
const TEN: Line = { qty: 10, price: 5 };
type Answer = "KEPT" | "CAME_BACK";

describeDb("W-2170: a stamped pickup line cut through each door, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let voider: InvoiceSaleVoider;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.systemConfig.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.advancePayment.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.routeRunStop.deleteMany(w);
    await h.prisma.routeRun.deleteMany(w);
    await h.prisma.routeStop.deleteMany(w);
    await h.prisma.route.deleteMany(w);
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
    );
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) await cleanupTenant(tenantId).catch(() => undefined);
    await h?.prisma.$disconnect();
  }, 120_000);

  /** One sale with one SENT invoice billing every line. Every product starts at 100 on the shelf, less what the sale took. */
  async function seed(lines: Line[], opts: { on?: boolean; status?: string } = {}) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w2170-${RUN}-${tenantSeq}`, "stamped-cut-doors.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2170 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (opts.on !== false) h.switchOn.add(tenantId);
    await prisma.systemConfig.create({
      data: { tenantId, key: "invoices.correctIssued", value: "true" },
    });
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
    const customer = await prisma.customer.create({
      data: {
        userId: await user("c", "CUSTOMER"),
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
      },
    });
    const status = opts.status ?? "DELIVERED";
    const sub = (l: Line) => l.subtotal ?? l.qty * l.price;
    const total = lines.reduce((s, l) => s + sub(l), 0);
    const order = await prisma.order.create({
      data: { customerId: customer.id, status: status as any, subtotal: total, total, tenantId },
    });
    const products: string[] = [];
    const ids: string[] = [];
    for (const [n, l] of lines.entries()) {
      const productId = l.charge
        ? null
        : l.sameAs != null
          ? products[l.sameAs]
          : (
              await prisma.product.create({
                data: {
                  name: `P${n} ${slug}`,
                  unit: "ea",
                  pricePerUnit: l.price,
                  currentStock: 100,
                  ...(l.cost ? { averageCost: l.cost } : {}),
                  tenantId,
                  ...(l.pack ? { unitsPerBox: l.pack } : {}),
                },
              })
            ).id;
      if (productId) products.push(productId);
      const split = l.boxes ? { boxes: l.boxes, pieces: 0, unitsPerBox: l.pack } : {};
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId,
          position: n,
          status: "DELIVERED",
          qty: l.qty,
          deliveredQty: l.count ?? 0,
          invoicedQty: l.qty,
          unitPrice: l.price,
          subtotal: sub(l),
          unitLabel: l.unitLabel,
          ...(l.charge ? { name: "Delivery" } : {}),
          ...split,
        },
      });
      ids.push(li.id);
      if (productId && l.booked !== false)
        await h.bookSale(tenantId, order.id, [
          { productId, qty: l.pack && !l.boxes ? l.qty * l.pack : l.qty },
        ]);
    }
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-W2170-${RUN}-${tenantSeq}`,
        status: "SENT",
        subtotal: total,
        total,
        items: {
          create: lines.map((l, n) => ({
            tenantId,
            orderItemId: ids[n],
            productId: products[n],
            description: `P${n}`,
            qty: l.qty,
            unitPrice: l.price,
            subtotal: sub(l),
            unitLabel: l.unitLabel,
            ...(l.boxes ? { boxes: l.boxes, pieces: 0, unitsPerBox: l.pack } : {}),
          })),
        } as any,
      },
    });
    const admin = await user("a", "TENANT_ADMIN");
    const operator = await user("o", "OPERATOR");
    const principal = (role: "TENANT_ADMIN" | "OPERATOR" = "TENANT_ADMIN") =>
      ({
        sub: role === "OPERATOR" ? operator : admin,
        username: `${role}-${slug}`,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as JwtPayload;
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    return { tenantId, order, ids, products, invoice, principal, baseline };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The invoice's lines as the edit screen sends them back, `change` applied by line index (null: taken off). */
  async function body(
    s: Seeded,
    change: Record<number, Record<string, unknown> | null>,
    answers?: Record<number, Answer>,
  ) {
    const rows = await h.prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id } });
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    return {
      expectedUpdatedAt: inv.updatedAt.toISOString(),
      items: rows.flatMap((r) => {
        const c = change[s.ids.indexOf(r.orderItemId!)];
        if (c === null) return [];
        return [
          {
            id: r.id,
            productId: r.productId ?? undefined,
            description: r.description,
            qty: r.unitLabel ? r.boxes : Number(r.qty),
            unitPrice: Number(r.unitPrice),
            ...(r.unitLabel
              ? { unitLabel: r.unitLabel }
              : r.boxes != null
                ? { boxes: r.boxes, pieces: r.pieces }
                : {}),
            ...c,
          },
        ];
      }),
      ...(answers
        ? {
            shippedLines: Object.entries(answers).map(([n, answer]) => ({
              orderItemId: s.ids[Number(n)],
              answer,
            })),
          }
        : {}),
    };
  }
  const as = <T>(s: Seeded, fn: () => Promise<T>) => h.tenantCtx.run(s.tenantId, fn);
  type Change = Parameters<typeof body>[1];
  const save = async (
    s: Seeded,
    change: Change,
    answers?: Record<number, Answer>,
    role?: "OPERATOR",
  ) => {
    const dto = await body(s, change, answers);
    return as(s, () => h.invoicesService.update(s.invoice.id, dto as any, s.principal(role)));
  };
  const preview = async (s: Seeded, change: Change, answers?: Record<number, Answer>) => {
    const { expectedUpdatedAt: _t, ...dto } = await body(s, change, answers);
    return as(s, () => h.invoicesService.previewEdit(s.invoice.id, dto as any, s.principal())).then(
      (p: any) => p.saleEdit,
    );
  };
  const voidIt = (s: Seeded, answers: Record<number, Answer> = {}, more: object = {}) =>
    as(s, () =>
      voider.voidSale(
        s.invoice.id,
        {
          reason: "test",
          ...more,
          shippedLines: Object.entries(answers).map(([n, answer]) => ({
            orderItemId: s.ids[Number(n)],
            answer,
          })),
        } as any,
        s.principal(),
      ),
    );
  const refusal = async (p: Promise<unknown>): Promise<any> => {
    try {
      await p;
    } catch (e: any) {
      if (!e.getResponse) throw e;
      return { status: e.getStatus(), ...e.getResponse() };
    }
    return "NO_REFUSAL";
  };
  /** Everything a case checks: the new stock rows, the shelf and the count per line, and the invoice total to the cent. */
  const state = async (s: Seeded) => {
    const moved = await h.prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const items = await h.prisma.orderItem.findMany({
      where: { orderId: s.order.id },
      orderBy: { position: "asc" },
    });
    const shelf: number[] = [];
    for (const id of s.products)
      shelf.push(
        Number((await h.prisma.product.findUniqueOrThrow({ where: { id } })).currentStock),
      );
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    return {
      rows: moved.slice(s.baseline).map((m) => Number(m.quantity)),
      shelf,
      counts: items.slice(0, s.ids.length).map((l) => Number(l.deliveredQty)),
      total: Number(inv.total).toFixed(2),
    };
  };

  /** The new stock rows with their cost, and the profit card (the app's own reader). */
  const costs = async (s: Seeded) => {
    const moved = await h.prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const analytics = new AnalyticsService(
      h.prisma,
      { hasAddon: async () => false } as any,
      {} as any,
      {} as any,
    );
    const { revenue, cogs, grossProfit } = await as(s, () => analytics.getGrossMarginTrend());
    return {
      rows: moved.slice(s.baseline).map((m) => [Number(m.quantity), Number(m.unitCost)]),
      revenue,
      cogs,
      grossProfit,
    };
  };

  /** 40 handed over at pickup (stamped, no delivery rows), shelf 100 - 40 = 60; the cut is to 6. */
  const STAMPED: Line = { qty: 40, price: 2, count: 40 };
  const invoiceTo = (s: Seeded, status: "DRAFT" | "SENT") =>
    h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status } });
  const lineOf = (id: string) => h.prisma.orderItem.findUniqueOrThrow({ where: { id } });
  const reopen = (s: Seeded) =>
    h.prisma.order.update({ where: { id: s.order.id }, data: { status: "CONFIRMED" } });

  /** What the order page is told: the line's figures and the mode `StampedLineAnswers` reads. */
  async function asked(s: Seeded, i = 0) {
    const order: any = await h.prisma.order.findUniqueOrThrow({
      where: { id: s.order.id },
      include: { lineItems: true },
    });
    await as(s, () => attachLineEditModes(h.orders, order, s.principal()));
    const l = order.lineItems.find((x: any) => x.id === s.ids[i]);
    return {
      status: l.status,
      qty: Number(l.qty),
      delivered: Number(l.deliveredQty),
      mode: l.lineEditMode,
      why: l.lockedReason,
      basis: l.correctionBasis,
    };
  }
  const QUESTION = { qty: 6, delivered: 40, mode: "CORRECT", basis: "NONE" };
  const REOPEN = { qty: 6, delivered: 40, mode: "LOCKED", why: "REOPEN_FIRST" };

  const orderEdit = (s: Seeded, item: Record<string, unknown>) =>
    as(s, () =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [item] } as any,
        s.principal(),
      ),
    );
  /** "Never left, put back in stock", twice: count 40 to 6 and +34 on the shelf, once. */
  async function neverLeft(s: Seeded) {
    const item = {
      id: s.ids[0],
      deliveredTo: 6,
      correctDelivered: true,
      deliveredReason: "Counted at the counter",
    };
    await orderEdit(s, item);
    await orderEdit(s, item);
    expect(Number((await lineOf(s.ids[0])).deliveredQty)).toBe(6);
    expect((await state(s)).shelf[0]).toBe(94);
  }
  /** A non-invoice-led pickup order: DELIVERED says reopen first, reopened it asks, and "never left" works. */
  async function askedThenAnswered(s: Seeded) {
    expect(await asked(s)).toMatchObject(REOPEN);
    await reopen(s);
    expect(await asked(s)).toMatchObject(QUESTION);
    expect((await state(s)).shelf[0]).toBe(60);
    await neverLeft(s);
  }

  it.each([
    [40, false],
    [10, false],
    [40, true],
    [10, true],
  ])(
    "W-2170: %i added again after the stamped line left the draft is not booked out twice (tax %s)",
    async (again, taxed) => {
      const s = await seed([STAMPED, { qty: 5, price: 2, count: 5 }], { on: false });
      if (taxed) {
        const cat = await h.prisma.trackedCategory.create({
          data: { tenantId: s.tenantId, name: "cat", taxType: "EXCISE_PER_UNIT", rate: 0.25 },
        });
        const snap = {
          trackedCategoryId: cat.id,
          categoryTaxType: "EXCISE_PER_UNIT" as const,
          categoryTaxRate: 0.25,
          categoryPriceIncludesTax: false,
          categoryTaxAmount: 10,
        };
        await h.prisma.product.update({
          where: { id: s.products[0] },
          data: { trackedCategoryId: cat.id },
        });
        await h.prisma.orderItem.update({ where: { id: s.ids[0] }, data: snap });
        await h.prisma.invoiceItem.updateMany({ where: { orderItemId: s.ids[0] }, data: snap });
        const money = { subtotal: 90, total: 100 };
        await h.prisma.order.update({
          where: { id: s.order.id },
          data: { ...money, tax: 10, subtotal: 90 },
        });
        await h.prisma.invoice.update({
          where: { id: s.invoice.id },
          data: { ...money, taxAmount: 10 },
        });
      }
      await invoiceTo(s, "DRAFT");
      const snap = async (label: string) => {
        const items = await h.prisma.orderItem.findMany({
          where: { orderId: s.order.id },
          orderBy: [{ createdAt: "asc" }, { position: "asc" }],
        });
        const o = await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
        const inv = await h.prisma.invoice.findFirstOrThrow({
          where: { tenantId: s.tenantId },
          include: { items: true },
        });
        const name = (id: string | null) =>
          id === s.ids[0] ? "old" : id === s.ids[1] ? "other" : "new";
        console.log(
          `READD|${again}|${taxed}|${label}|shelf ${(await state(s)).shelf[0]}|lines ${items
            .map(
              (l) =>
                `${name(l.id)}:${l.status} qty ${Number(l.qty)} del ${Number(l.deliveredQty)} billed ${Number(l.invoicedQty)} cat ${Number(l.categoryTaxAmount)}`,
            )
            .join(
              "; ",
            )}|order ${Number(o.subtotal)}+${Number(o.tax)}=${Number(o.total)}|inv ${inv.status} ${Number(inv.subtotal)}+${Number(inv.taxAmount)}=${Number(inv.total)} [${inv.items
            .map(
              (i) => `${name(i.orderItemId)} ${Number(i.qty)} cat ${Number(i.categoryTaxAmount)}`,
            )
            .join(", ")}]`,
        );
      };
      const step = async (label: string, fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch (e: any) {
          label += ` REFUSED ${e.getStatus?.() ?? "ERR"} ${e.getResponse?.()?.message ?? e.message}`;
        }
        await snap(label.replace(/\s+/g, " ").slice(0, 200));
      };
      await snap("start");
      await step("taken off", () => save(s, { 0: null }));
      await step("added again", async () => {
        const dto: any = await body(s, {});
        dto.items.push({
          productId: s.products[0],
          description: "P0",
          qty: again,
          unitPrice: 2,
        });
        await as(s, () => h.invoicesService.update(s.invoice.id, dto, s.principal()));
      });
      expect((await state(s)).shelf[0]).toBe(60); // master: 20 after adding 40, 50 after adding 10
      await step("sent", () => as(s, () => h.invoicesService.send(s.invoice.id)));
      expect((await state(s)).shelf[0]).toBe(60);
    },
    90_000,
  );
});
