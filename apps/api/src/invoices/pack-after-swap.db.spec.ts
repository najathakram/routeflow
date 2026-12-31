/**
 * W-3855, real Postgres, real Orders and Invoices services: an order line swapped to a product with another pack takes
 * that pack on the invoice too, so the next price edit on the invoice bills the right boxes. A line that keeps its
 * product keeps the pack it was sold at, whatever the product says today.
 *
 * SAFETY: throwaway `qa-w3855-<run>-<n>` tenants approved by `assertTestTenant`; `afterAll` deletes exactly those.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { describeDb } from "../common/testing/db-spec";
import { latestEditRevisionNumber } from "../orders/order-revisions";
import { UpdateFromOrderService } from "./update-from-order";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "./correction/testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

/** A line as stored: [pieces, boxes, loose pieces, pack, price, amount]. */
type Figures = [number, number | null, number | null, number | null, number, number];
const TWELVE: Figures = [36, 3, 0, 12, 24, 72];
const SIX: Figures = [36, 6, 0, 6, 24, 144];

describeDb("W-3855: a swapped line takes the new product's pack on its invoice", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let db: any;
  const created: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    db = h.prisma;
  }, 120_000);
  afterAll(async () => {
    if (h) await deleteTestTenants(h.prisma, created);
    await h?.prisma.$disconnect();
  }, 120_000);

  const columns = ([qty, boxes, pieces, unitsPerBox, unitPrice, subtotal]: Figures) => ({
    ...{ qty, boxes, pieces, unitsPerBox, unitPrice, subtotal },
  });

  /** A confirmed order of one line of `line`, and three products at 24.00 a pack of 12 / 6 and 5.00 with no pack. */
  async function seed(line: Figures) {
    seq += 1;
    const slug = assertTestTenant(`qa-w3855-${RUN}-${seq}`, "pack-after-swap.db.spec.ts");
    const tenantId: string = (await db.tenant.create({ data: { slug, name: `Acme ${slug}` } })).id;
    created.push(tenantId);
    await db.tenantFeatureConfig.create({
      data: { tenantId, featureKey: "invoice_edit_before_delivery", mode: "on", reason: "test" },
    });
    const user = (role: string) =>
      db.user.create({
        data: { email: `${role}-${slug}@example.invalid`, username: role + slug, role, tenantId },
      });
    const staff = await user("TENANT_ADMIN");
    const customer = await db.customer.create({
      data: {
        ...{ userId: (await user("CUSTOMER")).id, businessName: "Acme Retail", contactName: "T" },
        tenantId,
      },
    });
    const product = async (name: string, unitsPerBox: number | null, pricePerUnit: number) =>
      (
        await db.product.create({
          data: { name, unit: "ea", unitsPerBox, pricePerUnit, currentStock: 500, tenantId },
        })
      ).id as string;
    const ids = {
      twelve: await product("Acme crate of 12", 12, 24),
      six: await product("Acme crate of 6", 6, 24),
      loose: await product("Acme tray", null, 5),
      five: await product("Acme repacked", 5, 40),
    };
    const from = ({ 12: "twelve", 6: "six", 2: "five" } as const)[line[3] as 12 | 6 | 2];
    const total = line[5];
    const order = await db.order.create({
      data: { tenantId, customerId: customer.id, status: "CONFIRMED", subtotal: total, total },
    });
    const stored = { tenantId, productId: ids[from], ...columns(line) };
    const item = await db.orderItem.create({
      data: { ...stored, orderId: order.id, status: "PENDING", invoicedQty: line[0] },
    });
    await h.bookSale(tenantId, order.id, [{ productId: ids[from], qty: line[0] }]);
    const principal: any = {
      ...{ sub: staff.id, username: "a", role: "TENANT_ADMIN", status: "ACTIVE" },
      ...{ forcePasswordChange: false, tenantId, tenantSlug: slug },
    };
    return { tenantId, ids, order, item, stored, customer, principal };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The order's invoice, one row for each of `rows`. */
  const invoiceOf = (s: Seeded, rows: object[] = [{}], status = "DRAFT") =>
    db.invoice.create({
      data: {
        ...{ tenantId: s.tenantId, customerId: s.customer.id, orderId: s.order.id, status },
        invoiceNumber: `INV-W3855-${RUN}-${seq}`,
        subtotal: s.stored.subtotal,
        total: s.stored.subtotal,
        items: {
          create: rows.map((row, position) => ({
            ...{ ...s.stored, orderItemId: s.item.id, description: "line", position, ...row },
          })),
        },
      },
    });

  const byOrder = (s: Seeded, change: object, more: object = {}) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [{ id: s.item.id, ...change }], ...more },
        s.principal,
      ),
    );
  const swap = (s: Seeded, to: keyof Seeded["ids"], count: object, more?: object) =>
    byOrder(s, { substituteProductId: s.ids[to], ...count }, more);

  /** The invoice page's Save: the invoice's lines as stored, with `change` typed on each. */
  async function byInvoice(s: Seeded, change: object) {
    const inv = await db.invoice.findFirstOrThrow({
      where: { orderId: s.order.id },
      include: { items: { orderBy: { position: "asc" } } },
    });
    const items = inv.items.map((r: any) => ({
      ...{ id: r.id, productId: r.productId, description: r.description, qty: Number(r.qty) },
      ...(r.boxes == null ? {} : { boxes: r.boxes, pieces: r.pieces ?? 0 }),
      unitPrice: Number(r.unitPrice),
      ...change,
    }));
    const dto: any = {
      ...{ items, expectedUpdatedAt: inv.updatedAt.toISOString() },
      expectedOrderRevisionNumber: await latestEditRevisionNumber(db, s.order.id),
    };
    await h.tenantCtx.run(s.tenantId, () => h.invoicesService.update(inv.id, dto, s.principal));
  }

  const figures = (r: any): Figures => [
    ...([Number(r.qty), r.boxes, r.pieces, r.unitsPerBox] as [number, number, number, number]),
    ...([Number(r.unitPrice), Number(r.subtotal)] as [number, number]),
  ];
  /** The order's line and total, and the invoice's lines and total. */
  async function books(s: Seeded) {
    const where = { orderId: s.order.id };
    const order = await db.order.findUniqueOrThrow({
      where: { id: s.order.id },
      include: { lineItems: true },
    });
    const inv = await db.invoice.findFirstOrThrow({
      where,
      include: { items: { orderBy: { position: "asc" } } },
    });
    return {
      order: [...order.lineItems.map(figures), Number(order.total)],
      invoice: [...inv.items.map(figures), Number(inv.total)],
    };
  }
  const both = (line: Figures) => ({ order: [line, line[5]], invoice: [line, line[5]] });

  const toSix = { qty: 36, boxes: 6, pieces: 0 };
  /** The state a swap leaves behind when the invoice did not follow it: the order's line is the pack of 6. */
  const swappedOnOrderOnly = async (s: Seeded) => {
    const data = { ...columns(SIX), productId: s.ids.six, unitLabel: null };
    await db.orderItem.update({ where: { id: s.item.id }, data });
    await db.order.update({ where: { id: s.order.id }, data: { subtotal: 144, total: 144 } });
  };
  const updateFromOrder = (s: Seeded) =>
    h.tenantCtx.run(s.tenantId, async () => {
      const { id } = await db.invoice.findFirstOrThrow({ where: { orderId: s.order.id } });
      const service = new UpdateFromOrderService(h.prisma, h.invoicesService);
      const choices = { [(await service.preview(id)).rows[0].key]: "USE_ORDER" as const };
      const p = await service.preview(id, choices);
      const seen = {
        expectedNewTotal: p.newInvoiceTotal!,
        expectedOrderTotal: p.orderTotalAfter!,
      };
      const body = { choices, expectedUpdatedAt: p.updatedAt, ...seen };
      await service.apply(id, body, s.principal.sub);
    });
  const LOOSE: Figures = [36, null, null, null, 5, 180];
  const AT_23: Figures = [36, 6, 0, 6, 23, 138];

  interface Row {
    what: string;
    line: Figures;
    /** The invoice's rows, when it isn't one row like the order's line. */
    rows?: object[];
    status?: string;
    change: (s: Seeded) => Promise<unknown>;
    swapped: Figures;
    price: number;
    repriced: Figures;
  }
  const ROWS: Row[] = [
    {
      what: "a pack of 12 to a pack of 6",
      line: TWELVE,
      change: (s) => swap(s, "six", toSix),
      ...{ swapped: SIX, price: 23, repriced: AT_23 }, // before: 3 boxes of 12, 69.00
    },
    {
      what: "a pack of 6 to a pack of 12",
      line: SIX,
      change: (s) => swap(s, "twelve", { qty: 36, boxes: 3, pieces: 0 }),
      ...{ swapped: TWELVE, price: 23, repriced: [36, 3, 0, 12, 23, 69] }, // before: 138.00
    },
    {
      what: "3 boxes + 8 pcs of 12 to a pack of 6",
      line: [44, 3, 8, 12, 24, 88],
      change: (s) => swap(s, "six", { qty: 44, boxes: 7, pieces: 2 }),
      ...{ swapped: [44, 7, 2, 6, 24, 176], price: 23, repriced: [44, 7, 2, 6, 23, 168.67] },
    },
    {
      what: "a pack of 12 to a product with no pack",
      line: TWELVE,
      change: (s) => swap(s, "loose", { qty: 36 }),
      ...{ swapped: LOOSE, price: 4.5, repriced: [36, null, null, null, 4.5, 162] }, // before: pack 12 beside it
    },
    {
      what: "to a pack of 6 and back",
      line: TWELVE,
      change: async (s) => {
        await swap(s, "six", toSix);
        await swap(s, "twelve", { qty: 36, boxes: 3, pieces: 0 });
      },
      ...{ swapped: TWELVE, price: 23, repriced: [36, 3, 0, 12, 23, 69] },
    },
    {
      // the order page can't swap a Case line yet (W-3829): the order's line is written as that swap leaves it
      what: "a Case of 12 to a pack of 6",
      line: TWELVE,
      rows: [{ unitLabel: "Case" }],
      change: async (s) => {
        await swappedOnOrderOnly(s);
        const again = () =>
          h.invoicesService.reconcileOrderDraftInvoice(s.order.id, { basis: "order" });
        await h.tenantCtx.run(s.tenantId, again);
      },
      ...{ swapped: SIX, price: 23, repriced: AT_23 },
    },
    {
      what: "a sent invoice, taken back to a draft by the swap",
      line: TWELVE,
      status: "SENT",
      change: (s) => swap(s, "six", toSix, { ackSentRevert: true }),
      ...{ swapped: SIX, price: 23, repriced: AT_23 },
    },
    {
      what: "a draft brought in step with Update from order",
      line: TWELVE,
      change: async (s) => {
        await swappedOnOrderOnly(s);
        await updateFromOrder(s);
      },
      ...{ swapped: SIX, price: 23, repriced: AT_23 },
    },
    {
      what: "a line split over two rows of the draft",
      line: TWELVE,
      rows: [columns([12, 1, 0, 12, 24, 24]), columns([24, 2, 0, 12, 24, 48])],
      change: (s) => swap(s, "six", toSix),
      ...{ swapped: SIX, price: 23, repriced: AT_23 },
    },
  ];
  it.each(ROWS)(
    "$what: the invoice bills what the order says, and still after a new price on the invoice",
    async ({ line, rows, status, change, swapped, price, repriced }) => {
      const s = await seed(line);
      await invoiceOf(s, rows, status);
      await change(s);
      const after = await books(s);
      await byInvoice(s, { unitPrice: price });
      expect([after, await books(s)]).toEqual([both(swapped), both(repriced)]);
    },
    90_000,
  );

  it.each([
    ["its own pack", 2],
    ["no pack of its own", null],
  ] as const)(
    "guard: 11 boxes sold at a pack of 2, 5 on the product today, an order line with %s: every save keeps the 2",
    async (_what, unitsPerBox) => {
      const s = await seed([22, 11, 0, 2, 40, 440]);
      await invoiceOf(s);
      await db.orderItem.update({ where: { id: s.item.id }, data: { unitsPerBox } });
      const billed = async () => {
        const { order, invoice } = await books(s);
        expect(order[1]).toBe(invoice[1]);
        return invoice;
      };
      const was = both([22, 11, 0, 2, 40, 440]).invoice;
      await byOrder(s, { notes: "Top shelf" });
      expect(await billed()).toEqual(was);
      await byInvoice(s, { notes: "Low shelf" });
      expect(await billed()).toEqual(was);
      await byInvoice(s, {});
      expect(await billed()).toEqual(was);
      await byOrder(s, { qty: 22, boxes: 11, pieces: 0 });
      expect(await billed()).toEqual(was);
      await byInvoice(s, { unitPrice: 41 });
      expect(await books(s)).toEqual(both([22, 11, 0, 2, 41, 451]));
    },
    90_000,
  );

  it("guard: a draft left with the wrong pack before this fix keeps its amount on a note and on an unchanged save", async () => {
    const s = await seed(SIX);
    await invoiceOf(s, [columns([36, 3, 0, 12, 24, 144])]);
    for (const change of [{ notes: "Top shelf" }, {}]) {
      // eslint-disable-next-line no-await-in-loop
      await byInvoice(s, change);
      // eslint-disable-next-line no-await-in-loop
      const { order, invoice } = await books(s);
      expect([order[1], invoice[1]]).toEqual([144, 144]);
    }
  }, 90_000);
});
