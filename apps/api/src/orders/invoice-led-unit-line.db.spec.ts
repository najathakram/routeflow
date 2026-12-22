/**
 * IF-1S PR 6 (decision 2026-12-01, "PR 6 — unit lines"), real Postgres, with a REAL OrdersService over a REAL
 * InvoicesService: on an invoice-led sale a shipped UNIT line (3 Cases of 24) is corrected like a plain line. The pieces go
 * back through the line's own pack snapshot (`unitsPerBox` 24), never the product's live ladder, and "kept" writes no row.
 * With the switch off the line stays LOCKED UNIT (order-led tenants unchanged).
 *
 * Every case ends with the per-order parity: Σ the order's SALE rows (`ORDER:<orderId>`) = -Σ max(qty, deliveredQty) over
 * its lines (a unit line's qty and delivered figure are already pieces), and the replayed request moves nothing.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-if1s6-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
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
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import type { PrismaService } from "../prisma/prisma.service";
import type { TenantContextService } from "../tenant/tenant-context.service";
import { orderStockReference } from "./order-stock";
import { OFFICE_MARKED_NOTE } from "./office-evidence-completion";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

/** The sale: 3 Cases of 24 (72 pieces) at $24 a Case, all shipped and billed. */
const CASES = 3;
const PACK = 24;
const CASE_PRICE = 24;

describeDb("IF-1S PR 6: invoice-led corrections of shipped unit lines, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let invoicesService: Awaited<ReturnType<typeof buildInvoiceLedHarness>>["invoicesService"];
  let switchOn: Set<string>;
  let bookSale: Awaited<ReturnType<typeof buildInvoiceLedHarness>>["bookSale"];
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    ({ prisma, tenantCtx, orders, invoicesService, switchOn, bookSale } =
      await buildInvoiceLedHarness());
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined); // never masks a test's own result
    }
    await prisma?.$disconnect();
  }, 120_000);

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await prisma.regulatedSalesLedger.deleteMany(w);
    await prisma.auditLog.deleteMany(w);
    await prisma.stockMovement.deleteMany(w);
    await prisma.deliveryMutation.deleteMany(w);
    await prisma.invoiceItem.deleteMany(w);
    await prisma.invoice.deleteMany(w);
    await prisma.orderRevision.deleteMany(w);
    await prisma.orderItem.deleteMany(w);
    await prisma.order.deleteMany(w);
    await prisma.customer.deleteMany(w);
    await prisma.productUnit.deleteMany(w);
    await prisma.product.deleteMany(w);
    await prisma.user.deleteMany(w);
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  /** A DELIVERED office sale (no route) of 3 Cases of 24, its SENT invoice, and the create settle's SALE row (-72). */
  async function seed(opts: { on?: boolean; plain?: boolean } = {}) {
    tenantSeq += 1;
    const slug = assertTestTenant(
      `qa-if1s6-${RUN}-${tenantSeq}`,
      "invoice-led-unit-line.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `if1s6 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (opts.on !== false) switchOn.add(tenantId);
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
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const product = await prisma.product.create({
      data: { name: `Widget ${slug}`, unit: "ea", pricePerUnit: 1, currentStock: 500, tenantId },
    });
    const caseUnit = await prisma.productUnit.create({
      data: { tenantId, productId: product.id, label: "Case", factorToBase: PACK, price: "24.00" },
    });
    const pieces = CASES * PACK;
    const total = CASES * CASE_PRICE;
    const order = await prisma.order.create({
      data: { customerId: customer.id, status: "DELIVERED", subtotal: total, total, tenantId },
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        status: "DELIVERED",
        unitLabel: "Case",
        boxes: CASES,
        pieces: 0,
        unitsPerBox: PACK,
        qty: pieces,
        deliveredQty: pieces,
        invoicedQty: pieces,
        unitPrice: CASE_PRICE,
        subtotal: total,
      },
    });
    await prisma.deliveryMutation.create({
      data: {
        tenantId,
        orderId: order.id,
        orderItemId: line.id,
        productId: product.id,
        routeRunStopId: null,
        driverId: null,
        type: "DELIVERED",
        quantityDelivered: pieces,
        note: OFFICE_MARKED_NOTE,
      },
    });
    await bookSale(tenantId, order.id, [{ productId: product.id, qty: pieces }]);
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-IF1S6-${RUN}-${tenantSeq}`,
        status: "SENT",
        subtotal: total,
        total,
        items: {
          create: [
            {
              tenantId,
              orderItemId: line.id,
              productId: product.id,
              description: product.name,
              unitLabel: "Case",
              qty: pieces,
              boxes: CASES,
              pieces: 0,
              unitsPerBox: PACK,
              unitPrice: CASE_PRICE,
              subtotal: total,
            },
          ],
        } as any,
      },
    });
    // W-2580: a second, plain line (4 at $5, shipped and billed), so the Case line can be left alone or taken off.
    const plain = opts.plain ? await addPlainLine() : null;
    async function addPlainLine() {
      const other = await prisma.product.create({
        data: { name: `Tray ${slug}`, unit: "ea", pricePerUnit: 5, currentStock: 100, tenantId },
      });
      const base = { tenantId, productId: other.id, qty: 4, unitPrice: 5, subtotal: 20 };
      const orderId = order.id;
      const added = await prisma.orderItem.create({
        data: { ...base, orderId, status: "DELIVERED", deliveredQty: 4, invoicedQty: 4 },
      });
      await prisma.deliveryMutation.create({
        data: {
          tenantId,
          orderId,
          orderItemId: added.id,
          productId: other.id,
          type: "DELIVERED",
          quantityDelivered: 4,
          note: OFFICE_MARKED_NOTE,
        },
      });
      await bookSale(tenantId, orderId, [{ productId: other.id, qty: 4 }]);
      await prisma.invoiceItem.create({
        data: { ...base, invoiceId: invoice.id, orderItemId: added.id, description: other.name },
      });
      const sum = { subtotal: total + 20, total: total + 20 };
      await prisma.order.update({ where: { id: orderId }, data: sum });
      await prisma.invoice.update({ where: { id: invoice.id }, data: sum });
      return added;
    }
    const principal = {
      sub: admin,
      username: `tenant_admin-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    return { tenantId, order, line, plain, invoice, product, caseUnit, principal, baseline };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  const edit = (s: Seeded, items: unknown[]) =>
    tenantCtx.run(s.tenantId, () =>
      orders.updateOrderItems(s.order.id, { replaceAll: false, items }, s.principal),
    );
  const newRows = async (s: Seeded) =>
    (
      await prisma.stockMovement.findMany({
        where: { tenantId: s.tenantId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    ).slice(s.baseline);
  const rowsOf = async (s: Seeded) =>
    (await newRows(s)).map((r) => ({ type: r.type, q: Number(r.quantity) }));
  const lineOf = async (s: Seeded) => {
    const l = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.line.id } });
    return {
      unitLabel: l.unitLabel,
      boxes: Number(l.boxes),
      unitsPerBox: Number(l.unitsPerBox),
      qty: Number(l.qty),
      delivered: Number(l.deliveredQty),
    };
  };
  /**
   * R-1386: what the sale BILLS after the edit. A unit line stores pieces (qty 48) at a per-Case price, so billing the
   * stored qty would bill 48 Cases; the bill must read the Case count (boxes) at the Case price, on the order line and on
   * the invoice line, and the invoice total must move by whole Cases only.
   */
  const billOf = async (s: Seeded) => {
    const l = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.line.id } });
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoice.id },
      include: { items: true },
    });
    return {
      orderLine: {
        subtotal: Number(l.subtotal),
        boxes: Number(l.boxes),
        unitsPerBox: Number(l.unitsPerBox),
      },
      invoiceLines: inv.items
        .filter((i) => i.orderItemId === s.line.id)
        .map((i) => ({
          subtotal: Number(i.subtotal),
          boxes: Number(i.boxes),
          unitsPerBox: Number(i.unitsPerBox),
          unitPrice: Number(i.unitPrice),
        })),
      invoiceTotal: Number(inv.total),
    };
  };
  /** The bill of `cases` Cases of 24 at the Case price, on the order line, the invoice line and the invoice total. */
  const billFor = (cases: number) => ({
    orderLine: { subtotal: cases * CASE_PRICE, boxes: cases, unitsPerBox: PACK },
    invoiceLines: [
      { subtotal: cases * CASE_PRICE, boxes: cases, unitsPerBox: PACK, unitPrice: CASE_PRICE },
    ],
    invoiceTotal: cases * CASE_PRICE,
  });
  const onHand = async (s: Seeded) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: s.product.id } })).currentStock);

  /** Σ SALE rows of `ORDER:<orderId>` = -Σ max(qty, deliveredQty) (a unit line's figures are pieces). */
  async function expectParity(s: Seeded) {
    const lines = await prisma.orderItem.findMany({ where: { orderId: s.order.id } });
    const sold = (
      await prisma.stockMovement.findMany({
        where: { tenantId: s.tenantId, reference: orderStockReference(s.order.id), type: "SALE" },
      })
    ).reduce((sum, m) => sum + Number(m.quantity), 0);
    const booked = lines.reduce(
      (sum, l) => sum + Math.max(Number(l.qty), Number(l.deliveredQty ?? 0)),
      0,
    );
    expect(sold).toBe(0 - booked);
  }
  async function expectReplayMovesNothing(s: Seeded, items: unknown[]) {
    const before = (await newRows(s)).length;
    await edit(s, items).catch(() => undefined);
    expect((await newRows(s)).length).toBe(before);
    await expectParity(s);
  }

  it("3 Cases of 24 shipped, bill 2, came back: one SALE row of +24 pieces, 2 Cases delivered, on-hand back by 24", async () => {
    const s = await seed();
    const start = await onHand(s);
    const items = [{ id: s.line.id, unitLabel: "Case", qty: 2, correctDelivered: true }];
    await edit(s, items); // today: 409 (LOCKED UNIT)
    expect(await rowsOf(s)).toEqual([{ type: "SALE", q: 24 }]); // wrong value: +1 (a Case counted as a piece)
    expect(await lineOf(s)).toEqual({
      unitLabel: "Case",
      boxes: 2,
      unitsPerBox: PACK,
      qty: 48,
      delivered: 48,
    });
    expect(await onHand(s)).toBe(start + 24);
    // R-1386: billed 2 Cases at the Case price, and the invoice total moved by exactly one Case (72 -> 48)
    expect(await billOf(s)).toEqual(billFor(2));
    await expectParity(s);
    await expectReplayMovesNothing(s, items);
    expect(await billOf(s)).toEqual(billFor(2)); // the replay bills nothing more
  }, 90_000);

  it("same, kept: 0 stock rows, billed 2 Cases, delivered stays 3 Cases", async () => {
    const s = await seed();
    const start = await onHand(s);
    const items = [{ id: s.line.id, unitLabel: "Case", qty: 2, billOnly: true }];
    await edit(s, items); // today: 409 (LOCKED UNIT)
    expect(await rowsOf(s)).toEqual([]);
    expect(await lineOf(s)).toEqual({
      unitLabel: "Case",
      boxes: 2,
      unitsPerBox: PACK,
      qty: 48,
      delivered: 72,
    });
    expect(await onHand(s)).toBe(start);
    // R-1386: kept still bills 2 Cases (the bill follows qty, the stock follows delivered)
    expect(await billOf(s)).toEqual(billFor(2));
    await expectParity(s);
    await expectReplayMovesNothing(s, items);
    expect(await billOf(s)).toEqual(billFor(2));
  }, 90_000);

  it("live pack changed to 12 after the sale: came back is still +24, through the line's own snapshot", async () => {
    const s = await seed();
    await prisma.productUnit.update({ where: { id: s.caseUnit.id }, data: { factorToBase: 12 } });
    const items = [{ id: s.line.id, unitLabel: "Case", qty: 2, correctDelivered: true }];
    await edit(s, items);
    expect(await rowsOf(s)).toEqual([{ type: "SALE", q: 24 }]); // wrong value: +48 (2 Cases re-read at the live 12)
    expect(await lineOf(s)).toMatchObject({ unitsPerBox: PACK, qty: 48, delivered: 48 });
    // R-1386: the live pack moves no money either: still 2 x CASE_PRICE
    expect(await billOf(s)).toEqual(billFor(2));
    await expectParity(s);
  }, 90_000);

  it("guard: switch off (order-led): the shipped unit line stays locked, 409, 0 rows", async () => {
    const s = await seed({ on: false });
    await expect(
      edit(s, [{ id: s.line.id, unitLabel: "Case", qty: 2, correctDelivered: true }]),
    ).rejects.toMatchObject({ status: 409 });
    expect(await rowsOf(s)).toEqual([]);
    expect(await lineOf(s)).toMatchObject({ qty: 72, delivered: 72 });
    expect(await billOf(s)).toEqual(billFor(CASES)); // the refused edit bills nothing new
    await expectParity(s);
  }, 90_000);

  // W-2580 step 0 proof: what PATCH /invoices/:id answers for the edit page's own body, which names no unit.
  it.each([
    ["48 pieces with a 2-Case split", { qty: 48, boxes: 2, pieces: 0 }],
    ["48 pieces, no split", { qty: 48 }],
    ["2 (Cases), no split", { qty: 2 }],
    ["a new price on the stored split", { qty: 72, boxes: 3, pieces: 0, unitPrice: 20 }],
  ])(
    "guard: the invoice save sends the Case line without its unit name (%s): 409 UNIT_AWARE_LINE, nothing moves",
    async (_what, change) => {
      const s = await seed();
      const start = await onHand(s);
      const inv = await prisma.invoice.findUniqueOrThrow({
        where: { id: s.invoice.id },
        include: { items: true },
      });
      const row = inv.items[0];
      await expect(
        tenantCtx.run(s.tenantId, () =>
          invoicesService.update(
            s.invoice.id,
            {
              items: [
                {
                  id: row.id,
                  productId: row.productId!,
                  description: row.description ?? undefined,
                  unitPrice: CASE_PRICE,
                  ...change,
                },
              ],
              shippedLines: [{ orderItemId: s.line.id, answer: "CAME_BACK" }],
              expectedUpdatedAt: inv.updatedAt.toISOString(),
            },
            s.principal,
          ),
        ),
      ).rejects.toMatchObject({ status: 409, response: { code: "UNIT_AWARE_LINE" } });
      expect(await rowsOf(s)).toEqual([]);
      expect(await onHand(s)).toBe(start);
      expect(await billOf(s)).toEqual(billFor(CASES));
      await expectParity(s);
    },
    90_000,
  );

  // --- W-2580: the invoice save and its preview read the Case line by its own stored unit name ----------------------

  type Answer = "CAME_BACK" | "KEPT";
  /** The invoice's rows as the edit page sends them: the Case line by its name with `qty` in Cases (null: taken off). */
  async function bodyOf(
    s: Seeded,
    caseLine: Record<string, unknown> | null,
    opts: { plain?: Record<string, unknown>; answer?: Answer } = {},
  ): Promise<any> {
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoice.id },
      include: { items: true },
    });
    const sent = (r: (typeof inv.items)[number], own: Record<string, unknown>) => ({
      id: r.id,
      productId: r.productId,
      description: r.description,
      unitPrice: Number(r.unitPrice),
      ...own,
    });
    const items = inv.items.flatMap((r) => {
      if (r.orderItemId !== s.line.id) return [sent(r, { qty: Number(r.qty), ...opts.plain })];
      return caseLine ? [sent(r, { unitLabel: "Case", qty: CASES, ...caseLine })] : [];
    });
    const answered = [s.line, ...(s.plain ? [s.plain] : [])];
    return {
      items,
      shippedLines: answered.map((l) => ({ orderItemId: l.id, answer: opts.answer ?? "KEPT" })),
      expectedUpdatedAt: inv.updatedAt.toISOString(),
    };
  }
  /** The Case line's own note on the sale's line and on the invoice's. */
  const notesOf = async (s: Seeded) => [
    (await prisma.orderItem.findUniqueOrThrow({ where: { id: s.line.id } })).notes,
    (await prisma.invoiceItem.findFirstOrThrow({ where: { orderItemId: s.line.id } })).notes,
  ];
  const save = (s: Seeded, body: any) =>
    tenantCtx.run(s.tenantId, () => invoicesService.update(s.invoice.id, body, s.principal));
  const preview = (s: Seeded, body: any) =>
    tenantCtx.run(s.tenantId, () => invoicesService.previewEdit(s.invoice.id, body, s.principal));

  it.each([
    ["3 cut to 2, came back", 2, "CAME_BACK", [{ type: "SALE", q: 24 }], 48],
    ["3 cut to 2, kept", 2, "KEPT", [], 72],
    ["3 raised to 4", 4, "KEPT", [{ type: "SALE", q: -24 }], 96],
  ] as const)(
    "the invoice save, Case line named, %s: the pieces and the bill move by one Case, and the preview said so",
    async (_what, cases, answer, rows, delivered) => {
      const s = await seed();
      const start = await onHand(s);
      const body = await bodyOf(s, { qty: cases }, { answer });
      const said = (await preview(s, body)).saleEdit!.byAnswer[answer];
      expect(await rowsOf(s)).toEqual([]); // the preview wrote nothing
      expect(await billOf(s)).toEqual(billFor(CASES));
      await save(s, body); // today: 400 "Selling by a unit can't be set on an invoice edit yet."
      const moved = (rows as ReadonlyArray<{ q: number }>).reduce((sum, r) => sum + r.q, 0);
      expect(await rowsOf(s)).toEqual(rows);
      expect(await onHand(s)).toBe(start + moved);
      expect(await lineOf(s)).toEqual({
        unitLabel: "Case",
        boxes: cases,
        unitsPerBox: PACK,
        qty: cases * PACK,
        delivered,
      });
      expect(await billOf(s)).toEqual(billFor(cases));
      expect(said).toMatchObject({ wouldRefuse: null, totalAfter: cases * CASE_PRICE });
      expect(said.stock).toEqual(moved ? [{ productId: s.product.id, pieces: moved }] : []);
      await expectParity(s);
    },
    90_000,
  );

  it("the preview lists the cut in pieces, as the stock moves: 72 before, 48 after", async () => {
    const s = await seed();
    const { shippedCuts } = (await preview(s, await bodyOf(s, { qty: 2 }))).saleEdit!;
    expect(shippedCuts).toEqual([
      expect.objectContaining({ delivered: 72, qtyBefore: 72, qtyAfter: 48 }),
    ]);
  }, 90_000);

  it("the Case line named and unchanged while the other line is cut: the Case line moves nothing", async () => {
    const s = await seed({ plain: true });
    const start = await onHand(s);
    await save(s, await bodyOf(s, {}, { plain: { qty: 3 }, answer: "CAME_BACK" }));
    expect(await rowsOf(s)).toEqual([{ type: "SALE", q: 1 }]); // the other line's one piece only
    expect(await onHand(s)).toBe(start);
    expect(await lineOf(s)).toMatchObject({ boxes: 3, qty: 72, delivered: 72 });
    expect(await billOf(s)).toEqual({ ...billFor(CASES), invoiceTotal: 87 });
    await expectParity(s);
  }, 90_000);

  it("the Case line named, a new price only: 0 stock rows, the bill moves", async () => {
    const s = await seed();
    await save(s, await bodyOf(s, { unitPrice: 20 }));
    expect(await rowsOf(s)).toEqual([]);
    expect(await lineOf(s)).toMatchObject({ boxes: 3, qty: 72, delivered: 72 });
    const bill = await billOf(s);
    expect(bill.invoiceLines[0]).toMatchObject({ unitPrice: 20, subtotal: 60, boxes: 3 });
    expect(bill.invoiceTotal).toBe(60);
    await expectParity(s);
  }, 90_000);

  it("the Case line taken off, came back: 72 pieces return and the other line stays billed", async () => {
    const s = await seed({ plain: true });
    const start = await onHand(s);
    await save(s, await bodyOf(s, null, { answer: "CAME_BACK" }));
    expect(await rowsOf(s)).toEqual([{ type: "SALE", q: 72 }]);
    expect(await onHand(s)).toBe(start + 72);
    const bill = await billOf(s);
    expect(bill.invoiceLines).toEqual([]);
    expect(bill.invoiceTotal).toBe(20);
  }, 90_000);

  it("the Case line taken off, kept: no stock row, 3 Cases stay delivered, only the other line is billed", async () => {
    const s = await seed({ plain: true });
    const start = await onHand(s);
    await save(s, await bodyOf(s, null, { answer: "KEPT" }));
    expect(await rowsOf(s)).toEqual([]);
    expect(await onHand(s)).toBe(start);
    const bill = await billOf(s);
    expect(bill.invoiceLines).toEqual([]);
    expect(bill.invoiceTotal).toBe(20);
  }, 90_000);

  it("W-2581: 3 Cases cut to 2 kept, then taken off, came back: 48 pieces return, the kept Case stays out", async () => {
    const s = await seed({ plain: true });
    const start = await onHand(s);
    await save(s, await bodyOf(s, { qty: 2 }, { answer: "KEPT" }));
    await save(s, await bodyOf(s, null, { answer: "CAME_BACK" }));
    expect(await rowsOf(s)).toEqual([{ type: "SALE", q: 48 }]); // wrong value: 72
    expect(await onHand(s)).toBe(start + 48);
    const bill = await billOf(s);
    expect(bill.invoiceLines).toEqual([]);
    expect(bill.invoiceTotal).toBe(20);
  }, 90_000);

  it.each([
    ["another unit", { unitLabel: "Pack", qty: 2 }],
    ["pieces beside the unit", { qty: 2, pieces: 5 }],
    ["a split beside the unit", { qty: 2, boxes: 2 }],
    ["half a Case", { qty: 1.5 }],
  ])(
    "guard: the Case line sent with %s is a 400 on the save and the preview, nothing written",
    async (_what, change) => {
      const s = await seed();
      const body = await bodyOf(s, change, { answer: "CAME_BACK" });
      await expect(preview(s, body)).rejects.toMatchObject({ status: 400 });
      await expect(save(s, body)).rejects.toMatchObject({ status: 400 });
      expect(await rowsOf(s)).toEqual([]);
      expect(await billOf(s)).toEqual(billFor(CASES));
      await expectParity(s);
    },
    90_000,
  );

  it.each([
    ["pieces", { pieces: 5 }],
    ["its own split", { boxes: 3 }],
  ])(
    "the Case line named and its count unchanged, with %s beside it and only the notes changed: 400, nothing written",
    async (_what, change) => {
      const s = await seed();
      const body = { ...(await bodyOf(s, change)), notes: "not saved" };
      await expect(preview(s, body)).rejects.toMatchObject({ status: 400 });
      await expect(save(s, body)).rejects.toMatchObject({ status: 400 });
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
      expect(inv.notes).toBeNull();
      expect(await billOf(s)).toEqual(billFor(CASES));
    },
    90_000,
  );

  it("the Case line named and unchanged, only the notes changed: 200, no stock row, the bill stays", async () => {
    const s = await seed();
    await save(s, { ...(await bodyOf(s, {})), notes: "Leave at the back door" });
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    expect(inv.notes).toBe("Leave at the back door");
    expect(await rowsOf(s)).toEqual([]);
    expect(await billOf(s)).toEqual(billFor(CASES));
  }, 90_000);

  it.each([
    ["named", {}],
    ["sent without its unit name", { unitLabel: undefined, qty: CASES * PACK }],
  ])(
    "W-2581: the Case line %s, only its own note changed: saved with the line, no stock row, the bill stays",
    async (_what, sent) => {
      const s = await seed();
      const body = await bodyOf(s, { ...sent, notes: "Top shelf" });
      expect((await preview(s, body)).saleEdit!.byAnswer.KEPT).toMatchObject({
        wouldRefuse: null,
        totalAfter: CASES * CASE_PRICE,
        stock: [],
      });
      await save(s, body); // before: 400 "Selling by a unit can't be set on an invoice edit yet."
      expect(await notesOf(s)).toEqual(["Top shelf", "Top shelf"]);
      expect(await rowsOf(s)).toEqual([]);
      expect(await billOf(s)).toEqual(billFor(CASES));
    },
    90_000,
  );

  it("W-2581: a Case line's note, its reason and its new price in one save, then the note emptied beside a cut", async () => {
    const s = await seed();
    const change = { unitPrice: 20, overrideReason: "Damaged box", notes: "Top shelf" };
    await save(s, await bodyOf(s, change));
    expect(await notesOf(s)).toEqual(["Top shelf", "Top shelf"]);
    expect(await prisma.orderItem.findUniqueOrThrow({ where: { id: s.line.id } })).toMatchObject({
      overrideReason: "Damaged box",
      overriddenBy: s.principal.sub,
    });
    await save(s, await bodyOf(s, { qty: 2 }, { answer: "KEPT" }));
    expect(await notesOf(s)).toEqual([null, null]); // wrong value: "Top shelf" on both
    expect((await billOf(s)).invoiceTotal).toBe(40);
  }, 90_000);

  it("guard: switch off, the Case line named: today's 400 on the save and the preview", async () => {
    const s = await seed({ on: false });
    const body = await bodyOf(s, { qty: 2 }, { answer: "CAME_BACK" });
    for (const ask of [preview, save])
      await expect(ask(s, body)).rejects.toMatchObject({
        status: 400,
        message: "Selling by a unit can't be set on an invoice edit yet.",
      });
    expect(await billOf(s)).toEqual(billFor(CASES));
  }, 90_000);
});
