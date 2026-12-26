/**
 * W-3158, real Postgres: a line taken off a draft after its goods left, then the product added again, is the same goods.
 * The back-sync brings the cancelled line back, so the shelf is not booked twice. Every unclear case keeps a new line.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3158-<run>-<n>` tenants approved by `assertTestTenant`.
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
import { describeDb } from "../../common/testing/db-spec";
import { ReturnsService } from "../../returns/returns.service";
import { InvoiceCustomerMove } from "../invoice-customer-move";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { applyPackIntroduction } from "../../products/pack-intro-apply";
import { recordPackChange } from "../../products/pack-history";
import { NumberingService } from "../../import/numbering.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { IdempotencyService } from "../../common/idempotency.service";
import { EncryptionService } from "../../common/encryption.service";
import { SystemConfigService } from "../../system-config/system-config.service";
import { InlineReturnsQuoteService } from "../../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../../returns/inline-returns.service";
import * as reviveModule from "../revive-taken-off-line";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";
import { InvoiceSaleVoider } from "./void-sale";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

/** Lines and shelf master 048346dee1 leaves in the cases the rule does not touch. */
const BOTH = ["CANCELLED 0/40", "PENDING 40/40"];
const MASTER: Record<string, { shelf: number; lines: string[] }> = {
  "another tax snapshot": { shelf: 20, lines: BOTH },
  "another pack": { shelf: 36, lines: ["CANCELLED 0/40", "PENDING 24/24"] },
  "no stock rows": { shelf: 60, lines: BOTH },
  "a delivery row": { shelf: 20, lines: BOTH },
  "two cancelled lines": { shelf: -20, lines: ["CANCELLED 0/40", ...BOTH] },
  "a live line of the product": { shelf: -20, lines: ["CANCELLED 0/40", "PENDING 80/80"] },
};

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

describeDb("W-3158: a taken-off delivered line added again, real Postgres", () => {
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
    const slug = assertTestTenant(`qa-w3158-${RUN}-${tenantSeq}`, "stamped-cut-readd.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w3158 ${slug}` } })).id;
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
        invoiceNumber: `INV-W3158-${RUN}-${tenantSeq}`,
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
  const save = async (s: Seeded, change: Change) => {
    const dto = await body(s, change);
    return as(s, () => h.invoicesService.update(s.invoice.id, dto as any, s.principal()));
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
  /** 40 handed over at pickup (stamped, no delivery rows), shelf 100 - 40 = 60; the cut is to 6. */
  const STAMPED: Line = { qty: 40, price: 2, count: 40 };
  const invoiceTo = (s: Seeded, status: "DRAFT" | "SENT") =>
    h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status } });
  const reopen = (s: Seeded) =>
    h.prisma.order.update({ where: { id: s.order.id }, data: { status: "CONFIRMED" } });

  const orderEdit = (s: Seeded, item: Record<string, unknown>) =>
    as(s, () =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [item] } as any,
        s.principal(),
      ),
    );
  const TAKEN = { qty: 5, price: 2, count: 5 };
  const sale = (first: Line = STAMPED, more: Line[] = [TAKEN], status?: string) =>
    seed([first, ...more], { on: false, status });
  /** A draft whose invoice no longer bills line 0 (the line is cancelled, its goods stay booked out). */
  async function takenOff(s: Seeded, off: Change = { 0: null }) {
    await invoiceTo(s, "DRAFT");
    await save(s, off);
  }
  /** The product of line 0 typed onto the draft again. */
  async function addAgain(s: Seeded, line: Record<string, unknown>) {
    const dto: any = await body(s, {});
    dto.items.push({ productId: s.products[0], description: "P0", unitPrice: 2, ...line });
    await as(s, () => h.invoicesService.update(s.invoice.id, dto, s.principal()));
  }
  const send = (s: Seeded) => as(s, () => h.invoicesService.send(s.invoice.id));
  const shelfOf = async (s: Seeded) =>
    Number(
      (await h.prisma.product.findUniqueOrThrow({ where: { id: s.products[0] } })).currentStock,
    );
  const linesOf = (s: Seeded) =>
    h.prisma.orderItem.findMany({
      where: { orderId: s.order.id, productId: s.products[0] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  /** `status qty/delivered` per line of the product. */
  const figures = async (s: Seeded) =>
    (await linesOf(s)).map((l) => `${l.status} ${Number(l.qty)}/${Number(l.deliveredQty)}`).sort();
  const stockRows = (s: Seeded) =>
    h.prisma.stockMovement.count({ where: { tenantId: s.tenantId } });
  const category = (s: Seeded) =>
    h.prisma.trackedCategory.create({
      data: { tenantId: s.tenantId, name: "cat", taxType: "EXCISE_PER_UNIT", rate: 0.25 },
    });

  /** 40 at 0.25 category tax each: order and invoice 90 + 10. */
  async function taxed(s: Seeded) {
    const cat = await category(s);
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
    await h.prisma.order.update({ where: { id: s.order.id }, data: { subtotal: 90, total: 100 } });
    await h.prisma.invoice.update({
      where: { id: s.invoice.id },
      data: { subtotal: 90, taxAmount: 10, total: 100 },
    });
  }

  it.each([false, true])(
    "P1-1: all 40 added again stays at shelf 60 and the totals agree (tax %s)",
    async (withTax) => {
      const s = await sale();
      if (withTax) await taxed(s);
      await takenOff(s);
      await addAgain(s, { qty: 40 });
      expect(await shelfOf(s)).toBe(60);
      expect(await figures(s)).toEqual(["PENDING 40/40"]);
      const order = await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
      const invoice = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
      expect(Number(order.total)).toBe(withTax ? 100 : 90);
      expect(Number(invoice.total)).toBe(Number(order.total));
      await send(s);
      expect(await shelfOf(s)).toBe(60);
    },
    90_000,
  );

  /** Fewer than were delivered: master's new line. R-4736 F1: a later raise and cut save as on master. */
  describe.each([false, true])("fewer added back than were delivered (setting on %s)", (on) => {
    it.each<[number]>([[10], [39.999]])(
      "%s of 40 is a new line",
      async (qty) => {
        const s = await sale();
        if (on) h.switchOn.add(s.tenantId);
        await takenOff(s);
        await addAgain(s, { qty });
        expect(await figures(s)).toEqual(["CANCELLED 0/40", `PENDING ${qty}/${qty}`]);
      },
      90_000,
    );

    it.each<[string, number, number]>([
      ["CONFIRMED", 15, 45],
      ["CONFIRMED", 10, 50],
      ["OUT_FOR_DELIVERY", 15, 45],
      ["OUT_FOR_DELIVERY", 10, 50],
    ])(
      "%s: raised to 20, then cut to %s",
      async (status, cut, shelf) => {
        const s = await sale();
        if (on) h.switchOn.add(s.tenantId);
        await takenOff(s);
        await addAgain(s, { qty: 10 });
        await h.prisma.order.update({ where: { id: s.order.id }, data: { status: status as any } });
        const line = (await linesOf(s)).find((l) => l.status !== "CANCELLED")!;
        for (const qty of [20, cut]) {
          await as(s, () =>
            h.orders.updateOrderItems(
              s.order.id,
              { replaceAll: false, items: [{ id: line.id, qty }] } as any,
              s.principal("OPERATOR"),
            ),
          );
        }
        expect(await figures(s)).toEqual(["CANCELLED 0/40", `PENDING ${cut}/10`]);
        expect(await shelfOf(s)).toBe(shelf);
      },
      90_000,
    );
  });

  it("P1-4: three boxes of 12 added again stay at shelf 64", async () => {
    const s = await sale({ qty: 36, price: 2, count: 36, boxes: 3, pack: 12 });
    await takenOff(s);
    await addAgain(s, { qty: 36, boxes: 3, pieces: 0 });
    expect(await shelfOf(s)).toBe(64);
    expect(await figures(s)).toEqual(["PENDING 36/36"]);
  }, 90_000);

  it("P1-4: the same boxes added as two invoice lines come back split, shelf 64", async () => {
    const s = await sale({ qty: 36, price: 2, count: 36, boxes: 3, pack: 12 });
    await takenOff(s);
    const dto: any = await body(s, {});
    for (const boxes of [2, 1])
      dto.items.push({
        productId: s.products[0],
        description: "P0",
        unitPrice: 2,
        qty: boxes * 12,
        boxes,
        pieces: 0,
      });
    await as(s, () => h.invoicesService.update(s.invoice.id, dto, s.principal()));
    expect(await shelfOf(s)).toBe(64);
    expect((await linesOf(s)).map((l) => [Number(l.qty), l.boxes])).toEqual([[36, 3]]);
  }, 90_000);

  it("P1-5: 50 added again books only the 10 extra", async () => {
    const s = await sale();
    await takenOff(s);
    await addAgain(s, { qty: 50 });
    expect(await shelfOf(s)).toBe(50);
    expect(await figures(s)).toEqual(["PENDING 50/50"]);
  }, 90_000);

  it("the brought-back line holds what a new line would, not what it held before", async () => {
    const back = await sale();
    await h.prisma.orderItem.update({
      where: { id: back.ids[0] },
      data: {
        notes: "old note",
        priceType: "MANUAL",
        originalPrice: 3,
        overrideReason: "old",
        promoFreeUnits: 2,
        taxRate: 0.1,
        baseLabel: "Each",
        backorderedPieces: 25,
      },
    });
    // No stock row on the second sale, so it gets a new line: the reference.
    const made = await sale({ ...STAMPED, booked: false });
    const rows: unknown[] = [];
    for (const s of [back, made]) {
      await takenOff(s);
      await addAgain(s, { qty: 40 });
      const live = (await linesOf(s)).filter((l) => l.status !== "CANCELLED");
      expect(live).toHaveLength(1);
      const {
        id: _i,
        orderId: _o,
        productId: _p,
        tenantId: _t,
        createdAt: _c,
        updatedAt: _u,
        deliveredQty: _d,
        ...rest
      } = live[0];
      rows.push(JSON.parse(JSON.stringify(rest)));
    }
    expect((await linesOf(back)).map((l) => l.id)).toEqual([back.ids[0]]);
    expect(Number((rows[0] as any).backorderedPieces)).toBe(0); // R6
    expect(rows[0]).toEqual(rows[1]);
  }, 90_000);

  it("P1-7: off and on twice ends at 60 with no stock row", async () => {
    const s = await sale();
    const before = await stockRows(s);
    for (let n = 0; n < 2; n += 1) {
      const rows = await h.prisma.invoiceItem.findMany({
        where: { invoiceId: s.invoice.id, productId: s.products[0] },
      });
      await invoiceTo(s, "DRAFT");
      const dto: any = await body(s, {});
      dto.items = dto.items.filter((i: any) => !rows.some((r) => r.id === i.id));
      await as(s, () => h.invoicesService.update(s.invoice.id, dto, s.principal()));
      expect(await figures(s)).toEqual(["CANCELLED 0/40"]);
      await addAgain(s, { qty: 40 });
    }
    expect(await shelfOf(s)).toBe(60);
    expect(await figures(s)).toEqual(["PENDING 40/40"]);
    expect(await stockRows(s)).toBe(before);
  }, 120_000);

  /** A return of line 0's product, approved and received back to stock. */
  async function giveBack(s: Seeded, qty: number) {
    const returns: any = h.module.get(ReturnsService);
    const line = (await linesOf(s)).find((l) => l.status !== "CANCELLED");
    const r: any = await as(s, () =>
      returns.create(
        {
          orderId: s.order.id,
          reason: "EXCESS_ORDER",
          items: [
            {
              productId: s.products[0],
              ...(line ? { orderItemId: line.id } : { unit: "PIECES" }),
              qty,
              restock: true,
            },
          ],
        },
        s.principal().sub,
        "TENANT_ADMIN",
      ),
    );
    await as(s, () => returns.approve(r.id));
    await as(s, () => returns.receive(r.id, s.principal().sub, { restock: true }));
  }
  const BOXED: Line = { qty: 36, price: 2, count: 36, boxes: 3, pack: 12 };

  /** W-3008 meets W-3158: the booked count is in the old pack's pieces, so the line is not brought back. */
  it.each<[number]>([[1], [6]])(
    "pack %i changed to 24 since the sale: a new line, and a return still credits 5.00 each",
    async (from) => {
      const s = await sale({ qty: 4, price: 5, count: 4 });
      const t = { tenantId: s.tenantId, productId: s.products[0], to: 24 };
      const where = { id: s.products[0] };
      if (from > 1) await h.prisma.product.update({ where, data: { unitsPerBox: from } });
      await as(s, () =>
        h.prisma.tenantTransaction((tx: any) =>
          from === 1
            ? applyPackIntroduction(tx, {
                ...t,
                from: null,
                reading: "piece",
                data: {},
                actorId: null,
              })
            : recordPackChange(tx, t),
        ),
      );
      await h.prisma.product.update({ where, data: { unitsPerBox: 24, currentStock: 96 } });
      await takenOff(s);
      await addAgain(s, { qty: 4, unitPrice: 5 });
      expect(await figures(s)).toEqual(["CANCELLED 0/4", "PENDING 4/4"]);
      expect(await shelfOf(s)).toBe(0); // the 4 typed now are packs of 24
      await send(s);
      h.module.get(CreditNotesService).create = jest.fn().mockResolvedValue({}) as never;
      await giveBack(s, 4);
      const row = await h.prisma.return.findFirstOrThrow({ where: { orderId: s.order.id } });
      const returns = h.module.get(ReturnsService);
      await as(s, () => returns.processRefund(row.id));
      const after = await h.prisma.return.findUniqueOrThrow({ where: { id: row.id } });
      expect(Number(after.refundAmount)).toBe(20);
    },
    90_000,
  );

  it.each<[string, "before" | "after", Line, string | undefined, Record<string, number>, number]>([
    ["R1: return before the take-off", "before", STAMPED, undefined, { qty: 40 }, 60],
    ["R2: return after the take-off", "after", STAMPED, undefined, { qty: 40 }, 60],
    ["R3: boxes", "before", BOXED, undefined, { qty: 36, boxes: 3, pieces: 0 }, 64],
  ])(
    "%s, then added again: booked out again, and it can come back again",
    async (_name, when, first, status, line, shelf) => {
      const s = await sale(first, [TAKEN], status);
      if (when === "before") await giveBack(s, first.qty);
      await takenOff(s);
      if (when === "after") await giveBack(s, first.qty);
      expect(await shelfOf(s)).toBe(100);
      await addAgain(s, line);
      expect(await shelfOf(s)).toBe(shelf);
      await giveBack(s, first.qty);
      expect(await shelfOf(s)).toBe(100);
    },
    90_000,
  );

  it("R4: a part return leaves master's lines and shelf (a named limit)", async () => {
    const s = await sale();
    await takenOff(s);
    await giveBack(s, 15);
    await addAgain(s, { qty: 25 });
    expect({ shelf: await shelfOf(s), lines: await figures(s) }).toEqual({
      shelf: 50,
      lines: ["CANCELLED 0/40", "PENDING 25/25"],
    });
  }, 90_000);

  const partly = (s: Seeded) =>
    h.prisma.order.update({ where: { id: s.order.id }, data: { status: "PARTIALLY_DELIVERED" } });

  it("R5: 25 of 40 delivered, partly delivered: master's lines, shelf and left to deliver", async () => {
    const s = await sale({ ...STAMPED, count: 25 });
    await partly(s);
    await takenOff(s);
    await addAgain(s, { qty: 40 });
    expect({ shelf: await shelfOf(s), lines: await figures(s) }).toEqual({
      shelf: 35,
      lines: ["CANCELLED 0/25", "PENDING 40/0"],
    });
  }, 90_000);

  it.each<[string, Record<string, unknown>]>([
    ["raise", { qty: 45 }],
    ["cut", { qty: 30 }],
    ["strike", { action: "DELETE" }],
    ["re-price", { unitPrice: 3, overrideReason: "agreed" }],
  ])(
    "R5: partly delivered when added again, then %s on the order page is accepted",
    async (_name, edit) => {
      const s = await sale();
      await partly(s);
      await takenOff(s);
      await addAgain(s, { qty: 40 });
      const line = (await linesOf(s)).find((l) => l.status !== "CANCELLED")!;
      await as(s, () =>
        h.orders.updateOrderItems(
          s.order.id,
          { replaceAll: false, items: [{ id: line.id, ...edit }] } as any,
          s.principal("OPERATOR"),
        ),
      );
    },
    90_000,
  );

  it.each([
    [0.1, 0.3, 99.7],
    [1.1, 3.3, 96.7],
  ])(
    "R7: %s raised to %s, off and on, is booked once",
    async (sold, raised, shelf) => {
      const s = await sale({ qty: sold, price: 2, count: sold });
      await invoiceTo(s, "DRAFT");
      await save(s, { 0: { qty: raised } });
      await takenOff(s);
      await addAgain(s, { qty: raised });
      expect(await shelfOf(s)).toBeCloseTo(shelf, 3);
      expect(await figures(s)).toEqual([`PENDING ${raised}/${raised}`]);
    },
    90_000,
  );

  it("boxes stored without a split are sized by the product's pack", async () => {
    const s = await sale({ qty: 3, price: 24, count: 3, pack: 12 });
    await takenOff(s);
    await addAgain(s, { qty: 3, unitPrice: 24 });
    expect(await shelfOf(s)).toBe(64);
    expect(await figures(s)).toEqual(["PENDING 3/3"]);
  }, 90_000);

  it.each([false, true])(
    "delivered, then moved to another customer back to draft: off and on stays at 60 (setting on %s)",
    async (on) => {
      const s = await sale();
      if (on) h.switchOn.add(s.tenantId);
      const userId = (
        await h.prisma.user.create({
          data: {
            email: `c2-${s.tenantId}@example.invalid`,
            username: `c2-${s.tenantId}`,
            role: "CUSTOMER",
            tenantId: s.tenantId,
          },
        })
      ).id;
      const other = await h.prisma.customer.create({
        data: { userId, businessName: "Acme Two", contactName: "Tester", tenantId: s.tenantId },
      });
      const mover = new InvoiceCustomerMove(
        h.prisma,
        { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) } as never,
        { assertLinesSellable: jest.fn().mockResolvedValue(undefined) } as never,
        { can: async () => false } as never,
      );
      const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
      await as(s, () =>
        mover.move(
          s.invoice.id,
          {
            customerId: other.id,
            expectedUpdatedAt: inv.updatedAt.toISOString(),
            reason: "wrong account",
          } as never,
          s.principal(),
        ),
      );
      const moved = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
      expect(moved.status).toBe("DRAFT");
      await save(s, { 0: null });
      expect(await shelfOf(s)).toBe(60);
      await addAgain(s, { qty: 40 });
      expect(await shelfOf(s)).toBe(60);
      expect(await figures(s)).toEqual(["PENDING 40/40"]);
    },
    90_000,
  );

  /** A received return of `productId` on `orderId`, its goods taken on an order (`sourceOrderId`). */
  async function returned(s: Seeded, productId: string, orderId: string, sourceOrderId?: string) {
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
    await h.prisma.return.create({
      data: {
        tenantId: s.tenantId,
        orderId,
        customerId: order.customerId,
        reason: "EXCESS_ORDER",
        status: "RECEIVED",
        items: { create: [{ tenantId: s.tenantId, productId, qty: 1, sourceOrderId }] },
      },
    });
  }

  it("a return on another order of goods sold here keeps master's new line", async () => {
    const s = await sale();
    await takenOff(s);
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
    const other = await h.prisma.order.create({
      data: { tenantId: s.tenantId, customerId: order.customerId, subtotal: 0, total: 0 },
    });
    await returned(s, s.products[0], other.id, s.order.id);
    await addAgain(s, { qty: 40 });
    expect(await shelfOf(s)).toBe(20);
  }, 90_000);

  it("a return of another product on the order does not stop the line coming back", async () => {
    const s = await sale();
    await takenOff(s);
    await returned(s, s.products[1], s.order.id);
    await addAgain(s, { qty: 40 });
    expect(await shelfOf(s)).toBe(60);
  }, 90_000);

  it("2 boxes of 12 taken off, 3 boxes added: only the third box leaves the shelf", async () => {
    const s = await sale({ qty: 24, price: 2, count: 24, boxes: 2, pack: 12 });
    await takenOff(s);
    await addAgain(s, { qty: 36, boxes: 3, pieces: 0 });
    expect(await shelfOf(s)).toBe(64);
  }, 90_000);

  /** W-3158 round 3: states where a new line is not marked delivered keep master's new line, so later edits save. */
  const unmarked: Array<[string, (s: Seeded) => Promise<unknown>]> = [
    [
      "refused",
      (s) => h.prisma.order.update({ where: { id: s.order.id }, data: { status: "REFUSED" } }),
    ],
    [
      "on its route stop",
      async (s) => {
        const tenantId = s.tenantId;
        const route = await h.prisma.route.create({ data: { name: "R", tenantId } });
        const stop = await h.prisma.routeStop.create({
          data: { routeId: route.id, stopNumber: 1, tenantId },
        });
        const run = await h.prisma.routeRun.create({
          data: { routeId: route.id, status: "COMPLETED", scheduledDate: new Date(), tenantId },
        });
        const runStop = await h.prisma.routeRunStop.create({
          data: { routeRunId: run.id, routeStopId: stop.id, stopNumber: 1, tenantId },
        });
        await h.prisma.order.update({
          where: { id: s.order.id },
          data: { routeRunId: run.id, routeRunStopId: runStop.id },
        });
      },
    ],
  ];
  describe.each(unmarked)("added again while the order is %s", (name, put) => {
    async function added() {
      const s = await sale(STAMPED, [{ qty: 5, price: 2 }]);
      await put(s);
      await takenOff(s);
      await addAgain(s, { qty: 40 });
      if (name === "refused") await reopen(s); // Deliver again
      return s;
    }
    it.each<[string, Record<string, unknown>]>([
      ["cut", { qty: 5 }],
      ["strike", { action: "CANCEL" }],
    ])(
      "%s on the order page saves, as on master",
      async (_name, edit) => {
        const s = await added();
        const line = (await linesOf(s)).find((l) => l.status !== "CANCELLED")!;
        await orderEdit(s, { id: line.id, ...edit });
      },
      90_000,
    );
    if (name === "refused")
      it("cancelling the order saves, as on master", async () => {
        const s = await added();
        await as(s, () =>
          h.orders.changeStatus(s.order.id, { status: "CANCELLED" } as any, s.principal()),
        );
      }, 90_000);
  });

  /** Every case the rule leaves alone: master's lines and shelf. */
  it.each<
    [string, Partial<Line>, ((s: Seeded) => Promise<unknown>) | undefined, Record<string, number>]
  >([
    [
      "another tax snapshot",
      {},
      async (s) => {
        const cat = await category(s);
        await h.prisma.product.update({
          where: { id: s.products[0] },
          data: { trackedCategoryId: cat.id },
        });
      },
      { qty: 40 },
    ],
    [
      "another pack",
      {},
      (s) => h.prisma.product.update({ where: { id: s.products[0] }, data: { unitsPerBox: 12 } }),
      { qty: 24, boxes: 2, pieces: 0 },
    ],
    ["no stock rows", { booked: false }, undefined, { qty: 40 }],
    [
      "a delivery row",
      {},
      (s) =>
        h.prisma.deliveryMutation.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.order.id,
            orderItemId: s.ids[0],
            type: "DELIVERED",
            quantityDelivered: 40,
          } as any,
        }),
      { qty: 40 },
    ],
  ])(
    "P1-6: %s gets a new line, as before",
    async (name, first, change, line) => {
      const s = await sale({ ...STAMPED, ...first });
      await takenOff(s);
      await change?.(s);
      await addAgain(s, line);
      expect({ shelf: await shelfOf(s), lines: await figures(s) }).toEqual(MASTER[name]);
    },
    90_000,
  );

  it.each<[string, Change]>([
    ["two cancelled lines", { 0: null, 1: null }],
    ["a live line of the product", { 0: null }],
  ])(
    "P1-6: %s, as before",
    async (name, off) => {
      const s = await sale(STAMPED, [{ ...STAMPED, sameAs: 0 }, TAKEN]);
      await takenOff(s, off);
      await addAgain(s, { qty: 40 });
      expect({ shelf: await shelfOf(s), lines: await figures(s) }).toEqual(MASTER[name]);
    },
    90_000,
  );

  /** The undo doors, after the goods went off the draft and back on. */
  it.each<[string, (s: Seeded) => Promise<unknown>]>([
    [
      "void",
      async (s) => {
        await send(s);
        s.ids[0] = (await linesOf(s)).find((l) => l.status !== "CANCELLED")!.id;
        h.switchOn.add(s.tenantId); // Void sale is offered to an invoice-led tenant
        await voidIt(s, { 0: "CAME_BACK", 1: "CAME_BACK" });
      },
    ],
    [
      "return",
      async (s) => {
        await send(s);
        const returns: any = h.module.get(ReturnsService);
        const line = (await linesOf(s)).find((l) => l.status !== "CANCELLED")!;
        const r: any = await as(s, () =>
          returns.create(
            {
              orderId: s.order.id,
              reason: "EXCESS_ORDER",
              items: [{ productId: s.products[0], orderItemId: line.id, qty: 40, restock: true }],
            },
            s.principal().sub,
            "TENANT_ADMIN",
          ),
        );
        await as(s, () => returns.approve(r.id));
        await as(s, () => returns.receive(r.id, s.principal().sub, { restock: true }));
      },
    ],
  ])(
    "after take-off and add again, %s puts the shelf back to 100 once",
    async (_name, undo) => {
      const s = await sale();
      await takenOff(s);
      await addAgain(s, { qty: 40 });
      await undo(s);
      expect(await shelfOf(s)).toBe(100);
    },
    90_000,
  );

  it("after take-off and add again, order cancel refuses the 45 delivered units, as for any sale", async () => {
    const s = await sale();
    await takenOff(s);
    await addAgain(s, { qty: 40 });
    await reopen(s);
    await expect(
      as(s, () => h.orders.changeStatus(s.order.id, { status: "CANCELLED" } as any, s.principal())),
    ).rejects.toThrow("45 unit(s) already delivered");
    expect(await shelfOf(s)).toBe(60);
  }, 90_000);

  /** R-4737: the inline door after off and on again. Goods booked once are billed once: an extra piece is worth 0.00. */
  describe("R-4737: inline return of a brought-back line", () => {
    const inlineDoor = () => {
      const gateway: any = new Proxy(
        {},
        { get: (_t, p) => (p === "then" ? undefined : () => undefined) },
      );
      const credits = new CreditNotesService(
        h.prisma,
        gateway,
        h.module.get(RegulatedLedgerService),
        h.module.get(CommissionEngineService),
        h.module.get(NumberingService),
      );
      const config = new SystemConfigService(
        h.prisma,
        new EncryptionService({ get: () => "" } as any),
      );
      return Object.assign(Object.create(InlineReturnsService.prototype), {
        prisma: h.prisma,
        gateway,
        ledger: h.module.get(RegulatedLedgerService),
        creditNotes: credits,
        numbering: { reserveNext: async () => `W3158-${randomUUID()}` },
        addonService: { hasAddon: async () => true },
        quoteService: new InlineReturnsQuoteService(h.prisma, config),
        idempotency: new IdempotencyService(),
      }) as any;
    };
    const credited = async (s: Seeded) =>
      (await h.prisma.creditNote.findMany({ where: { tenantId: s.tenantId } })).reduce(
        (n, c) => n + Math.round(Number(c.amount) * 100),
        0,
      ) / 100;
    const dtoOf = (s: Seeded, qty: number, pack?: number, product = 0) => ({
      customerId: s.order.customerId,
      orderId: s.order.id,
      items: [
        {
          productId: s.products[product],
          qty,
          boxes: pack ? Math.floor(qty / pack) : 0,
          pieces: pack ? qty % pack : qty,
        },
      ],
    });
    const capture = (s: Seeded, dto: object) => {
      const inline = inlineDoor();
      return as(s, () =>
        inline.capture(
          { ...dto, returnKey: `w3158-${randomUUID()}`, resolution: "STORE_CREDIT" },
          s.principal(),
        ),
      );
    };
    /** `[quoted, credited]` of one inline return, or what refused it. */
    async function give(s: Seeded, qty: number, pack?: number, product = 0) {
      const before = await credited(s);
      const dto = dtoOf(s, qty, pack, product);
      try {
        const quote: any = await as(s, () => inlineDoor().quoteService.quote(dto, s.principal()));
        await capture(s, dto);
        return [quote.total, Math.round(((await credited(s)) - before) * 100) / 100];
      } catch (e) {
        return String((e as Error).message).slice(0, 60);
      }
    }
    const ASKS = expect.stringContaining("already returned or credited");
    const FOUR: Line = { qty: 4, price: 5, count: 4 };
    const TWO_BOXES: Line = { qty: 24, price: 12, count: 24, boxes: 2, pack: 12, subtotal: 24 };
    const again = (first: Line) => ({
      qty: first.qty,
      unitPrice: first.price,
      ...(first.boxes ? { boxes: first.boxes, pieces: 0 } : {}),
    });
    async function broughtBack(first: Line = STAMPED) {
      const s = await sale(first);
      await takenOff(s);
      await addAgain(s, again(first));
      await send(s);
      return s;
    }
    /** As saved before W-3158: the second line, no mark. */
    async function addOld(s: Seeded, line: Record<string, unknown>, product = 0) {
      const spy = jest.spyOn(reviveModule, "takenOffLinesToRevive").mockResolvedValue(new Map());
      try {
        const dto: any = await body(s, {});
        dto.items.push({ productId: s.products[product], description: `P${product}`, ...line });
        await as(s, () => h.invoicesService.update(s.invoice.id, dto, s.principal()));
      } finally {
        spy.mockRestore();
      }
    }
    const marks = (s: Seeded) =>
      h.prisma.auditLog.count({
        where: { tenantId: s.tenantId, action: "ORDER_LINE_BROUGHT_BACK" },
      });

    it.each<[string, Line, number, number]>([
      ["5 of 4 at 5.00", FOUR, 5, 20],
      ["80 of 40 at 2.00", STAMPED, 80, 80],
      ["41 of 40 at 2.00", STAMPED, 41, 80],
      ["25 of 24 in 2 boxes", TWO_BOXES, 25, 24],
      ["40 of 40", STAMPED, 40, 80],
    ])(
      "%s: quote = credit",
      async (_name, first, qty, money) => {
        const s = await broughtBack(first);
        expect(await give(s, qty, first.pack)).toEqual([money, money]);
      },
      120_000,
    );

    it("part, rest, the allowance, then as master asks", async () => {
      const s = await broughtBack();
      const got = [await give(s, 15), await give(s, 25), await give(s, 40), await give(s, 40)];
      expect(got).toEqual([[30, 30], [50, 50], [0, 0], ASKS]);
    }, 120_000);

    it.each<[string, boolean, number]>([
      ["6 added back (a1)", false, 6],
      ["40 back, cut to 6 (a2)", true, 6],
    ])(
      "brought back and cut, %s: 12.00 in total",
      async (_name, cut, qty) => {
        const s = await sale();
        await takenOff(s);
        await addAgain(s, { qty: cut ? 40 : qty });
        if (cut) await save(s, { 0: { qty }, [-1]: { qty } });
        await send(s);
        const got = [await give(s, 34), await give(s, 6)];
        expect(got.reduce((n: number, g: any) => n + g[1], 0)).toBe(12);
      },
      120_000,
    );

    it("off and on twice counts once", async () => {
      const s = await sale();
      await takenOff(s);
      await addAgain(s, { qty: 40 });
      await save(s, { 0: null, [-1]: null });
      await addAgain(s, { qty: 40 });
      await send(s);
      const got = [await give(s, 41), await give(s, 39), await give(s, 40)];
      expect(got).toEqual([
        [80, 80],
        [0, 0],
        [0, 0],
      ]);
    }, 120_000);

    it("added back before W-3158 (two lines, no mark): the same figures", async () => {
      const s = await sale();
      await takenOff(s);
      await addOld(s, again(STAMPED));
      await send(s);
      expect(await marks(s)).toBe(0);
      const got = [await give(s, 41), await give(s, 39), await give(s, 40)];
      expect(got).toEqual([[80, 80], [0, 0], ASKS]);
    }, 120_000);

    it("one order with one of each kind", async () => {
      const s = await seed([STAMPED, STAMPED, TAKEN], { on: false });
      await takenOff(s, { 0: null, 1: null });
      await addAgain(s, again(STAMPED));
      await addOld(s, again(STAMPED), 1);
      await send(s);
      const got = [await give(s, 41), await give(s, 41, undefined, 1)];
      expect(got).toEqual([
        [80, 80],
        [80, 80],
      ]);
    }, 120_000);

    it("two returns at once cannot both use the allowance", async () => {
      const s = await broughtBack();
      await give(s, 40);
      const both = await Promise.allSettled([capture(s, dtoOf(s, 40)), capture(s, dtoOf(s, 40))]);
      expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(await credited(s)).toBe(80);
    }, 120_000);

    /** A dead invoice did bill its goods: credited as on master. TO FILL from the first run on master. */
    const MASTER_DEAD: Record<string, unknown> = {
      false: [48, 48], // master 048346dee1
      true: "fill from master",
    };

    it.each([false, true])(
      "dead invoice, pack cleared, full return = what master credits (taken off and added again: %s)",
      async (retyped) => {
        const made = await sale({
          qty: 48,
          price: 12,
          count: 48,
          boxes: 4,
          pack: 12,
          subtotal: 48,
        });
        const where = { tenantId: made.tenantId };
        await h.prisma.invoiceItem.deleteMany({ where });
        await h.prisma.invoice.deleteMany({ where });
        await h.prisma.orderItem.updateMany({ where, data: { invoicedQty: 0 } });
        const bill = async (items: { orderItemId: string; qty: number }[]) => {
          await as(made, () => h.invoicesService.createPartialFromOrder(made.order.id, { items }));
          const all = await h.prisma.invoice.findMany({ where, orderBy: { createdAt: "asc" } });
          return all[all.length - 1];
        };
        const live = await bill([
          { orderItemId: made.ids[0], qty: 24 },
          { orderItemId: made.ids[1], qty: 5 },
        ]);
        const dead = await bill([{ orderItemId: made.ids[0], qty: 24 }]);
        const s: Seeded = { ...made, invoice: live };
        await send(s);
        await as(s, () => h.invoicesService.voidInvoice(dead.id, s.principal()));
        if (retyped) {
          await takenOff(s);
          await addAgain(s, { qty: 24, unitPrice: 12, boxes: 2, pieces: 0 }); // left in draft: master refuses to send it
        }
        await h.prisma.product.update({
          where: { id: s.products[0] },
          data: { unitsPerBox: null },
        });
        expect(await give(s, 48)).toEqual(MASTER_DEAD[String(retyped)]);
      },
      120_000,
    );

    it("an ordinary sale stays as on master: 41 of 40 is 82.00, one more asks", async () => {
      const s = await sale();
      await invoiceTo(s, "DRAFT");
      await send(s);
      const got = [await give(s, 41), await give(s, 1)];
      expect(got).toEqual([[82, 82], ASKS]);
    }, 120_000);

    it("the mark is written with the line: no mark, no save", async () => {
      const s = await sale();
      await takenOff(s);
      const sql = (q: string) => h.prisma.$executeRawUnsafe(q);
      await sql(
        `CREATE FUNCTION w3158_no_mark() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'mark refused'; END $$`,
      );
      await sql(
        `CREATE TRIGGER w3158_no_mark BEFORE INSERT ON "AuditLog" FOR EACH ROW WHEN (NEW.action = 'ORDER_LINE_BROUGHT_BACK') EXECUTE FUNCTION w3158_no_mark()`,
      );
      try {
        await expect(addAgain(s, { qty: 40 })).rejects.toThrow();
        expect(await figures(s)).toEqual(["CANCELLED 0/40"]);
      } finally {
        await sql(`DROP TRIGGER w3158_no_mark ON "AuditLog"`);
        await sql(`DROP FUNCTION w3158_no_mark()`);
      }
      await addAgain(s, { qty: 40 });
      expect(await marks(s)).toBe(1);
    }, 120_000);
  });
});
