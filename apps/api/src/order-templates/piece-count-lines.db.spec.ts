/**
 * W-3898 PR 1 (money), real Postgres. Acme Soda was sold one by one at 0.50; standing order and recurring invoice say 10.
 * It then got a box of 24 at 12.00. A line marked "Piece" still means 10 pieces: 0 boxes and 10 pieces, 5.00, 10 off the
 * shelf. On master the mark is ignored: 10 boxes, 120.00, 240 off the shelf. A line without the mark keeps today's figures.
 * Nobody writes the mark yet, so the rows are seeded with it. SAFETY: throwaway `qa-w3898-<run>-<n>` tenants.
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
import { describeDb } from "../common/testing/db-spec";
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
        { provide: PrismaService, useValue: h.prisma },
        { provide: TenantContextService, useValue: h.tenantCtx },
        { provide: InvoicesService, useValue: h.invoicesService },
        { provide: OrdersService, useValue: h.orders },
        { provide: FeatureConfigService, useValue: h.orders.featureConfig },
        { provide: NotificationsService, useValue: { sendToUser: async () => 1 } },
        { provide: EntitlementsService, useValue: { hasFlag: async () => true } },
        { provide: SellingRestrictionsService, useValue: restrictions },
      ],
    }).compile();
    recurring = moduleRef.get(RecurringInvoicesService);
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
});
