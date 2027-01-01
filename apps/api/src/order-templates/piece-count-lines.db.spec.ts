/**
 * W-3898 (money), real Postgres. Acme Soda was sold one by one at 0.50; standing order and recurring invoice say 10.
 * It then got a box of 24 at 12.00. A line marked "Piece" still means 10 pieces: 0 boxes and 10 pieces, 5.00, 10 off the
 * shelf. On master the mark is ignored: 10 boxes, 120.00, 240 off the shelf. A line without the mark keeps today's figures.
 * The last block writes the mark as the product save does: the box size's prices answered "for one piece". SAFETY: throwaway `qa-w3898-<run>-<n>` tenants.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { RegulatedVisibilityService } from "../buyer/regulated-visibility.service";
import { readAuditHistory } from "../audit/audit-history-query";
import { describeDb } from "../common/testing/db-spec";
import { VariantResolutionService } from "../import/variant-resolution.service";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "../invoices/correction/testing/invoice-led-db-harness";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";
import { InvoicesService } from "../invoices/invoices.service";
import { NotificationsService } from "../notifications/notifications.service";
import { OrdersService } from "../orders/orders.service";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { ProductFamiliesService } from "../products/product-families.service";
import { ProductsService } from "../products/products.service";
import { RecurringInvoicesService } from "../recurring-invoices/recurring-invoices.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OrderTemplatesService } from "./order-templates.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const STOCK = 1000;
const MARK = "Piece";
type Line = { qty: number; unitLabel?: string | null };

describeDb("W-3898: a line that counts pieces, after the product got a box size", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let templates: OrderTemplatesService;
  let recurring: RecurringInvoicesService;
  let products: ProductsService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const restrictions = {
      getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
      assertLinesSellable: async () => undefined,
      checkLinesSellable: async () => ({ outcome: "ALLOW", reasons: [] }),
      restrictedProductIdsFor: async () => new Set<string>(),
    };
    h.orders.policies = new PolicyService(h.prisma as never);
    h.orders.sellingRestrictions = restrictions;
    templates = new OrderTemplatesService(
      h.prisma,
      h.tenantCtx,
      h.orders,
      { checkAuthorized: async () => ({ blocked: [] }) } as never,
      { sendToCustomer: async () => undefined, sendToUser: async () => 1 } as never,
      { get: async () => "0" } as never, // settings.taxRate: 0%
      restrictions as never,
      { read: async () => "off" } as never,
      new RegulatedVisibilityService(h.prisma),
    );
    const moduleRef = await Test.createTestingModule({
      providers: [
        RecurringInvoicesService,
        ProductsService,
        { provide: PrismaService, useValue: h.prisma },
        { provide: TenantContextService, useValue: h.tenantCtx },
        { provide: InvoicesService, useValue: h.invoicesService },
        { provide: OrdersService, useValue: h.orders },
        { provide: FeatureConfigService, useValue: h.orders.featureConfig },
        { provide: NotificationsService, useValue: { sendToUser: async () => 1 } },
        { provide: EntitlementsService, useValue: { hasFlag: async () => true } },
        { provide: SellingRestrictionsService, useValue: restrictions },
      ],
    })
      .useMocker(() => ({
        // what a product save asks of the modules it doesn't change here: nothing is on, nothing is listed
        get: async () => null,
        getAll: async () => ({}),
        hasAddon: async () => false,
        presignedUrls: async () => [],
        emitProductUpdated: () => undefined,
      }))
      .compile();
    recurring = moduleRef.get(RecurringInvoicesService);
    products = moduleRef.get(ProductsService);
  }, 120_000);

  afterAll(async () => {
    const w = { where: { tenantId: { in: tenantIds } } };
    await h.prisma.orderTemplateItem.deleteMany(w);
    await h.prisma.orderTemplate.deleteMany(w);
    await h.prisma.recurringInvoiceItem.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.recurringInvoice.deleteMany(w);
    await h.prisma.numberingSequence.deleteMany(w);
    await h.prisma.customerUnitPrice.deleteMany(w);
    await deleteTestTenants(h.prisma, tenantIds);
    await h.prisma.$disconnect();
  }, 120_000);

  /** One customer and Acme Soda: a box of 24 at 12.00 unless told otherwise. */
  async function seed(o: { size?: number | null; price?: number; levy?: number } = {}) {
    const p = h.prisma;
    const slug = assertTestTenant(
      `qa-w3898-${RUN}-${tenantIds.length + 1}`,
      "piece-count-lines.db.spec.ts",
    );
    const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(tenantId);
    const user = async (role: "CUSTOMER" | "OPERATOR") => {
      const name = `${role.toLowerCase()}-${slug}`;
      const { id } = await p.user.create({
        data: { email: `${name}@example.invalid`, username: name, role, tenantId },
      });
      return { sub: id, username: name, role, status: "ACTIVE", tenantId } as unknown as JwtPayload;
    };
    const buyer = await user("CUSTOMER");
    const staff = await user("OPERATOR");
    const customer = await p.customer.create({
      data: { userId: buyer.sub, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const category = o.levy
      ? await p.trackedCategory.create({
          data: {
            tenantId,
            name: `Levy ${slug}`,
            taxType: "EXCISE_PER_UNIT",
            rate: o.levy,
            priceIncludesTax: false,
          } as never,
        })
      : null;
    const product = await p.product.create({
      data: {
        tenantId,
        name: `Acme Soda ${slug}`,
        unit: "bottle",
        pricePerUnit: o.price ?? 12,
        unitsPerBox: o.size === undefined ? 24 : o.size,
        currentStock: STOCK,
        ...(category ? { trackedCategoryId: category.id } : {}),
      },
    });
    const as = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    const standing = (lines: Line[]) =>
      p.orderTemplate.create({
        data: {
          tenantId,
          customerId: customer.id,
          name: "Weekly",
          daysOfWeek: [1],
          createdByRole: "OPERATOR",
          itemsEditedByRole: "OPERATOR",
          items: { create: lines.map((l) => ({ ...l, tenantId, productId: product.id })) },
        },
      });
    const schedule = (lines: Array<Line & { price?: number }>) =>
      p.recurringInvoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          frequency: "MONTHLY",
          dayOfMonth: 1,
          nextRunAt: new Date("2026-07-01T00:00:00Z"),
          autoSend: true,
          items: {
            create: lines.map(({ price, ...l }) => ({
              ...l,
              tenantId,
              description: product.name,
              productId: product.id,
              unitPrice: price ?? 12,
            })),
          },
        },
      });
    return {
      tenantId,
      buyer,
      staff,
      customer,
      product,
      as,
      standing,
      schedule,
      generate: async (id: string) => {
        const { id: orderId } = (await as(() => templates.generateOrderForUser(id, staff))) as any;
        const order = await p.order.findUniqueOrThrow({
          where: { id: orderId },
          include: { lineItems: { orderBy: { position: "asc" } } },
        });
        return { total: Number(order.total), lines: order.lineItems.map(shape), order };
      },
      bill: async (id: string) => {
        const ri = await p.recurringInvoice.findUnique({
          where: { id },
          include: { items: true, customer: true },
        });
        await as(() => (recurring as any).generateInvoiceFromTemplate(ri));
        const invoice = await p.invoice.findFirstOrThrow({
          where: { tenantId },
          orderBy: { createdAt: "desc" },
          include: { items: true },
        });
        return { total: Number(invoice.total), lines: invoice.items.map(shape), invoice };
      },
      taken: async () =>
        STOCK -
        Number((await p.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock),
    };
  }
  const n = (v: unknown) => (v == null ? null : Number(v));
  const shape = (l: any) => ({
    qty: n(l.qty),
    boxes: n(l.boxes),
    pieces: n(l.pieces),
    size: n(l.unitsPerBox),
    subtotal: n(l.subtotal),
  });
  const TEN_PIECES = { qty: 10, boxes: 0, pieces: 10, size: 24, subtotal: 5 };
  const TEN_BOXES = { qty: 10, boxes: null, pieces: null, size: null, subtotal: 120 };

  describe("standing order", () => {
    it("10 marked, box of 24 at 12.00: 10 pieces, 5.00, 10 off the shelf (master: 120.00 and 240)", async () => {
      const s = await seed();
      const made = await s.generate((await s.standing([{ qty: 10, unitLabel: MARK }])).id);
      expect({ total: made.total, lines: made.lines, taken: await s.taken() }).toEqual({
        total: 5,
        lines: [TEN_PIECES],
        taken: 10,
      });
    });

    it("no mark: 10 boxes, 120.00, 240 off the shelf, as on master", async () => {
      const s = await seed();
      const made = await s.generate((await s.standing([{ qty: 10 }])).id);
      expect({ total: made.total, lines: made.lines, taken: await s.taken() }).toEqual({
        total: 120,
        lines: [TEN_BOXES],
        taken: 240,
      });
    });

    it("30 marked roll up to 1 box and 6 pieces at 15.00; a changed box of 12 at 6.00 still gives 5.00 for 10", async () => {
      const s = await seed();
      const made = await s.generate((await s.standing([{ qty: 30, unitLabel: MARK }])).id);
      expect(made.lines).toEqual([{ qty: 30, boxes: 1, pieces: 6, size: 24, subtotal: 15 }]);
      const twelve = await seed({ size: 12, price: 6 });
      const next = await twelve.generate(
        (await twelve.standing([{ qty: 10, unitLabel: MARK }])).id,
      );
      expect([next.total, await twelve.taken()]).toEqual([5, 10]);
    });

    it("the size is taken away again: 10 marked at 0.50 is 5.00", async () => {
      const s = await seed({ size: null, price: 0.5 });
      const made = await s.generate((await s.standing([{ qty: 10, unitLabel: MARK }])).id);
      expect([made.total, await s.taken()]).toEqual([5, 10]);
    });

    it("10 boxes and 10 pieces of one product stay two lines: 125.00, 250 off the shelf", async () => {
      const s = await seed();
      const made = await s.generate(
        (await s.standing([{ qty: 10 }, { qty: 10, unitLabel: MARK }])).id,
      );
      expect(made.total).toBe(125);
      expect(made.lines).toEqual([TEN_BOXES, TEN_PIECES]);
      expect(await s.taken()).toBe(250);
    });

    it("a 0.10 per piece levy is charged on 10 pieces: 1.00 (master: 24.00)", async () => {
      const s = await seed({ levy: 0.1 });
      const made = await s.generate((await s.standing([{ qty: 10, unitLabel: MARK }])).id);
      expect(Number(made.order.lineItems[0].categoryTaxAmount)).toBe(1);
      expect(made.total).toBe(6);
    });

    it("folds into the customer's open order: 2 boxes + 10 pieces = 29.00", async () => {
      const s = await seed();
      await s.generate((await s.standing([{ qty: 2 }])).id);
      const made = await s.generate((await s.standing([{ qty: 10, unitLabel: MARK }])).id);
      expect(await s.taken()).toBe(58);
      const open = await h.prisma.order.findMany({
        where: { tenantId: s.tenantId, status: "PENDING" },
      });
      expect(open.reduce((sum, o) => sum + Number(o.total), 0)).toBe(29);
      expect(made.total).toBe(29);
    });

    it("an edit keeps the mark, twice: 12 bills 6.00; without the mark an edit still counts boxes", async () => {
      const s = await seed();
      const t = await s.standing([{ qty: 10, unitLabel: MARK }]);
      const save = (qty: number, user = s.staff) =>
        s.as(() =>
          templates.updateForUser(
            t.id,
            { items: [{ productId: s.product.id, qty, unitLabel: MARK }] },
            user,
          ),
        );
      await save(11);
      const saved = (await save(12)) as any;
      expect(saved.items.map((i: any) => [i.qty, i.unitLabel])).toEqual([[12, MARK]]);
      expect((await s.generate(t.id)).total).toBe(6);

      const plain = await seed();
      const u = await plain.standing([{ qty: 10 }]);
      const kept = (await plain.as(() =>
        templates.updateForUser(
          u.id,
          { items: [{ productId: plain.product.id, qty: 12 }] },
          plain.staff,
        ),
      )) as any;
      expect(kept.items.map((i: any) => [i.qty, i.unitLabel])).toEqual([[12, null]]);
    });

    it("a buyer's own edit of a marked line is judged in pieces: 60,000 is under the 100,000 limit", async () => {
      const s = await seed();
      const t = await s.standing([{ qty: 10, unitLabel: MARK }]);
      const edit = (qty: number) =>
        s.as(() =>
          templates.updateForUser(
            t.id,
            { items: [{ productId: s.product.id, qty, unitLabel: MARK }] },
            s.buyer,
          ),
        );
      await expect(edit(60_000)).resolves.toBeTruthy(); // 60,000 x 24 = 1,440,000 on master: refused
    });

    it("2 boxes and 10 pieces of one product stay what they are after an edit: 29.00 (it was 1.00 + 5.00)", async () => {
      const s = await seed();
      const t = await s.standing([{ qty: 2 }, { qty: 10, unitLabel: MARK }]);
      const items = [
        { productId: s.product.id, qty: 2, notes: "leave at the door" },
        { productId: s.product.id, qty: 10, unitLabel: MARK },
      ];
      const saved = (await s.as(() => templates.updateForUser(t.id, { items }, s.staff))) as any;
      expect(saved.items.map((i: any) => [i.qty, i.unitLabel]).sort()).toEqual([
        [10, MARK],
        [2, null],
      ]);
      expect((await s.generate(t.id)).total).toBe(29);
      expect(await s.taken()).toBe(58);
    });

    it("a second window that still shows 11 pieces saves 11 pieces after the line was removed: 5.50 (it was 132.00)", async () => {
      const s = await seed();
      const t = await s.standing([{ qty: 10, unitLabel: MARK }]);
      await h.prisma.orderTemplateItem.deleteMany({ where: { templateId: t.id } });
      const items = [{ productId: s.product.id, qty: 11, unitLabel: MARK }];
      await s.as(() => templates.updateForUser(t.id, { items }, s.staff));
      expect((await s.generate(t.id)).total).toBe(5.5);
      expect(await s.taken()).toBe(11);
    });

    it("a page that sends no reading, and a line added alone, count boxes as on master", async () => {
      const s = await seed();
      const t = await s.standing([{ qty: 10, unitLabel: MARK }]);
      const added = await s.as(() =>
        templates.addItemForUser(t.id, { productId: s.product.id, qty: 2 }, s.staff),
      );
      expect(added.unitLabel).toBeNull();
      const items = [{ productId: s.product.id, qty: 10 }];
      const saved = (await s.as(() => templates.updateForUser(t.id, { items }, s.staff))) as any;
      expect(saved.items.map((i: any) => [i.qty, i.unitLabel])).toEqual([[10, null]]);
    });
  });

  it("a promotion counts the pieces of a marked line", async () => {
    const s = await seed();
    const t = await s.standing([{ qty: 12, unitLabel: MARK }]);
    h.orders.promotionsService = {
      activeForCatalog: async () => [
        { id: "p", type: "PERCENT", value: 10, scope: "PRODUCTS", productIds: [s.product.id] },
      ],
    };
    try {
      expect((await s.generate(t.id)).total).toBe(5.4); // 12 pieces of 24 at 12.00, less 10%
    } finally {
      h.orders.promotionsService = { activeForCatalog: async () => [] };
    }
  });

  describe("recurring invoice", () => {
    it("10 marked at 12.00 a box bills 5.00 as 10 pieces (master: 120.00)", async () => {
      const s = await seed();
      const made = await s.bill((await s.schedule([{ qty: 10, unitLabel: MARK }])).id);
      expect([made.total, made.lines]).toEqual([5, [TEN_PIECES]]);
    });

    it("no mark: 10 boxes, 120.00, as on master", async () => {
      const s = await seed();
      const made = await s.bill((await s.schedule([{ qty: 10 }])).id);
      expect([made.total, made.lines]).toEqual([
        120,
        [{ qty: 240, boxes: 10, pieces: 0, size: 24, subtotal: 120 }],
      ]);
    });

    it("runs as a sale when the business sells from the invoice: 5.00 and 10 off the shelf (master: 120.00, none)", async () => {
      const s = await seed();
      h.switchOn.add(s.tenantId);
      await h.prisma.tenantFeatureConfig.create({
        data: {
          tenantId: s.tenantId,
          featureKey: INVOICE_EDIT_MOVES_STOCK_KEY,
          mode: "on",
          reason: "DB spec",
        },
      });
      const made = await s.bill((await s.schedule([{ qty: 10, unitLabel: MARK }])).id);
      expect([made.total, made.lines, await s.taken()]).toEqual([5, [TEN_PIECES], 10]);
    });

    it("an edit keeps the mark, twice: 12 bills 6.00", async () => {
      const s = await seed();
      const ri = await s.schedule([{ qty: 10, unitLabel: MARK }]);
      const save = (qty: number) =>
        s.as(() =>
          recurring.update(
            ri.id,
            {
              items: [
                {
                  description: s.product.name,
                  productId: s.product.id,
                  qty,
                  unitPrice: 12,
                  unitLabel: MARK,
                },
              ],
            },
            s.staff,
          ),
        );
      await save(11);
      const saved = (await save(12)) as any;
      expect(saved.items.map((i: any) => [Number(i.qty), i.unitLabel])).toEqual([[12, MARK]]);
      expect((await s.bill(ri.id)).total).toBe(6);
    });

    it("a note-only edit leaves 2 boxes and 10 pieces of one product as they are: 29.00 (it was 6.00)", async () => {
      const s = await seed();
      const ri = await s.schedule([{ qty: 2 }, { qty: 10, unitLabel: MARK }]);
      const line = { description: s.product.name, productId: s.product.id, unitPrice: 12 };
      const items = [
        { ...line, qty: 2 },
        { ...line, qty: 10, unitLabel: MARK },
      ];
      await s.as(() => recurring.update(ri.id, { notes: "Back door", items }, s.staff));
      expect((await s.bill(ri.id)).total).toBe(29);
    });
  });

  /** The owner's question (PR 2a): a box of 24 is made, and the 0.50 was for one piece. */
  describe("the box size changes and the prices are answered", () => {
    type Save = Record<string, unknown>;
    const entitlements = () => h.orders.entitlements as Record<string, unknown>;
    afterEach(() => {
      delete entitlements().hasFlagStrict;
    });
    async function shop(o: { size?: number | null; price?: number } = {}) {
      const s = await seed({ size: o.size ?? null, price: o.price ?? 0.5 });
      const admin = { ...s.staff, role: "TENANT_ADMIN" } as JwtPayload;
      const save = (dto: Save, viewer: JwtPayload = admin) =>
        s.as(() =>
          products.update(s.product.id, { packReading: "piece", ...dto } as never, {
            packPrecondition: "internal",
            costVia: "STAFF",
            actorId: viewer.sub,
            viewer,
          }),
        ) as Promise<Record<string, any>>;
      const p = h.prisma;
      const where = { productId: s.product.id };
      const typed = (price: number, unitRef = "pack") =>
        p.customerUnitPrice.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customer.id,
            productId: s.product.id,
            unitRef,
            price,
          },
        });
      return {
        ...s,
        save,
        admin,
        piece: (unitsPerBox: number | null) => save({ unitsPerBox, priceAnswer: "piece" }),
        typed,
        /** The customer's own box price, in a business where it counts. */
        agreed: (price: number) => {
          entitlements().hasFlagStrict = async () => true;
          return typed(price);
        },
        /** Retail, levels 2 and 3, then each customer's own box price. */
        prices: async () => {
          const r = await p.product.findUniqueOrThrow({ where: { id: s.product.id } });
          const own = await p.customerUnitPrice.findMany({ where: { ...where, unitRef: "pack" } });
          return [r.pricePerUnit, r.priceTier2, r.priceTier3, ...own.map((c) => c.price)].map(n);
        },
        lists: async () => ({
          standing: (await p.orderTemplateItem.findMany({ where, orderBy: { qty: "asc" } })).map(
            (i) => [i.qty, i.unitLabel],
          ),
          recurring: (
            await p.recurringInvoiceItem.findMany({ where, orderBy: { qty: "asc" } })
          ).map((i) => [Number(i.qty), i.unitLabel, Number(i.unitPrice)]),
        }),
        levels: (data: Record<string, number>) =>
          p.product.update({ where: { id: s.product.id }, data }),
      };
    }

    it("for one piece: 0.50 / 0.45 / 0.40 become 12.00 / 10.80 / 9.60, a blank level stays blank, one box bills 12.00", async () => {
      const s = await shop();
      await s.levels({ priceTier2: 0.45 });
      await s.typed(0.4);
      const unit = await h.prisma.productUnit.create({
        data: {
          tenantId: s.tenantId,
          productId: s.product.id,
          label: "Six",
          factorToBase: 6,
          price: 3,
        },
      });
      await s.typed(2.9, unit.id);
      const saved = await s.piece(24);
      expect(await s.prices()).toEqual([12, 10.8, 0, 9.6]);
      expect(saved.priceReading).toBe("piece");
      // a unit with its own price says its own size: it stays, and so does a customer's price for it
      const six = await h.prisma.productUnit.findUniqueOrThrow({ where: { id: unit.id } });
      const cell = await h.prisma.customerUnitPrice.findFirstOrThrow({
        where: { productId: s.product.id, unitRef: { not: "pack" } },
      });
      expect([Number(six.price), Number(cell.price)]).toEqual([3, 2.9]);
      await h.prisma.customerUnitPrice.deleteMany({ where: { productId: s.product.id } });
      expect((await s.generate((await s.standing([{ qty: 1 }])).id)).total).toBe(12);
      const lines = await h.prisma.auditLog.findMany({
        where: { entityId: s.product.id, entityType: "Product" },
      });
      expect(lines.map((l) => l.action).sort()).toEqual([
        "product.customer-price-changed-part",
        "product.pack_introduced",
        "product.price-changed",
        "product.prices-per-piece",
      ]);
    });

    it.each([
      ["no answer, as a page from before sends it", {}],
      ["for a box", { priceAnswer: "box" }],
    ])("%s: every price, list and amount is today's", async (_name, answer) => {
      const s = await shop();
      await s.levels({ priceTier2: 0.45 });
      await s.typed(0.4);
      const t = await s.standing([{ qty: 10 }]);
      const ri = await s.schedule([{ qty: 10, price: 0.5 }]);
      const saved = await s.save({ unitsPerBox: 24, ...answer });
      expect([saved.priceReading, await s.prices()]).toEqual(["box", [0.5, 0.45, 0, 0.4]]);
      expect(await s.lists()).toEqual({ standing: [[10, null]], recurring: [[10, null, 0.5]] });
      expect([(await s.generate(t.id)).total, await s.taken()]).toEqual([5, 240]);
      expect((await s.bill(ri.id)).total).toBe(5);
      const plain = await s.save({ description: "Cold" });
      expect(plain).not.toHaveProperty("priceReading");
    });

    it("10 on a standing order stays 10 pieces: 5.00 and 10 off the shelf (it was 240)", async () => {
      const s = await shop();
      const t = await s.standing([{ qty: 10 }]);
      await s.piece(24);
      const made = await s.generate(t.id);
      expect([made.total, made.lines, await s.taken()]).toEqual([5, [TEN_PIECES], 10]);
    });

    it("a recurring line with its own price keeps it: 10 at 0.48 is 4.80, and 2.5 at 0.50 is 1.25", async () => {
      const s = await shop();
      const own = await s.schedule([{ qty: 10, price: 0.48 }]);
      const half = await s.schedule([{ qty: 2.5, price: 0.5 }]);
      await s.piece(24);
      expect((await s.lists()).recurring).toEqual([
        [2.5, MARK, 12],
        [10, MARK, 11.52],
      ]);
      const made = await s.bill(own.id);
      expect([made.total, made.lines]).toEqual([4.8, [{ ...TEN_PIECES, subtotal: 4.8 }]]);
      expect((await s.bill(half.id)).total).toBe(1.25);
    });

    it.each([
      ["24 becomes 12", 12, 6, 5.5],
      ["the size is removed", null, 0.5, 0.46],
    ])(
      "%s: 10 boxes become 240 pieces and every list keeps its amount",
      async (_name, size, price, own) => {
        const s = await shop({ size: 24, price: 12 });
        const t = await s.standing([{ qty: 10 }]);
        const mixed = await s.standing([{ qty: 1 }, { qty: 10, unitLabel: MARK }]);
        const ri = await s.schedule([{ qty: 10, price: 12 }]);
        const half = await s.schedule([{ qty: 2.5, price: 12 }]);
        const agreed = await s.schedule([{ qty: 1, price: 11 }]);
        await s.piece(size);
        expect((await s.prices())[0]).toBe(price);
        expect(await s.lists()).toEqual({
          standing: [
            [10, MARK],
            [24, MARK],
            [240, MARK],
          ],
          recurring: [
            [24, MARK, own],
            [60, MARK, price],
            [240, MARK, price],
          ],
        });
        expect([(await s.generate(t.id)).total, await s.taken()]).toEqual([120, 240]);
        expect([(await s.bill(ri.id)).total, (await s.bill(half.id)).total]).toEqual([120, 30]);
        // 11.00 for 24 is 0.4583 a piece: with no box left, 24 pieces at whole cents are 11.04
        expect((await s.bill(agreed.id)).total).toBe(size ? 11 : 11.04);
        expect((await s.generate(mixed.id)).total).toBe(137); // folds into the open order: 120 + 12 + 5
      },
    );

    it("a second press converts nothing, an unchanged price sent along is not a typed one, a typed one stays", async () => {
      const s = await shop();
      await s.levels({ priceTier2: 0.45 });
      await s.save({
        unitsPerBox: 24,
        priceAnswer: "piece",
        pricePerUnit: "0.50",
        priceTier2: "11.00",
      });
      expect(await s.prices()).toEqual([12, 11, 0]);
      const again = await s.piece(24);
      expect([again.priceReading, await s.prices()]).toEqual([undefined, [12, 11, 0]]);
    });

    it("two presses at once convert once, on the lists too", async () => {
      const s = await shop({ size: 24, price: 12 });
      await s.standing([{ qty: 10 }]);
      await s.schedule([{ qty: 10, price: 12 }]);
      await Promise.all([s.piece(12), s.piece(12)]);
      expect((await s.prices())[0]).toBe(6);
      expect(await s.lists()).toEqual({ standing: [[240, MARK]], recurring: [[240, MARK, 6]] });
    });

    it("a price that can't be stored changes nothing at all", async () => {
      const s = await shop();
      await s.typed(0.4);
      await s.standing([{ qty: 10 }]);
      await s.schedule([{ qty: 1, price: 9_000_000 }]);
      const before = [await s.prices(), await s.lists()];
      await expect(s.piece(24)).rejects.toMatchObject({
        response: { code: "PACK_CONVERSION_TOO_LARGE" },
      });
      expect([await s.prices(), await s.lists()]).toEqual(before);
      const row = await h.prisma.product.findUniqueOrThrow({ where: { id: s.product.id } });
      expect(row.unitsPerBox).toBeNull();
    });

    it("a person without price rights: saved, and every price stays as it is", async () => {
      const s = await shop();
      await h.prisma.user.update({
        where: { id: s.staff.sub },
        data: { deniedPermissionGroups: ["PRICING"] },
      });
      const saved = await s.save({ unitsPerBox: 24, priceAnswer: "piece" }, s.staff);
      expect([saved.priceReading, (await s.prices())[0]]).toEqual(["box", 0.5]);
    });

    it("open orders and draft invoices keep their lines", async () => {
      const s = await shop();
      const made = await s.generate((await s.standing([{ qty: 10 }])).id);
      const bill = await s.bill((await s.schedule([{ qty: 10, price: 0.5 }])).id);
      await s.piece(24);
      const order = await h.prisma.order.findUniqueOrThrow({
        where: { id: made.order.id },
        include: { lineItems: true },
      });
      const invoice = await h.prisma.invoice.findUniqueOrThrow({
        where: { id: bill.invoice.id },
        include: { items: true },
      });
      expect([Number(order.total), order.lineItems.map(shape)]).toEqual([5, made.lines]);
      expect([Number(invoice.total), invoice.items.map(shape)]).toEqual([5, bill.lines]);
    });

    it.each([
      ["answered", false],
      ["answered, and the list saved again", true],
    ])("a run that loaded its lists before the size was %s: 5.00", async (_name, resaved) => {
      const s = await shop();
      const t = await s.standing([{ qty: 10 }]);
      const ri = await s.schedule([{ qty: 10, price: 0.5 }]);
      const loaded = {
        t: await h.prisma.orderTemplate.findUniqueOrThrow({
          where: { id: t.id },
          include: { items: true, customer: true },
        }),
        ri: await h.prisma.recurringInvoice.findUniqueOrThrow({
          where: { id: ri.id },
          include: { items: true, customer: true },
        }),
      };
      await s.piece(24);
      if (resaved) {
        const line = { productId: s.product.id, qty: 10, unitLabel: MARK };
        await s.as(() => templates.updateForUser(t.id, { items: [line] }, s.staff));
        const items = [{ ...line, description: s.product.name, unitPrice: 12 }];
        await s.as(() => recurring.update(ri.id, { items }, s.admin));
      }
      const order = (await s.as(() =>
        (templates as any).createOrderFromTemplate(loaded.t, new Date("2026-07-01"), true, true),
      )) as any;
      expect([Number(order.total), await s.taken()]).toEqual([5, 10]);
      const invoice = (await s.as(() =>
        (recurring as any).generateInvoiceFromTemplate(loaded.ri),
      )) as any;
      expect(Number(invoice.total)).toBe(5);
    });

    it("a remembered 12.60 for 24 is not taken for a box of 12: 6.00", async () => {
      const s = await shop({ size: 24, price: 12 });
      const sold = await s.generate((await s.standing([{ qty: 1 }])).id);
      await h.prisma.orderItem.updateMany({
        where: { orderId: sold.order.id },
        data: { unitPrice: 12.6, originalPrice: 12, priceType: "MANUAL", subtotal: 12.6 },
      });
      await h.prisma.order.update({ where: { id: sold.order.id }, data: { status: "DELIVERED" } });
      const before = await s.generate((await s.standing([{ qty: 1 }])).id);
      expect(before.total).toBe(12.6); // remembered, as on master
      await h.prisma.order.update({
        where: { id: before.order.id },
        data: { status: "DELIVERED" },
      });
      await s.piece(12);
      expect((await s.generate((await s.standing([{ qty: 1 }])).id)).total).toBe(6);
    });

    /** Runs `act` inside the next transaction, right after its first `model.method`. */
    function rightAfter(model: string, method: string, act: () => Promise<unknown>) {
      const real = h.prisma.tenantTransaction.bind(h.prisma) as (...a: unknown[]) => unknown;
      const over = (target: any, key: string, value: (v: any) => unknown) =>
        new Proxy(target, {
          get: (t, k) => {
            const v = t[k];
            if (k === key) return value(v.bind?.(t) ?? v);
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
      const hooked = (tx: any) =>
        over(tx, model, (delegate) =>
          over(delegate, method, (call) => async (args: unknown) => {
            const out = await call(args);
            await act();
            return out;
          }),
        );
      return jest
        .spyOn(h.prisma as any, "tenantTransaction")
        .mockImplementationOnce((fn: any, options: unknown) =>
          real((tx: unknown) => fn(hooked(tx)), options),
        );
    }

    const SIZES: Array<[string, number | null, number, number, number | null, number]> = [
      ["none to 24", null, 0.5, 0.4, 24, 4],
      ["24 to 12", 24, 12, 9.6, 12, 96],
      ["24 to none", 24, 12, 9.6, null, 96],
    ];
    it.each(SIZES)(
      "the customer's own price, %s, answered during the run's licence check: the amount of the list",
      async (_name, size, price, own, next, total) => {
        const s = await shop({ size, price });
        await s.agreed(own);
        const t = await s.standing([{ qty: 10 }]);
        jest
          .spyOn((templates as any).authGuard, "checkAuthorized")
          .mockImplementationOnce(async () => {
            await s.piece(next);
            return { blocked: [] };
          });
        expect((await s.generate(t.id)).total).toBe(total);
      },
    );

    it("the same, answered between the run's own reads: 4.00", async () => {
      const s = await shop();
      await s.agreed(0.4);
      const t = await s.standing([{ qty: 10 }]);
      const answer = jest.fn(() => s.piece(24));
      const spy = rightAfter("product", "findMany", answer);
      expect((await s.generate(t.id)).total).toBe(4);
      spy.mockRestore();
      expect(answer).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["24 to 12", 24, 12, [12], 6.3, 6, 6.3],
      ["none to 24", null, 0.5, [24], 12.6, 12, 12.6],
      ["24 to 12, and later 12 to 6", 24, 12, [12, 6], 6.3, 6, 3],
    ] as const)(
      "a special price typed after the answer on an older order, %s: the next order bills it while the box is that size",
      async (_name, size, price, answers, special, list, next) => {
        const s = await shop({ size, price });
        const { order } = await s.generate((await s.standing([{ qty: 1 }])).id);
        await s.piece(answers[0]);
        await h.prisma.orderItem.updateMany({
          where: { orderId: order.id },
          data: {
            unitPrice: special,
            originalPrice: list,
            priceType: "MANUAL",
            subtotal: special,
          },
        });
        await h.prisma.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } });
        if (answers[1]) await s.piece(answers[1]);
        expect((await s.generate((await s.standing([{ qty: 1 }])).id)).total).toBe(next);
      },
    );

    it.each([
      ["none to 24, with 48 boxes on the shelf", null, 0.5, 24, 0],
      ["24 to 12", 24, 12, 12, 0],
      ["24 to 12, last written by a server whose clock is a minute ahead", 24, 12, 12, 60_000],
    ] as const)(
      "the answer, %s, keeps the product's time it replaced, and every time read after it is later",
      async (_name, size, price, next, ahead) => {
        const s = await shop({ size, price });
        await s.schedule([{ qty: 10, price }]);
        const where = { id: s.product.id };
        const time = async () =>
          (await h.prisma.product.findUniqueOrThrow({ where })).updatedAt.getTime();
        await h.prisma.product.update({
          where,
          data: { currentStock: 48, updatedAt: new Date(Date.now() + ahead) },
        });
        const opened = await time();
        let other: Promise<unknown> | undefined;
        let landed = false;
        // another save of the product: it takes its time now, waits for the answer, and lands after it
        const spy = rightAfter("product", "findUniqueOrThrow", async () => {
          if (ahead || other) return; // the first read under the product's lock
          other = h.prisma.product
            .update({ where, data: { description: "New text" } })
            .finally(() => (landed = true));
          other.catch(() => undefined);
          for (let waits = 0; !waits && !landed;) {
            const [row] = await h.prisma.$queryRaw<Array<{ n: number }>>`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            waits = row.n;
          }
          expect(landed).toBe(false);
        });
        const saved = await s.save({
          unitsPerBox: next,
          priceAnswer: "piece",
          ...(size ? {} : { packReading: "box" }),
        });
        await other;
        spy.mockRestore();
        const row = await h.prisma.auditLog.findFirstOrThrow({
          where: { entityId: s.product.id, action: "product.prices-per-piece" },
        });
        const readAt = Date.parse((row.meta as { readAt: string }).readAt);
        expect(readAt).toBe(opened);
        expect(saved.updatedAt.getTime()).toBeGreaterThan(readAt);
        expect(await time()).toBeGreaterThan(readAt);
        // the case itself: the other save leaves a time from before the answer's own
        if (!ahead) expect(await time()).toBeLessThan(saved.updatedAt.getTime());
      },
    );

    it.each(["recurringInvoiceItem", "orderTemplateItem"])(
      "a list saved at the same moment as the answer (%s): both are saved",
      async (model) => {
        const s = await shop({ size: 24, price: 12 });
        const line = { productId: s.product.id, qty: 10 };
        const t = await s.standing([{ qty: 10 }]);
        const ri = await s.schedule([{ qty: 10, price: 12 }]);
        let answer: Promise<unknown> | undefined;
        const spy = rightAfter(model, "deleteMany", async () => {
          let settled = false;
          answer = s.piece(12).finally(() => (settled = true));
          answer.catch(() => undefined);
          for (let waits = 0; !waits && !settled;) {
            const [row] = await h.prisma.$queryRaw<Array<{ n: number }>>`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            waits = row.n;
          }
        });
        const save = s.as<unknown>(() =>
          model === "orderTemplateItem"
            ? templates.updateForUser(t.id, { items: [line] }, s.staff)
            : recurring.update(
                ri.id,
                { items: [{ ...line, description: s.product.name, unitPrice: 12 }] },
                s.admin,
              ),
        );
        const saved = await Promise.allSettled([save]);
        const answered = await Promise.allSettled([answer]);
        spy.mockRestore();
        expect([...saved, ...answered].map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(await s.lists()).toEqual({ standing: [[240, MARK]], recurring: [[240, MARK, 6]] });
      },
    );

    /** W-3965: every other change of the size leaves a row of its own, so a remembered price can tell its box. */
    describe("the mark of a size that changed without that answer", () => {
      const marks = async (s: { product: { id: string } }) =>
        (
          await h.prisma.auditLog.findMany({
            where: {
              entityId: s.product.id,
              action: { in: ["product.box-size-changed", "product.prices-per-piece"] },
            },
            orderBy: { createdAt: "asc" },
          })
        ).map((r) => {
          const { from, to, inUse } = r.meta as Record<string, unknown>;
          return [r.action, { from, to, inUse }, r.userId];
        });
      const mark = (from: number, to: number, inUse: boolean) => [
        "product.box-size-changed",
        { from, to, inUse },
      ];

      it.each([
        ["nobody was asked", 24, 12, {}, mark(24, 12, false)],
        ["for a box", 24, 12, { priceAnswer: "box" }, mark(24, 12, false)],
        ["a first size", null, 24, {}, mark(1, 24, false)],
        ["the size is taken away", 24, null, {}, mark(24, 1, false)],
        [
          "for one piece: that answer's own row, and no mark",
          24,
          12,
          { priceAnswer: "piece" },
          ["product.prices-per-piece", { from: 24, to: 12, inUse: false }],
        ],
      ] as const)("the product page, %s: one row", async (_name, size, next, answer, row) => {
        const s = await shop({ size, price: 12 });
        await s.save({ unitsPerBox: next, ...answer });
        expect(await marks(s)).toEqual([[...row, s.staff.sub]]);
      });

      it("the variants table and Import's Finish setup: one row each, and none for the same size again", async () => {
        const s = await shop({ size: 24, price: 12 });
        const family = await h.prisma.product.create({
          data: {
            tenantId: s.tenantId,
            name: `Acme Family ${s.tenantId}`,
            unit: "bottle",
            pricePerUnit: 12,
            kind: "FAMILY",
          },
        });
        await h.prisma.product.update({
          where: { id: s.product.id },
          data: { kind: "VARIANT", parentProductId: family.id, variantName: "Lime" },
        });
        const families = new ProductFamiliesService(
          h.prisma as never,
          { emitProductUpdated: () => undefined } as never,
          { log: async () => undefined } as never,
          { getEffectiveMode: async () => "off" } as never,
        );
        const setup = new VariantResolutionService(h.prisma, products, {} as never);
        const table = (unitsPerBox: number) =>
          s.as(() =>
            families.updateVariants(
              family.id,
              { update: [{ id: s.product.id, unitsPerBox }] } as never,
              s.staff.sub,
            ),
          );
        const finish = (unitsPerBox: number) =>
          s.as(() => setup.completeSetup(s.product.id, { unitsPerBox }));
        await table(12);
        await table(12);
        await finish(6);
        await finish(6);
        expect((await marks(s)).map((r) => r.slice(0, 2))).toEqual([
          mark(24, 12, false),
          mark(12, 6, false),
        ]);
      });

      it.each([
        ["an order line that stores 12", "order", { unitsPerBox: 12 }, true],
        ["an invoice line that stores 12", "invoice", { unitsPerBox: 12 }, true],
        ["an order line that stores 24", "order", { unitsPerBox: 24 }, false],
        [
          "a line in its own unit",
          "order",
          { unitsPerBox: 12, unitLabel: "Dozen", boxes: 1 },
          false,
        ],
      ] as const)("inUse, %s: 24 to 12", async (_name, kind, data, inUse) => {
        for (const answer of ["box", "piece"]) {
          const s = await shop({ size: 24, price: 12 });
          const other = await shop({ size: 24, price: 12 });
          if (kind === "order") {
            const { order } = await s.generate((await s.standing([{ qty: 1 }])).id);
            await h.prisma.orderItem.updateMany({ where: { orderId: order.id }, data });
          } else {
            const { invoice } = await s.bill((await s.schedule([{ qty: 1 }])).id);
            await h.prisma.invoiceItem.updateMany({ where: { invoiceId: invoice.id }, data });
          }
          await s.save({ unitsPerBox: 12, priceAnswer: answer });
          await other.save({ unitsPerBox: 12, priceAnswer: answer });
          expect((await marks(s)).map((r) => r[1])).toEqual([{ from: 24, to: 12, inUse }]);
          expect((await marks(other)).map((r) => r[1])).toEqual([
            { from: 24, to: 12, inUse: false },
          ]);
        }
      });

      it.each([
        ["the same size again", 24, { unitsPerBox: 24 }],
        ["no box, and a box of 1", null, { unitsPerBox: 1 }],
        ["another field", 24, { description: "Cold" }],
      ])("no row: %s", async (_name, size, dto) => {
        const s = await shop({ size, price: 12 });
        await s.save(dto);
        expect(await marks(s)).toEqual([]);
      });

      it("no row when the save fails after it", async () => {
        const s = await shop({ size: 24, price: 12 });
        const spy = rightAfter("auditLog", "create", async () => {
          throw new Error("stopped");
        });
        await expect(s.save({ unitsPerBox: 12 })).rejects.toThrow("stopped");
        spy.mockRestore();
        expect(await marks(s)).toEqual([]);
        await s.save({ unitsPerBox: 12 });
        expect(await marks(s)).toHaveLength(1);
      });

      it("no amount moves: the special price typed for 24 bills as on master, 12.60", async () => {
        const s = await shop({ size: 24, price: 12 });
        const sold = await s.generate((await s.standing([{ qty: 1 }])).id);
        await h.prisma.orderItem.updateMany({
          where: { orderId: sold.order.id },
          data: { unitPrice: 12.6, originalPrice: 12, priceType: "MANUAL", subtotal: 12.6 },
        });
        await h.prisma.order.update({
          where: { id: sold.order.id },
          data: { status: "DELIVERED" },
        });
        await s.save({ unitsPerBox: 12, pricePerUnit: "6.00" });
        expect((await s.generate((await s.standing([{ qty: 1 }])).id)).total).toBe(12.6);
        expect(await marks(s)).toHaveLength(1);
      });

      it("the product's History says both sizes; Activity leaves the line out", async () => {
        const s = await shop({ size: 24, price: 12 });
        await s.save({ unitsPerBox: 12 });
        const read = (scope: object) =>
          readAuditHistory(h.prisma as never, {
            tenantId: s.tenantId,
            tenantContext: null,
            costVisible: false,
            ...scope,
          });
        const said = async (scope: object) =>
          (await read(scope)).entries.map((e) => [e.label, e.before, e.after]);
        expect(await said({ entity: { type: "Product", id: s.product.id } })).toEqual([
          ["Box size changed from 24 to 12", null, null],
        ]);
        expect(await said({ area: "PRICES" })).toEqual([]);
      });
    });
  });
});
