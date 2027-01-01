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
import { readFileSync } from "fs";
import { join } from "path";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { ReturnsService } from "../returns/returns.service";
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
  let salesTax: string | null = null; // the business's percent (W-2801's taxed case sets it)
  const createdTenantIds: string[] = [];

  afterEach(() => {
    salesTax = null; // a red taxed case never taxes the next one
  });

  beforeAll(async () => {
    ({ prisma, tenantCtx, orders, invoicesService, switchOn, bookSale } =
      await buildInvoiceLedHarness());
    orders.systemConfig.get = async (key: string) => (key === "settings.taxRate" ? salesTax : null);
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
    await prisma.returnItem.deleteMany(w);
    await prisma.return.deleteMany(w);
    await prisma.creditNoteItem.deleteMany(w);
    await prisma.invoicePayment.deleteMany(w);
    await prisma.creditNote.deleteMany(w);
    await prisma.changeRequest.deleteMany(w);
    await prisma.auditLog.deleteMany(w);
    await prisma.stockMovement.deleteMany(w);
    await prisma.deliveryMutation.deleteMany(w);
    await prisma.invoiceItem.deleteMany(w);
    await prisma.invoice.deleteMany(w);
    await prisma.orderRevision.deleteMany(w);
    await prisma.orderItem.deleteMany(w);
    await prisma.order.deleteMany(w);
    await prisma.routeRunStop.deleteMany(w);
    await prisma.routeRun.deleteMany(w);
    await prisma.routeStop.deleteMany(w);
    await prisma.route.deleteMany(w);
    await prisma.driver.deleteMany(w);
    await prisma.customer.deleteMany(w);
    await prisma.productUnit.deleteMany(w);
    await prisma.product.deleteMany(w);
    await prisma.trackedCategory.deleteMany(w);
    await prisma.user.deleteMany(w);
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  interface SeedOptions {
    on?: boolean;
    plain?: boolean;
    /** W-2801: the line as the order and the invoice store it, when it isn't the 3 Cases of 24. */
    shape?: Record<string, unknown>;
    /** Header figures of the order and of the invoice, over the line's own total. */
    order?: Record<string, unknown>;
    invoice?: Record<string, unknown>;
    /** A tax per piece, already on the line as sold. */
    perPiece?: number;
    role?: "TENANT_ADMIN" | "OPERATOR";
  }

  /** A DELIVERED office sale (no route) of 3 Cases of 24, its SENT invoice, and the create settle's SALE row (-72). */
  async function seed(opts: SeedOptions = {}) {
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
    const role = opts.role ?? "TENANT_ADMIN";
    const staff = await user("a", role);
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const category = opts.perPiece
      ? await prisma.trackedCategory.create({
          data: {
            tenantId,
            name: `Excise ${slug}`,
            taxType: "EXCISE_PER_UNIT",
            rate: opts.perPiece,
            invoiceTreatment: "LINE_TAX",
          },
        })
      : null;
    const shape: any = {
      unitLabel: "Case",
      boxes: CASES,
      pieces: 0,
      unitsPerBox: PACK,
      qty: CASES * PACK,
      unitPrice: CASE_PRICE,
      subtotal: CASES * CASE_PRICE,
      ...(category && {
        trackedCategoryId: category.id,
        categoryTaxType: category.taxType,
        categoryTaxRate: category.rate,
        categoryPriceIncludesTax: false,
      }),
      ...opts.shape,
    };
    const product = await prisma.product.create({
      data: {
        name: `Widget ${slug}`,
        unit: "ea",
        pricePerUnit: 1,
        unitsPerBox: shape.unitLabel === "Case" ? null : 12,
        currentStock: 500,
        trackedCategoryId: category?.id,
        tenantId,
      },
    });
    const caseUnit = await prisma.productUnit.create({
      data: {
        tenantId,
        productId: product.id,
        label: shape.unitLabel ?? "Case",
        factorToBase: shape.unitsPerBox ?? PACK,
        price: "24.00",
      },
    });
    const pieces: number = shape.qty;
    const total: number = shape.subtotal;
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: "DELIVERED",
        subtotal: total,
        total,
        tenantId,
        ...opts.order,
      },
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        status: "DELIVERED",
        deliveredQty: pieces,
        invoicedQty: pieces,
        ...shape,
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
        ...opts.invoice,
        items: {
          create: [
            {
              tenantId,
              orderItemId: line.id,
              productId: product.id,
              description: product.name,
              ...shape,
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
      sub: staff,
      username: `staff-${slug}`,
      role,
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

  it("W-3773: switch off, the admin's Case line 3 cut to 2, came back: the same bill and stock as with it on", async () => {
    const s = await seed({ on: false });
    const start = await onHand(s);
    const body = await bodyOf(s, { qty: 2 }, { answer: "CAME_BACK" });
    expect((await preview(s, body)).saleEdit!.byAnswer.CAME_BACK).toMatchObject({
      wouldRefuse: null,
      totalAfter: 2 * CASE_PRICE,
    });
    await save(s, body);
    expect(await rowsOf(s)).toEqual([{ type: "SALE", q: PACK }]);
    expect(await onHand(s)).toBe(start + PACK);
    expect(await billOf(s)).toEqual(billFor(2));
    await expectParity(s);
  }, 90_000);

  // --- W-2801 / W-2816: a new price alone never changes how much a unit line holds ------------------------------------

  /** 3 Cases of 12 at 24.00, and the same with 8 loose pieces (a short delivery of a fourth Case). */
  const WHOLE = { unitsPerBox: 12, qty: 36 };
  const PART = { unitsPerBox: 12, pieces: 8, qty: 44, subtotal: 88 };
  const BOXED = { ...WHOLE, unitLabel: null };
  const SINGLE = {
    ...{ unitLabel: null, boxes: null, pieces: null, unitsPerBox: null },
    ...{ qty: 5, unitPrice: 5, subtotal: 25 },
  };
  const EACH = { ...SINGLE, unitLabel: "Each", unitsPerBox: 1 };

  /** [pieces, Cases, loose pieces, amount] on the order line and on the invoice's, the delivered figure and the bill. */
  const figuresOf = async (s: Seeded) => {
    const n = (v: unknown) => (v == null ? null : Number(v));
    const of = (l: any) => l && [n(l.qty), n(l.boxes), n(l.pieces), n(l.subtotal)];
    const l = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.line.id } });
    const inv = await prisma.invoice.findUnique({
      where: { id: s.invoice.id },
      include: { items: { where: { orderItemId: s.line.id } } },
    });
    const invoice = inv ? { line: of(inv.items[0]), total: Number(inv.total) } : null;
    return { line: of(l), delivered: Number(l.deliveredQty), invoice, stock: await rowsOf(s) };
  };
  const held = (qty: number, boxes: number | null, pieces: number | null, subtotal: number) => ({
    line: [qty, boxes, pieces, subtotal],
    delivered: qty,
    invoice: { line: [qty, boxes, pieces, subtotal], total: subtotal },
    stock: [],
  });
  /** The order screen's own entry for a price alone on a delivered line: no quantity (`buildItemUpdates`). */
  const priceOnly = (s: Seeded, unitPrice: number, more: Record<string, unknown> = {}) => [
    {
      id: s.line.id,
      action: "UPDATE",
      productId: s.product.id,
      ...(s.line.unitLabel ? { unitLabel: s.line.unitLabel } : {}),
      unitPrice,
      overrideReason: "Agreed price",
      ...more,
    },
  ];

  it.each([
    ["3 Cases", WHOLE, 30, held(36, 3, 0, 90)], // before: 432 pieces, 1080.00, 396 more off the shelf
    ["3 Cases + 8 pcs", PART, 30, held(44, 3, 8, 110)], // before: 528 pieces, 1320.00
    ["3 Cases + 8 pcs, a lower price", PART, 20, held(44, 3, 8, 73.33)],
    ["3 Cases + 8 pcs, the stored price", PART, 24, held(44, 3, 8, 88)],
    ["a boxed line of 3 boxes", BOXED, 30, held(36, 3, 0, 90)],
    ["a single line of 5", SINGLE, 6, held(5, null, null, 30)],
    ["5 of the base unit", EACH, 6, held(5, null, null, 30)],
  ])(
    "W-2816: order screen, a new price alone on %s: the quantity and the stock stay",
    async (_what, shape, price, after) => {
      const s = await seed({ shape });
      await edit(s, priceOnly(s, price));
      expect(await figuresOf(s)).toEqual(after);
      await expectReplayMovesNothing(s, priceOnly(s, price));
    },
    90_000,
  );

  /** The invoice screen's body for this line: a unit line by its count, any other line by its pieces and split. */
  const sentBody = (s: Seeded, change: Record<string, unknown>, answer: Answer = "KEPT") => {
    const { unitLabel, qty, boxes, pieces, unitsPerBox } = s.line;
    const own = unitLabel
      ? { unitLabel, qty: boxes ?? Number(qty) }
      : { unitLabel: undefined, qty: Number(qty), ...(boxes && { boxes, pieces, unitsPerBox }) };
    return bodyOf(s, { ...own, ...change }, { answer });
  };
  /** Preview, then save: the total the review promised is the total stored. Returns what the review asked about. */
  async function saveAsPromised(s: Seeded, body: any, answer: Answer = "KEPT") {
    const { shippedCuts, byAnswer } = (await preview(s, body)).saleEdit!;
    await save(s, body);
    const after = await figuresOf(s);
    expect(byAnswer[answer]).toMatchObject({
      wouldRefuse: null,
      totalAfter: after.invoice!.total,
    });
    return { after, cuts: shippedCuts ?? [] };
  }

  it.each([
    ["3 Cases", WHOLE, 30, held(36, 3, 0, 90)],
    ["3 Cases + 8 pcs", PART, 30, held(44, 3, 8, 110)], // before: 36 pieces, 90.00
    ["3 Cases + 8 pcs, a lower price", PART, 20, held(44, 3, 8, 73.33)], // before: 36 pieces, 60.00
    ["3 Cases + 8 pcs, the stored price", PART, 24, held(44, 3, 8, 88)],
    ["a boxed line of 3 boxes", BOXED, 30, held(36, 3, 0, 90)],
    ["a single line of 5", SINGLE, 6, held(5, null, null, 30)],
    ["5 of the base unit", EACH, 6, held(5, null, null, 30)],
  ])(
    "W-2801: invoice screen, a new price alone on %s: the quantity and the stock stay, and nothing is asked",
    async (_what, shape, unitPrice, after) => {
      for (const answer of ["CAME_BACK", "KEPT"] as const) {
        const s = await seed({ shape });
        const done = await saveAsPromised(s, await sentBody(s, { unitPrice }, answer), answer);
        expect(done).toEqual({ after, cuts: [] });
        await expectParity(s);
      }
    },
    90_000,
  );

  it.each([
    ["the due date", { dueDate: "2027-01-15T00:00:00.000Z" }, {}],
    ["the invoice's note", { notes: "Leave at the back door" }, {}],
    ["the line's own note", {}, { notes: "Top shelf" }],
  ])(
    "W-2801: 3 Cases + 8 pcs, only %s changed: 44 pieces stay and the review asks nothing",
    async (_what, header, line) => {
      const s = await seed({ shape: PART });
      const done = await saveAsPromised(s, { ...(await sentBody(s, line)), ...header });
      expect(done).toEqual({ after: held(44, 3, 8, 88), cuts: [] }); // before: asked about 8 pieces
      await expectParity(s);
    },
    90_000,
  );

  it.each([
    ["4", { qty: 4 }, "KEPT", 48, 4, 96, 48, -4],
    ["4 at a new price", { qty: 4, unitPrice: 30 }, "KEPT", 48, 4, 120, 48, -4],
    ["2, came back", { qty: 2 }, "CAME_BACK", 24, 2, 48, 24, 20],
    ["2, kept", { qty: 2 }, "KEPT", 24, 2, 48, 44, 0],
    ["2 at a new price, came back", { qty: 2, unitPrice: 30 }, "CAME_BACK", 24, 2, 60, 24, 20],
  ] as const)(
    "guard: 3 Cases + 8 pcs counted as %s on the invoice is whole Cases, as before",
    async (_what, change, answer, qty, boxes, total, delivered, moved) => {
      const s = await seed({ shape: PART });
      const { after } = await saveAsPromised(s, await sentBody(s, change, answer), answer);
      expect(after).toEqual({
        ...held(qty, boxes, 0, total),
        delivered,
        stock: moved ? [{ type: "SALE", q: moved }] : [],
      });
      await expectParity(s);
    },
    90_000,
  );

  it.each([
    ["4", { qty: 4 }, 48, 4, 96, -4],
    ["4 at a new price", { qty: 4, unitPrice: 30, overrideReason: "Agreed" }, 48, 4, 120, -4],
    ["2", { qty: 2 }, 24, 2, 48, 20],
  ])(
    "guard: 3 Cases + 8 pcs counted as %s on the order is whole Cases, as before",
    async (_what, change, qty, boxes, total, moved) => {
      const s = await seed({ shape: PART });
      await edit(s, [{ id: s.line.id, unitLabel: "Case", correctDelivered: true, ...change }]);
      expect(await figuresOf(s)).toEqual({
        ...held(qty, boxes, 0, total),
        stock: [{ type: "SALE", q: moved }],
      });
      await expectParity(s);
    },
    90_000,
  );

  it("W-2801: a price of 0.00 on 3 Cases + 8 pcs beside a billed line: 44 pieces for nothing, on both screens", async () => {
    const after = { ...held(44, 3, 8, 0), invoice: { line: [44, 3, 8, 0], total: 20 } };
    const byInvoice = await seed({ shape: PART, plain: true });
    const free = await sentBody(byInvoice, { unitPrice: 0 });
    expect(await saveAsPromised(byInvoice, free)).toEqual({ after, cuts: [] });
    const byOrder = await seed({ shape: PART, plain: true });
    await edit(byOrder, priceOnly(byOrder, 0));
    expect(await figuresOf(byOrder)).toEqual(after);
  }, 90_000);

  it.each([
    ["a tax per piece", { perPiece: 0.1, shape: { ...PART, categoryTaxAmount: 4.4 } }, 4.4, 114.4],
    [
      "sales tax",
      {
        percent: "10",
        shape: { ...PART, taxRate: 0.1 },
        order: { taxRate: 0.1, tax: 8.8 },
        invoice: { taxAmount: 8.8 },
      },
      8.8,
      121,
    ],
    [
      "a discount on the sale",
      { shape: PART, order: { discountAmount: 10 }, invoice: { discount: 10 } },
      -10,
      100,
    ],
  ])(
    "W-2801: 3 Cases + 8 pcs with %s: the new total is worked out on 44 pieces, on both screens",
    async (
      _what,
      { percent = null, ...opts }: SeedOptions & { percent?: string | null },
      over,
      total,
    ) => {
      salesTax = percent;
      const seeded = () =>
        seed({
          ...opts,
          order: { ...opts.order, total: 88 + over },
          invoice: { ...opts.invoice, total: 88 + over },
        });
      const after = { ...held(44, 3, 8, 110), invoice: { line: [44, 3, 8, 110], total } };
      const byInvoice = await seeded();
      const taxRate = Number(byInvoice.line.taxRate ?? 0);
      const body = await sentBody(byInvoice, { unitPrice: 30, taxRate });
      expect(await saveAsPromised(byInvoice, body)).toEqual({ after, cuts: [] });
      const byOrder = await seeded();
      await edit(byOrder, priceOnly(byOrder, 30));
      expect(await figuresOf(byOrder)).toEqual(after);
    },
    90_000,
  );

  it.each([["SENT"], ["PARTIAL"]] as const)(
    "W-2801: 3 Cases + 8 pcs on a %s invoice: a new price keeps the 44 pieces, on both screens",
    async (status) => {
      const seeded = async () => {
        const s = await seed({ shape: PART, invoice: { status } });
        if (status === "PARTIAL")
          await prisma.invoicePayment.create({
            data: {
              tenantId: s.tenantId,
              invoiceId: s.invoice.id,
              amount: 10,
              method: "CASH",
              status: "PAID",
            },
          });
        return s;
      };
      const byInvoice = await seeded();
      const body = await sentBody(byInvoice, { unitPrice: 30 });
      expect((await saveAsPromised(byInvoice, body)).after).toEqual(held(44, 3, 8, 110));
      const byOrder = await seeded();
      await edit(byOrder, priceOnly(byOrder, 30));
      expect(await figuresOf(byOrder)).toEqual(held(44, 3, 8, 110));
      for (const s of [byInvoice, byOrder])
        expect(await prisma.invoice.findUnique({ where: { id: s.invoice.id } })).toMatchObject({
          status,
        });
    },
    90_000,
  );

  it("W-2816: 3 Cases + 8 pcs on a draft invoice: the order's new price keeps the 44 pieces; the draft itself still refuses a unit", async () => {
    const s = await seed({ shape: PART, invoice: { status: "DRAFT" } });
    await expect(save(s, await sentBody(s, { unitPrice: 30 }))).rejects.toMatchObject({
      status: 400,
    });
    await edit(s, priceOnly(s, 30));
    expect(await figuresOf(s)).toEqual(held(44, 3, 8, 110));
  }, 90_000);

  // --- W-2871: 0 Cases + 8 pcs has no count to send but 0, and it saves as it is held ----------------------------------

  const ZERO = { unitsPerBox: 12, boxes: 0, pieces: 8, qty: 8, subtotal: 16 };

  it.each([
    ["a new price of 30.00", { unitPrice: 30 }, 20],
    ["a new price of 20.00", { unitPrice: 20 }, 13.33],
    ["the stored price", {}, 16],
  ])(
    "W-2871: invoice screen, 0 Cases + 8 pcs, %s: the 8 pieces stay, no stock row, saved twice",
    async (_what, change, total) => {
      const s = await seed({ shape: ZERO });
      for (let i = 0; i < 2; i++) {
        await save(s, await sentBody(s, change));
        expect(await figuresOf(s)).toEqual(held(8, 0, 8, total));
      }
      await expectParity(s);
    },
    90_000,
  );

  it.each([
    ["the due date", { dueDate: "2027-01-15T00:00:00.000Z" }, {}],
    ["the invoice's note", { notes: "Leave at the back door" }, {}],
    ["the line's own note", {}, { notes: "Top shelf" }],
  ])(
    "W-2871: 0 Cases + 8 pcs, only %s changed: saves twice, 8 pieces stay and nothing is asked",
    async (_what, header, line) => {
      const s = await seed({ shape: ZERO });
      for (let i = 0; i < 2; i++) {
        const body = { ...(await sentBody(s, line)), ...header };
        expect(await saveAsPromised(s, body)).toEqual({ after: held(8, 0, 8, 16), cuts: [] });
      }
      await expectParity(s);
    },
    90_000,
  );

  it("W-2871: order screen, a new price alone on 0 Cases + 8 pcs: the 8 pieces stay", async () => {
    const s = await seed({ shape: ZERO });
    await edit(s, priceOnly(s, 30));
    expect(await figuresOf(s)).toEqual(held(8, 0, 8, 20));
  }, 90_000);

  it("W-2841: order screen, a new price alone on an Each line that stored its own count: it saves", async () => {
    const s = await seed({ shape: { ...EACH, boxes: 5, pieces: 0 } });
    await edit(s, priceOnly(s, 6));
    expect(await figuresOf(s)).toEqual(held(5, null, null, 30)); // a factor-1 line stores no split
  }, 90_000);

  it("guard: an operator may not reprice a delivered 3 Cases + 8 pcs on either screen, and nothing moves", async () => {
    const s = await seed({ shape: PART, role: "OPERATOR" });
    await expect(edit(s, priceOnly(s, 30))).rejects.toMatchObject({ status: 400 });
    const body = await sentBody(s, { unitPrice: 30 });
    await expect(save(s, body)).rejects.toMatchObject({ status: 409 });
    expect(await figuresOf(s)).toEqual(held(44, 3, 8, 88));
  }, 90_000);

  // W-3151: the invoice screen now changes the unit (master: 400); the order screen still refuses it.
  it.each([
    ["KEPT", 0],
    ["CAME_BACK", 26],
  ] as const)(
    "a delivered 3 Cases + 8 pcs sent as 3 Packs, %s: %i pieces back on the shelf, 36.00",
    async (answer, back) => {
      const s = await seed({ shape: PART });
      const { id: productId } = s.product;
      await prisma.productUnit.create({
        data: { tenantId: s.tenantId, productId, label: "Pack", factorToBase: 6, price: "12.00" },
      });
      const asPacks = { unitLabel: "Pack", qty: 3 };
      await expect(
        edit(s, [{ id: s.line.id, correctDelivered: true, ...asPacks }]),
      ).rejects.toMatchObject({ status: 409 });
      expect(await figuresOf(s)).toEqual(held(44, 3, 8, 88));

      const start = await onHand(s);
      await saveAsPromised(s, await sentBody(s, { ...asPacks, unitPrice: 12 }, answer), answer);
      expect((await onHand(s)) - start).toBe(back);
      expect(await lineOf(s)).toMatchObject({ qty: 18, unitLabel: "Pack" });
    },
    90_000,
  );

  // --- the setting off: the order page still sends the count beside the price, and the same 44 pieces stay ---------------

  /** The order page's entry with the setting off (`buildItemUpdates`): the stored count goes along with every change. */
  const pageBody = (s: Seeded, change: Record<string, unknown>) => {
    const { id, unitLabel, boxes } = s.line;
    return [{ id, action: "UPDATE", qty: boxes, unitLabel, productId: s.product.id, ...change }];
  };
  const REPRICED = { unitPrice: 30, overrideReason: "Agreed price" };

  it.each([
    ["30.00, a draft invoice", "DRAFT", "TENANT_ADMIN", REPRICED, 110], // before: 409, the page said 90.00
    ["30.00, a sent invoice", "SENT", "TENANT_ADMIN", REPRICED, 110],
    ["30.00, a sent invoice, by an operator", "SENT", "OPERATOR", REPRICED, 110],
    ["20.00, a draft invoice", "DRAFT", "TENANT_ADMIN", { ...REPRICED, unitPrice: 20 }, 73.33],
    ["20.00, a sent invoice", "SENT", "TENANT_ADMIN", { ...REPRICED, unitPrice: 20 }, 73.33],
    ["a note alone", "SENT", "TENANT_ADMIN", { notes: "Top shelf" }, 88],
  ] as const)(
    "W-2801, setting off: the order page on a delivered 3 Cases + 8 pcs, %s: 44 pieces stay",
    async (_what, status, role, change, total) => {
      const s = await seed({ on: false, shape: PART, role, invoice: { status } });
      await edit(s, pageBody(s, change));
      expect(await figuresOf(s)).toEqual(held(44, 3, 8, total));
      await expectParity(s);
    },
    90_000,
  );

  /** 0 Cases + 8 pcs: a line no count can name. */
  const LOOSE_ONLY = { unitsPerBox: 12, boxes: 0, pieces: 8, qty: 8, subtotal: 16 };

  /** The line on a confirmed order, setting off: nothing delivered, nothing billed. */
  async function seedOpen(shape: SeedOptions["shape"], more: SeedOptions = {}) {
    const s = await seed({ ...more, on: false, shape });
    const open = { status: "PENDING", deliveredQty: 0, invoicedQty: 0 } as const;
    await prisma.invoice.delete({ where: { id: s.invoice.id } });
    await prisma.deliveryMutation.deleteMany({ where: { tenantId: s.tenantId } });
    await prisma.orderItem.update({ where: { id: s.line.id }, data: open });
    await prisma.order.update({ where: { id: s.order.id }, data: { status: "CONFIRMED" } });
    return s;
  }

  it.each([
    ["30.00", REPRICED, 110], // before: 36 pieces, 90.00, and 8 pieces back on the shelf
    ["a note alone", { notes: "Top shelf" }, 88], // before: 36 pieces, 72.00
  ])(
    "W-2801, setting off: the order page on 3 Cases + 8 pcs not delivered yet, %s: 44 pieces stay",
    async (_what, change, total) => {
      const s = await seedOpen(PART);
      await edit(s, pageBody(s, change));
      expect(await figuresOf(s)).toEqual({
        ...{ line: [44, 3, 8, total], delivered: 0, invoice: null, stock: [] },
      });
      await expectParity(s);
    },
    90_000,
  );

  // ── W-2801, the credit limit: pieces already on the line never cause the refusal ──────────────────────────────

  /** 3 Cases + 8 pcs not delivered yet, for a customer with a credit limit. */
  async function seedLimited(
    limit: number,
    more: Pick<SeedOptions, "shape" | "order" | "perPiece">,
  ) {
    const s = await seedOpen(more.shape ?? PART, more);
    const creditLimit = limit.toFixed(2);
    await prisma.customer.update({ where: { id: s.order.customerId }, data: { creditLimit } });
    return s;
  }
  const storedTotal = async (s: Seeded) =>
    Number((await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } })).total);
  const watchRecords = async (s: Seeded) =>
    (
      await prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, action: "credit-limit.watch", entityId: s.order.id },
      })
    ).map((r) => r.meta as { site: string; counted: number; limit: number });
  const overLimit = (exposure: number) => ({
    response: { code: "CREDIT_LIMIT_EXCEEDED", exposure },
  });
  const NOTE = { notes: "Top shelf" };

  // [what, the change, business tax %, seed, the total without the 8 pieces, the right total]
  const LIMITED = [
    ["a note alone", NOTE, null, {}, 72, 88],
    ["30.00", REPRICED, null, {}, 90, 110],
    ["30.00, taxed", REPRICED, "8.25", {}, 97.43, 119.08],
    ["30.00, an order discount", REPRICED, null, { order: { discountAmount: 10 } }, 80, 100],
    ["30.00, a tax per piece", REPRICED, null, { perPiece: 0.07 }, 92.52, 113.08],
  ] as const;

  it.each(LIMITED)(
    "W-2801, a credit limit the 3 Cases fit exactly: %s is saved, the right total stored and recorded once",
    async (_what, change, tax, more, whole, right) => {
      const s = await seedLimited(whole, more);
      salesTax = tax;
      await edit(s, pageBody(s, change)); // before: 409, "exposure to" the right total
      expect((await figuresOf(s)).line?.slice(0, 3)).toEqual([44, 3, 8]);
      expect(await storedTotal(s)).toBe(right);
      await edit(s, pageBody(s, { notes: "Second save" }));
      expect(await storedTotal(s)).toBe(right);
      const hit = { site: "order.edit", limit: whole, counted: right };
      expect(await watchRecords(s)).toEqual([expect.objectContaining(hit)]);
    },
    90_000,
  );

  it.each(LIMITED.slice(1))(
    "W-2801, a credit limit one cent under the 3 Cases: %s is refused at the 3 Cases' figure",
    async (_what, change, tax, more, whole) => {
      const s = await seedLimited(Math.round(whole * 100 - 1) / 100, more);
      salesTax = tax;
      await expect(edit(s, pageBody(s, change))).rejects.toMatchObject(overLimit(whole));
      expect(await watchRecords(s)).toEqual([]);
    },
    90_000,
  );

  it.each([
    ["the 3 Cases alone at 100.00", 100, { unitPrice: 100, overrideReason: "Agreed price" }, 300],
    ["a raised count: 4 Cases", 95.99, { qty: 4 }, 96],
  ])(
    "W-2801, still refused over the credit limit, as before: %s",
    async (_what, limit, change, exposure) => {
      const s = await seedLimited(limit, {});
      await expect(edit(s, pageBody(s, change))).rejects.toMatchObject(overLimit(exposure));
    },
    90_000,
  );

  /** Another product to add: 4 at 5.00. */
  let trays = 0;
  const tray = (s: Seeded) => {
    const { tenantId } = s;
    const data = {
      tenantId,
      name: `Tray ${(trays += 1)} ${tenantId}`,
      unit: "ea",
      pricePerUnit: 5,
    };
    return prisma.product.create({ data: { ...data, currentStock: 100 } });
  };

  it("W-2801, the credit limit: a line added after the 8 pieces were kept counts in full, they don't", async () => {
    const refused = await seedLimited(91.99, {});
    const adds = async (s: Seeded) => [{ action: "ADD", productId: (await tray(s)).id, qty: 4 }];
    await expect(edit(refused, await adds(refused))).rejects.toMatchObject(overLimit(92));

    const s = await seedLimited(92, {}); // 3 Cases 72.00 + 20.00
    await edit(s, await adds(s));
    expect(await storedTotal(s)).toBe(108);
  }, 90_000);

  it("W-2801, the credit limit on 0 Cases + 8 pcs: a new price alone is saved, 20.00 stored and recorded", async () => {
    const s = await seedLimited(5, { shape: LOOSE_ONLY, order: { discountAmount: 2 } });
    salesTax = "8.25";
    const { id, unitLabel } = s.line;
    const entry = { id, action: "UPDATE", unitLabel, productId: s.product.id };
    await edit(s, [{ ...entry, ...REPRICED, boxes: 0, pieces: 8 }]);
    expect((await figuresOf(s)).line).toEqual([8, 0, 8, 20]);
    expect(await watchRecords(s)).toHaveLength(1);
    await edit(s, [{ ...entry, ...NOTE }]);
    expect((await figuresOf(s)).line).toEqual([8, 0, 8, 20]);
  }, 90_000);

  it("W-2801, the credit limit judged again after a return on the same save: the same figure, one record", async () => {
    const s = await seedLimited(90, {});
    const captureAndIssueInTx = jest.fn(async () => ({ minted: null }));
    const wired = orders.inlineReturns;
    orders.inlineReturns = {
      ...{ assertInlineReturnAllowed: async () => undefined, preflightCapture: async () => 1 },
      ...{ reserveCreditNoteNumber: async () => "CM-1", captureAndIssueInTx },
      lockCustomerInTx: async () => undefined,
    };
    try {
      await tenantCtx.run(s.tenantId, () => {
        const body = {
          replaceAll: false,
          items: pageBody(s, REPRICED),
          inlineReturn: { items: [] },
        };
        return orders.updateOrderItems(s.order.id, body, s.principal);
      });
    } finally {
      orders.inlineReturns = wired;
    }
    expect(captureAndIssueInTx).toHaveBeenCalledTimes(1);
    expect(await storedTotal(s)).toBe(110);
    expect(await watchRecords(s)).toHaveLength(1);
  }, 90_000);

  // --- W-3829: a line sold by the Case is swapped for another product, all pieces kept --------------------------

  /** The order page's own bodies: page.unit-line-loose-pieces.test.tsx takes them off the screen's Save. */
  const SWAPS: {
    what: string;
    line: string;
    to: string;
    body: object;
    stored: any;
    again: object;
  }[] = JSON.parse(readFileSync(join(__dirname, "unit-line-swap.bodies.json"), "utf8"));
  const SWAP_LINES: Record<string, SeedOptions["shape"]> = {
    ...{ WHOLE, PART, EACH, SINGLE },
    BOXED: { ...PART, unitLabel: null },
  };
  /** What a swap goes to: a Tray (5.00, no pack) or a Crate (24.00 a pack of 6). */
  const swapTo = async (s: Seeded, to = "Tray") => {
    const { id } = await tray(s);
    const data = { unitsPerBox: 6, pricePerUnit: 24 };
    if (to === "Crate") await prisma.product.update({ where: { id }, data });
    return id;
  };
  const lineNow = async (s: Seeded) => {
    const l = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.line.id } });
    const n = (v: unknown) => (v == null ? null : Number(v));
    return {
      ...{ productId: l.productId, unitLabel: l.unitLabel, total: await storedTotal(s) },
      ...{ qty: n(l.qty), boxes: n(l.boxes), pieces: n(l.pieces), unitsPerBox: n(l.unitsPerBox) },
      ...{ unitPrice: n(l.unitPrice), subtotal: n(l.subtotal) },
    };
  };

  it.each(SWAPS)(
    "W-3829, the order page's swap, $what: saved, and the same after a second save",
    async ({ line, to, body, stored, again }) => {
      const s = await seedOpen(SWAP_LINES[line]);
      const productId = await swapTo(s, to);
      const right = { ...stored, productId, unitLabel: null, total: stored.subtotal };
      const { id } = s.line;
      await edit(s, [{ id, substituteProductId: productId, ...body }]); // before: 409 UNIT_AWARE_LINE
      expect(await lineNow(s)).toEqual(right);
      await edit(s, [{ id, action: "UPDATE", notes: "Top shelf", ...again }]);
      expect(await lineNow(s)).toEqual(right);
    },
    90_000,
  );

  it("W-3829: swapped back after the save, the first product takes the 44 pieces at its own price", async () => {
    const s = await seedOpen(PART);
    const { id } = s.line;
    await edit(s, [{ id, substituteProductId: await swapTo(s), qty: 44, unitLabel: null }]);
    await edit(s, [{ id, substituteProductId: s.product.id, qty: 44 }]);
    const back = { productId: s.product.id, unitLabel: null, qty: 44, boxes: null, total: 44 };
    expect(await lineNow(s)).toMatchObject(back);
  }, 90_000);

  it("W-3829: a free Case goes with the old product, and the line keeps its note", async () => {
    const s = await seedOpen({ ...PART, promoFreeUnits: 1, subtotal: 64, notes: "Top shelf" });
    const { id } = s.line;
    await edit(s, [{ id, substituteProductId: await swapTo(s), qty: 44, unitLabel: null }]);
    expect(await lineNow(s)).toMatchObject({ qty: 44, subtotal: 220, total: 220 });
    const l = await prisma.orderItem.findUniqueOrThrow({ where: { id } });
    expect([l.promoFreeUnits, l.notes]).toEqual([null, "Top shelf"]);
  }, 90_000);

  it.each([
    ["delivered", 44],
    ["part delivered", 12],
  ])(
    "W-3829: a %s Case line is still not swapped",
    async (_what, deliveredQty) => {
      const s = await seedOpen(PART);
      await prisma.orderItem.update({ where: { id: s.line.id }, data: { deliveredQty } });
      const substituteProductId = await swapTo(s);
      const swap = { id: s.line.id, substituteProductId, qty: 44, unitLabel: null };
      const err = await edit(s, [swap]).catch((e: any) => e);
      expect(err.status).toBe(409);
      expect(err.response.code).not.toBe("UNIT_AWARE_LINE");
      const same = { productId: s.product.id, unitLabel: "Case", qty: 44, total: 88 };
      expect(await lineNow(s)).toMatchObject(same);
    },
    90_000,
  );

  it("W-3829: the order's draft invoice bills the new product, with no old unit", async () => {
    const s = await seed({ on: false, shape: PART, invoice: { status: "DRAFT" } });
    const open = { status: "PENDING", deliveredQty: 0 } as const;
    await prisma.orderItem.update({ where: { id: s.line.id }, data: open });
    await prisma.order.update({ where: { id: s.order.id }, data: { status: "CONFIRMED" } });
    const productId = await swapTo(s);
    await edit(s, [{ id: s.line.id, substituteProductId: productId, qty: 44, unitLabel: null }]);
    const where = { invoiceId: s.invoice.id };
    const billed = await prisma.invoiceItem.findMany({ where });
    expect(
      billed.map((i) => [i.productId, i.unitLabel, Number(i.qty), Number(i.subtotal)]),
    ).toEqual([[productId, null, 44, 220]]);
  }, 90_000);

  /** The order out for delivery on a running route, and a driver approving `asked` at the stop. */
  async function approveAtStop(s: Seeded, asked: Record<string, unknown>) {
    const { tenantId } = s;
    const orderId = s.order.id;
    const user = await prisma.user.create({
      data: { tenantId, email: `d-${orderId}@example.invalid`, username: orderId, role: "DRIVER" },
    });
    const driver = await prisma.driver.create({ data: { tenantId, userId: user.id } });
    const route = await prisma.route.create({ data: { tenantId, name: "Route 1" } });
    const at = { tenantId, routeId: route.id };
    const { customerId } = s.order;
    const stop = await prisma.routeStop.create({ data: { ...at, stopNumber: 1, customerId } });
    const scheduledDate = new Date("2026-12-04T00:00:00.000Z");
    const run = await prisma.routeRun.create({
      data: { ...at, scheduledDate, status: "IN_PROGRESS", driverId: driver.id },
    });
    const runStop = await prisma.routeRunStop.create({
      data: { tenantId, routeRunId: run.id, routeStopId: stop.id, stopNumber: 1 },
    });
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "OUT_FOR_DELIVERY", routeRunId: run.id, routeRunStopId: runStop.id },
    });
    const data: any = { tenantId, orderId, routeRunStopId: runStop.id, requestedByRole: "DRIVER" };
    const request = await prisma.changeRequest.create({ data: { ...data, ...asked } });
    const by = { ...s.principal, sub: user.id, username: user.username, role: "DRIVER" };
    return tenantCtx.run(tenantId, () =>
      orders.approveChangeRequestAtStop(request.id, by as JwtPayload),
    );
  }

  it("W-2801, the credit limit at the stop: an added item is approved after the 8 pieces were kept at a new price", async () => {
    const approve = async (limit: number) => {
      const s = await seedLimited(limit, {});
      await edit(s, pageBody(s, REPRICED)); // 110.00 stored, 90.00 without the 8 pieces
      const productId = (await tray(s)).id;
      const payload = { productId, qty: 2, boxes: null, pieces: null };
      return { s, run: () => approveAtStop(s, { type: "ADD_ITEM", productId, payload }) };
    };
    const refused = await approve(99.99); // 90.00 + 2 at 5.00; a driver reads no figure
    await expect(refused.run()).rejects.toMatchObject({
      response: { code: "CREDIT_LIMIT_REFUSED" },
    });

    const { s, run } = await approve(100);
    await run(); // before: 409, judged at 120.00
    expect(await storedTotal(s)).toBe(120);
    expect((await watchRecords(s)).map((r) => r.site).sort()).toEqual([
      "order.atDoorChange",
      "order.edit",
    ]);
  }, 90_000);

  // ── W-2907: an edit that doesn't raise its own order's total is never refused by the credit limit ─────────────

  const setLimit = (s: Seeded, limit: number) =>
    prisma.customer.update({
      where: { id: s.order.customerId },
      data: { creditLimit: limit.toFixed(2) },
    });

  /** The customer's OTHER open order, 2 trays and 2 cups at 5.00, once 3 Cases + 8 pcs went to 110.00: 130.00 owed. */
  async function seedOther(limit: number, more: Record<string, unknown> = {}) {
    const s = await seedLimited(1000, {});
    await edit(s, pageBody(s, REPRICED));
    const { tenantId } = s;
    const { customerId } = s.order;
    const order = await prisma.order.create({
      data: { tenantId, customerId, status: "PENDING", subtotal: 20, total: 20, ...more },
    });
    const add = async () => {
      const productId = (await tray(s)).id;
      const data = { tenantId, orderId: order.id, productId, qty: 2, unitPrice: 5, subtotal: 10 };
      return prisma.orderItem.create({ data });
    };
    const other = { ...s, order, line: await add(), cups: await add() };
    if (Object.keys(more).length || salesTax) await edit(other, [entryOf(other.cups, NOTE)]); // stores its own right total
    await setLimit(s, limit);
    return other;
  }
  const entryOf = (l: { id: string; productId: string | null }, change: object) => ({
    ...{ id: l.id, action: "UPDATE", productId: l.productId },
    ...change,
  });
  const priced = (unitPrice: number) => ({ unitPrice, overrideReason: "Agreed price" });

  it.each([
    ["a note", (o) => [entryOf(o.line, NOTE)], 20],
    ["a lower price", (o) => [entryOf(o.line, priced(4))], 18],
    ["a lower count", (o) => [entryOf(o.line, { qty: 1 })], 15],
    ["a line taken off", (o) => [{ id: o.line.id, action: "CANCEL" }], 10],
    [
      "one price up, one down, the same total",
      (o) => [entryOf(o.line, priced(6)), entryOf(o.cups, priced(4))],
      20,
    ],
  ] as [string, (o: Awaited<ReturnType<typeof seedOther>>) => unknown[], number][])(
    "W-2907, over the credit limit through another order: %s is saved and recorded once",
    async (_what, items, total) => {
      const o = await seedOther(115);
      await edit(o, items(o)); // before: 409
      expect(await storedTotal(o)).toBe(total);
      await edit(o, [entryOf(o.cups, { notes: "Second save" })]);
      expect(await storedTotal(o)).toBe(total);
      const hit = { site: "order.edit", limit: 115, counted: 110 + total };
      expect(await watchRecords(o)).toEqual([expect.objectContaining(hit)]);
    },
    90_000,
  );

  it("W-2907, still refused over the credit limit: a raise of any size, at the full total", async () => {
    const o = await seedOther(115);
    const refused = (items: unknown[], exposure: number) =>
      expect(edit(o, items)).rejects.toMatchObject(overLimit(exposure));
    await refused([entryOf(o.line, priced(6))], 132);
    await refused([entryOf(o.line, priced(5.01))], 130.02);
    await refused([entryOf(o.line, { qty: 3 })], 135);
    await refused([{ action: "ADD", productId: (await tray(o)).id, qty: 1 }], 135);
    expect(await storedTotal(o)).toBe(20);
    expect(await watchRecords(o)).toEqual([]);
  }, 90_000);

  it("W-2907, with a sales tax and an order discount: a note is saved at the same total, one cent more is refused", async () => {
    salesTax = "8.25";
    const o = await seedOther(50, { discountAmount: 3, tax: 1.4, total: 18.4 });
    const total = await storedTotal(o);
    expect(total).toBe(18.4); // 17.00 + 8.25%
    await edit(o, [entryOf(o.line, NOTE)]);
    expect(await storedTotal(o)).toBe(total);
    await expect(edit(o, [entryOf(o.line, priced(5.01))])).rejects.toMatchObject({
      response: { code: "CREDIT_LIMIT_EXCEEDED" },
    });
  }, 90_000);

  it("W-2907, a change request at the stop: a lower count is approved over the credit limit, a higher one is refused", async () => {
    const ask = async (newQty: number) => {
      const o = await seedOther(50);
      const by = { type: "CHANGE_QTY", orderItemId: o.line.id, productId: o.line.productId };
      return { o, run: () => approveAtStop(o, { ...by, payload: { newQty } }) };
    };
    const lower = await ask(1);
    await lower.run(); // before: 409
    expect(await storedTotal(lower.o)).toBe(15);
    expect((await watchRecords(lower.o)).map((r) => r.site)).toEqual(["order.atDoorChange"]);

    const higher = await ask(3);
    await expect(higher.run()).rejects.toMatchObject({
      response: { code: "CREDIT_LIMIT_REFUSED" },
    });
  }, 90_000);

  it("W-2907, Edit invoice on a delivered sale: a note and a lower price are saved over the credit limit, a higher one is refused", async () => {
    const s = await seed({ shape: WHOLE });
    await setLimit(s, 50);
    await save(s, await sentBody(s, NOTE)); // before: 409
    await save(s, await sentBody(s, { unitPrice: 20 }));
    expect(await storedTotal(s)).toBe(60);
    await expect(sentBody(s, { unitPrice: 30 }).then((b) => save(s, b))).rejects.toMatchObject(
      overLimit(90),
    );
  }, 90_000);

  /** 4 Cases of 12 ordered, 3 delivered and on the invoice. */
  async function seedPartDelivered(status: "PARTIALLY_DELIVERED" | "DELIVERED", opts: SeedOptions) {
    const s = await seed({ shape: WHOLE, ...opts });
    const ordered = { qty: 48, boxes: 4, subtotal: 96 };
    const line = await prisma.orderItem.update({ where: { id: s.line.id }, data: ordered });
    const order = { status, subtotal: 96, total: 96 };
    await prisma.order.update({ where: { id: s.order.id }, data: order });
    return { ...s, line };
  }

  it("W-2816: 3 of 4 Cases delivered, not billed yet: a new price alone is on the 48 pieces ordered", async () => {
    const s = await seedPartDelivered("PARTIALLY_DELIVERED", {});
    await prisma.orderItem.update({ where: { id: s.line.id }, data: { invoicedQty: 0 } });
    await prisma.invoice.delete({ where: { id: s.invoice.id } });
    await edit(s, priceOnly(s, 30));
    const line = [48, 4, 0, 120]; // before: 48 Cases, 576 pieces, 1440.00
    expect(await figuresOf(s)).toEqual({ line, delivered: 36, invoice: null, stock: [] });
  }, 90_000);

  it("guard: setting off, 3 of 4 Cases delivered on a draft invoice: the order says 48 pieces, the draft bills 36", async () => {
    const s = await seedPartDelivered("DELIVERED", { on: false, invoice: { status: "DRAFT" } });
    await edit(s, pageBody(s, REPRICED));
    const after = { line: [48, 4, 0, 120], delivered: 36, stock: [] };
    expect(await figuresOf(s)).toEqual({
      ...after,
      invoice: { line: [36, 3, 0, 90], total: 90 },
    });
  }, 90_000);

  it.each([
    ["on", true, { overrideReason: "Agreed price" }],
    ["on, the entry with nothing beside the price", true, { overrideReason: undefined }],
    ["off, the order page's body", false, { boxes: 0, pieces: 8 }],
  ])(
    "W-2816: 8 loose pieces and no whole Case, setting %s: a new price alone is on the 8 pieces",
    async (_what, on, more) => {
      const s = await seed({ on, shape: LOOSE_ONLY });
      await edit(s, priceOnly(s, 30, more)); // before: 8 Cases, 96 pieces, 240.00
      expect(await figuresOf(s)).toEqual(held(8, 0, 8, 20));
      await expectParity(s);
    },
    90_000,
  );

  it.each([
    ["30.00", { ...REPRICED, boxes: 0, pieces: 8 }, 20], // before: 400, the page refused it too
    ["a note alone", { notes: "Top shelf" }, 16],
  ])(
    "W-2841: the order page on 8 loose pieces not delivered yet, %s: the 8 pieces stay",
    async (_what, change, total) => {
      const s = await seedOpen(LOOSE_ONLY);
      const { id, unitLabel } = s.line;
      await edit(s, [{ id, action: "UPDATE", unitLabel, productId: s.product.id, ...change }]);
      expect(await figuresOf(s)).toEqual({
        ...{ line: [8, 0, 8, total], delivered: 0, invoice: null, stock: [] },
      });
      await expectParity(s);
    },
    90_000,
  );

  it.each([
    ["3 Cases", WHOLE, held(36, 3, 0, 60), 72], // before: 432 pieces, 720.00
    ["3 Cases + 8 pcs", PART, held(44, 3, 8, 73.33), 88], // before: 528 pieces, 880.00
    ["8 loose pieces", LOOSE_ONLY, held(8, 0, 8, 13.33), 16], // before: 96 pieces, 160.00
  ])(
    "W-2816: %s paid in full: a lower price alone is saved, the invoice stays paid",
    async (_what, shape, after, amount) => {
      const s = await seed({ shape, invoice: { status: "PAID" } });
      const { tenantId } = s;
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: s.invoice.id, amount, method: "CASH", status: "PAID" },
      });
      await edit(s, priceOnly(s, 20));
      expect(await figuresOf(s)).toEqual(after);
      const invoice = await prisma.invoice.findUnique({ where: { id: s.invoice.id } });
      expect(invoice).toMatchObject({ status: "PAID" });
    },
    90_000,
  );

  it("W-2854 with W-2801: a price reason alone on 3 Cases + 8 pcs: the text changes, the 44 pieces stay", async () => {
    const shape = {
      ...{ ...PART, unitPrice: 30, subtotal: 110 },
      ...{ priceType: "MANUAL", originalPrice: 24, overrideReason: "Agreed price" },
    };
    const overrideReason = "Regular customer";
    const reasonOf = async (s: Seeded) =>
      (await prisma.orderItem.findUniqueOrThrow({ where: { id: s.line.id } })).overrideReason;

    const byInvoice = await seed({ shape });
    const body = await sentBody(byInvoice, { overrideReason });
    expect(await saveAsPromised(byInvoice, body)).toEqual({ after: held(44, 3, 8, 110), cuts: [] });
    expect(await reasonOf(byInvoice)).toBe(overrideReason);

    const byOrder = await seed({ shape });
    await edit(byOrder, [{ id: byOrder.line.id, action: "UPDATE", overrideReason }]);
    expect(await figuresOf(byOrder)).toEqual(held(44, 3, 8, 110));
    expect(await reasonOf(byOrder)).toBe(overrideReason);

    const open = await seedOpen(shape);
    const { id, unitLabel } = open.line;
    const entry = { id, action: "UPDATE", unitLabel, productId: open.product.id };
    await edit(open, [{ ...entry, qty: 3, overrideReason }]);
    expect((await figuresOf(open)).line).toEqual([44, 3, 8, 110]);
    expect(await reasonOf(open)).toBe(overrideReason);
  }, 90_000);

  // --- W-2956: taking off a shipped line that holds only loose pieces (its count is already 0 Cases) --------------------
  const SHAPES = {
    "0 Cases + 8 pcs": { boxes: 0, pieces: 8, qty: 8, unitsPerBox: 12, subtotal: 16 },
    "3 Cases + 8 pcs": { boxes: 3, pieces: 8, qty: 44, unitsPerBox: 12, subtotal: 88 },
  };
  /** A Case of 12 at $24 beside the $20.00 line; `kept` pieces above what is billed were kept by an earlier edit. */
  async function seedLoose(shape: keyof typeof SHAPES = "0 Cases + 8 pcs", kept = 0) {
    const s = await seed({ plain: true, shape: SHAPES[shape] });
    const billed = SHAPES[shape].qty;
    const delivered = billed + kept;
    if (kept > 0) {
      await prisma.orderItem.update({
        where: { id: s.line.id },
        data: { deliveredQty: delivered },
      });
      await prisma.deliveryMutation.updateMany({
        where: { orderItemId: s.line.id },
        data: { quantityDelivered: delivered },
      });
      await bookSale(s.tenantId, s.order.id, [{ productId: s.product.id, qty: kept }]);
    }
    return {
      ...s,
      baseline: await prisma.stockMovement.count({ where: { tenantId: s.tenantId } }),
    };
  }
  /** What is billed for the taken-off line and in all, on the order and the invoice. */
  async function takenOff(s: Seeded) {
    const l = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.line.id } });
    const order = await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoice.id },
      include: { items: true },
    });
    return {
      billed: [Number(l.qty), l.status === "CANCELLED" ? 0 : Number(l.subtotal)],
      delivered: Number(l.deliveredQty),
      invoiceLines: inv.items.filter((i) => i.orderItemId === s.line.id).length,
      totals: [Number(order.total), Number(inv.total), Number(inv.taxAmount ?? 0)],
    };
  }
  const gone = (delivered: number) => ({
    billed: [0, 0],
    delivered,
    invoiceLines: 0,
    totals: [20, 20, 0],
  });

  describe.each(Object.keys(SHAPES) as (keyof typeof SHAPES)[])("W-2956: %s", (shape) => {
    const billed = SHAPES[shape].qty;
    const back = [{ type: "SALE", q: billed }];

    it.each([
      ["kept", "KEPT", 0, [], billed],
      ["kept, more delivered than billed", "KEPT", 12, [], billed + 12],
      ["came back", "CAME_BACK", 0, back, 0],
      ["came back, more delivered than billed", "CAME_BACK", 12, back, 12],
    ] as const)(
      "invoice screen, taken off, %s: billed 0, the pieces move once, saved twice",
      async (_what, answer, kept, rows, after) => {
        const s = await seedLoose(shape, kept);
        const start = await onHand(s);
        const body = await bodyOf(s, null, { answer });
        await save(s, body);
        expect(await takenOff(s)).toMatchObject(gone(after));
        expect(await rowsOf(s)).toEqual(rows);
        expect(await onHand(s)).toBe(start + rows.reduce((n, r) => n + r.q, 0));
        await expectParity(s);
        await save(s, body).catch(() => undefined); // the same press again
        await save(s, await bodyOf(s, null, { answer })); // and from the reloaded page
        expect(await takenOff(s)).toMatchObject(gone(after));
        expect(await rowsOf(s)).toEqual(rows);
      },
      90_000,
    );

    // Edit order's two bodies: the server's "kept" mark, and the order page's own take-off (stock goes back).
    it.each([
      ["kept", { billOnly: true, unitLabel: "Case" }, 0, [], billed],
      [
        "kept, more delivered than billed",
        { billOnly: true, unitLabel: "Case" },
        12,
        [],
        billed + 12,
      ],
      ["came back", { deliveredTo: 0 }, 0, back, 0],
      ["came back, the trash button", { action: "DELETE", deliveredTo: 0 }, 0, back, 0],
    ] as const)(
      "order edit, taken off, %s: billed 0, the pieces move once, sent twice",
      async (_what, mark, kept, rows, after) => {
        const s = await seedLoose(shape, kept);
        const items = [{ id: s.line.id, action: "CANCEL", ...mark }];
        await edit(s, items);
        expect(await takenOff(s)).toMatchObject({ billed: [0, 0], delivered: after });
        expect((await takenOff(s)).totals).toEqual([20, 20, 0]);
        await edit(s, items).catch(() => undefined);
        expect(await takenOff(s)).toMatchObject({ billed: [0, 0], delivered: after });
        expect(await rowsOf(s)).toEqual(rows);
        await expectParity(s);
      },
      90_000,
    );
  });

  it("W-2956: two people take 0 Cases + 8 pcs off at once: it is taken off once", async () => {
    const s = await seedLoose();
    const body = await bodyOf(s, null, { answer: "CAME_BACK" });
    await Promise.allSettled([save(s, body), save(s, body)]);
    expect(await takenOff(s)).toMatchObject(gone(0));
    expect(await rowsOf(s)).toEqual([{ type: "SALE", q: 8 }]);
  }, 90_000);

  // --- W-2956: a credit memo or return already covers the line: it stays, the rest of the save lands --------------------
  type Source = "memo" | "untied memo" | "return";
  async function cover(s: Seeded, source: Source) {
    const row = await prisma.invoiceItem.findFirstOrThrow({ where: { orderItemId: s.line.id } });
    const head = { tenantId: s.tenantId, customerId: s.order.customerId };
    if (source === "return") {
      const item = { tenantId: s.tenantId, productId: s.product.id, qty: 2, subtotal: 4 };
      return prisma.return.create({
        data: {
          ...head,
          orderId: s.order.id,
          reason: "DAMAGED",
          items: { create: [{ ...item, sourceInvoiceItemId: row.id }] },
        },
      });
    }
    const invoiceItemId = source === "memo" ? row.id : null;
    return prisma.creditNote.create({
      data: {
        ...head,
        invoiceId: s.invoice.id,
        creditNoteNumber: `CN-${s.tenantId.slice(0, 8)}`,
        amount: 4,
        status: "ISSUED",
        items: { create: [{ tenantId: s.tenantId, invoiceItemId, qty: 2, amount: 4 }] },
      } as any,
    });
  }
  const COVERS =
    "This change cuts an invoice line below what a credit memo or return already took.";
  const PAID_PAST = "A credit memo or return already stands on this order.";
  const stayed = (s: Seeded, why = COVERS) =>
    `“Widget ${s.principal.tenantSlug}” stayed on the invoice. ${why}`;
  /** [what, the other line's change, the invoice's own change, total after, what the save wrote] */
  const REST = [
    ["alone", {}, {}, 36, {}],
    ["with a price", { unitPrice: 4, overrideReason: "Agreed price" }, {}, 32, { unitPrice: 4 }],
    ["with a cut", { qty: 3 }, {}, 31, { qty: 3 }],
    ["with a raise", { qty: 6 }, {}, 46, { qty: 6 }],
    ["with a line note", { notes: "Top shelf" }, {}, 36, { notes: "Top shelf" }],
    ["with an invoice note", {}, { notes: "Ring" }, 36, {}],
    ["with a due date", {}, { dueDate: "2027-01-15" }, 36, {}],
  ] as const;
  const CASES_OF_CREDIT = (["memo", "untied memo", "return"] as const).flatMap((source) =>
    (
      [
        ["KEPT", 0],
        ["CAME_BACK", 12],
      ] as const
    ).flatMap(([answer, kept]) =>
      // a memo tied to no line also refuses a lower total, so its "other change" is a raise
      REST.filter(
        (_r, i) => source === "memo" || i === 5 || i === (source === "return" ? 1 : 3),
      ).map(
        ([what, plain, header, total, wrote]) =>
          [source, answer, what, kept, plain, header, total, wrote] as const,
      ),
    ),
  );

  it.each(CASES_OF_CREDIT)(
    "W-2956: a %s on the line, %s, %s: the line stays, the rest saves, the preview said both",
    async (source, answer, _what, kept, plain, header, total, wrote) => {
      const s = await seedLoose("0 Cases + 8 pcs", kept);
      await cover(s, source);
      const body = { ...(await bodyOf(s, null, { answer, plain })), ...header };
      const said = (await preview(s, body)).saleEdit!.byAnswer[answer];
      expect(said).toMatchObject({ wouldRefuse: null, totalAfter: total, notice: stayed(s) });
      const saved: any = await save(s, body);
      expect(saved.notice).toBe(stayed(s));
      expect(await takenOff(s)).toMatchObject({
        billed: [8, 16],
        delivered: 8 + kept,
        invoiceLines: 1,
        totals: [total, total, 0],
      });
      const other = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.plain!.id } });
      const got: any = { ...other, qty: Number(other.qty), unitPrice: Number(other.unitPrice) };
      expect(got).toMatchObject(wrote);
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
      expect(inv).toMatchObject({
        ...("notes" in header && { notes: header.notes }),
        ...("dueDate" in header && { dueDate: new Date(header.dueDate) }),
      });
      await expectParity(s);
    },
    90_000,
  );

  it("W-2956: 3 Cases + 8 pcs with a credit memo is still refused, nothing saved", async () => {
    const s = await seedLoose("3 Cases + 8 pcs");
    await cover(s, "memo");
    const body = await bodyOf(s, null, { plain: { unitPrice: 4, overrideReason: "Agreed" } });
    const said = (await preview(s, body)).saleEdit!.byAnswer.KEPT;
    expect(said.wouldRefuse).toBe("ORDER_EDIT_BELOW_CREDIT");
    expect(said.notice).toBeUndefined();
    await expect(save(s, body)).rejects.toMatchObject({
      response: { code: "ORDER_EDIT_BELOW_CREDIT" },
    });
    expect((await takenOff(s)).totals).toEqual([108, 108, 0]);
  }, 90_000);

  // The sentence's advice, through the services' own void and cancel.
  it.each(["memo", "untied memo", "return"] as const)(
    "W-2956: after the %s is undone as the sentence says, the line comes off",
    async (source) => {
      const s = await seedLoose();
      const quiet: any = new Proxy({}, { get: () => jest.fn() });
      await tenantCtx.run(s.tenantId, async () => {
        const memos = new CreditNotesService(
          prisma,
          quiet,
          quiet,
          quiet,
          new NumberingService(prisma),
        );
        if (source === "return") {
          const ret: any = await cover(s, source);
          const returns = Object.assign(Object.create(ReturnsService.prototype), { prisma });
          await returns.reject(ret.id);
          return;
        }
        const row = await prisma.invoiceItem.findFirstOrThrow({
          where: { orderItemId: s.line.id },
        });
        const items =
          source === "memo" ? [{ invoiceItemId: row.id, qty: 2, amount: 4 }] : undefined;
        const made: any = await memos.create({
          customerId: s.order.customerId,
          invoiceId: s.invoice.id,
          amount: 4,
          ...(items && { items }),
        } as any);
        const held: any = await save(s, await bodyOf(s, null));
        expect(held.notice).toBe(stayed(s));
        await memos.voidWithReversal(made.id, s.principal.sub);
      });
      const freed: any = await save(s, await bodyOf(s, null));
      expect(freed.notice).toBeUndefined();
      expect(await takenOff(s)).toMatchObject(gone(8)); // "Not back": the goods stay delivered
    },
    90_000,
  );

  // The same sentence where the undo is refused (refunded return, spent memo) and where it works (received return).
  it.each(["refunded return", "received return", "used memo"] as const)(
    "W-2956: a %s on the line: the line stays, the rest saves, and the sentence holds",
    async (source) => {
      const s = await seedLoose();
      const quiet: any = new Proxy({}, { get: () => jest.fn() });
      await tenantCtx.run(s.tenantId, async () => {
        const numbering = new NumberingService(prisma);
        const memos = new CreditNotesService(prisma, quiet, quiet, quiet, numbering);
        const returns = new ReturnsService(prisma, quiet, quiet, memos, numbering);
        const made: any = await cover(s, source === "used memo" ? "memo" : "return");
        if (source === "refunded return")
          await prisma.return.update({ where: { id: made.id }, data: { status: "REFUNDED" } });
        if (source === "received return") {
          await returns.approve(made.id);
          await returns.receive(made.id, s.principal.sub, { restock: true });
        }
        if (source === "used memo")
          await prisma.creditNote.update({ where: { id: made.id }, data: { amountUsed: 4 } });
        const plain = { unitPrice: 4, overrideReason: "Agreed price" };
        const held: any = await save(s, await bodyOf(s, null, { plain }));
        expect(held.notice).toBe(stayed(s));
        expect(await takenOff(s)).toMatchObject({ billed: [8, 16], totals: [32, 32, 0] });
        if (source === "refunded return")
          await expect(returns.cancel(made.id, s.principal as any)).rejects.toThrow(
            "Refunded returns cannot be cancelled",
          );
        else if (source === "used memo")
          await expect(memos.voidWithReversal(made.id, s.principal.sub)).rejects.toThrow(
            "Nothing was changed",
          );
        else await returns.cancel(made.id, s.principal as any);
      });
      if (source !== "received return") return;
      const freed: any = await save(s, await bodyOf(s, null));
      expect(freed.notice).toBeUndefined();
      expect(await takenOff(s)).toMatchObject({ billed: [0, 0], invoiceLines: 0 });
    },
    90_000,
  );

  // The engine's other refusals: master left this entry out whatever the engine would have said.
  async function money(s: Seeded, amount: number, over: Record<string, unknown> = {}) {
    await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        amount,
        method: "CASH",
        status: "PAID",
        ...over,
      } as any,
    });
  }
  async function memoOnOtherLine(s: Seeded) {
    const made: any = await cover(s, "memo");
    const other = await prisma.invoiceItem.findFirstOrThrow({
      where: { orderItemId: s.plain!.id },
    });
    await prisma.creditNoteItem.updateMany({
      where: { creditNoteId: made.id },
      data: { invoiceItemId: other.id },
    });
  }
  const HELD: Record<string, [(s: Seeded) => Promise<unknown>, string]> = {
    "$36 paid, memo on the line": [(s) => Promise.all([cover(s, "memo"), money(s, 36)]), PAID_PAST],
    "$25 paid, memo on the line": [(s) => Promise.all([cover(s, "memo"), money(s, 25)]), PAID_PAST],
    "$36 paid, return": [(s) => Promise.all([cover(s, "return"), money(s, 36)]), PAID_PAST],
    "$36 paid, memo on the other line": [
      async (s) => (await memoOnOtherLine(s), money(s, 36)),
      PAID_PAST,
    ],
    "$36 paid, memo on no line": [
      (s) => Promise.all([cover(s, "untied memo"), money(s, 36)]),
      PAID_PAST,
    ],
    "$36 check to clear": [
      (s) => money(s, 36, { method: "CHECK", status: "PENDING" }),
      "This invoice is paid by a check that has not cleared.",
    ],
    "$36 cash on a delivery run": [
      async (s) => {
        const route = await prisma.route.create({ data: { tenantId: s.tenantId, name: "R" } });
        const run = await prisma.routeRun.create({
          data: { tenantId: s.tenantId, routeId: route.id, scheduledDate: new Date() },
        });
        await prisma.order.update({ where: { id: s.order.id }, data: { routeRunId: run.id } });
        await money(s, 36);
      },
      "A driver delivered this item, so this line can't be changed yet.",
    ],
  };
  it.each(
    Object.keys(HELD).flatMap((held) =>
      (
        [
          ["a note", {}, { notes: "Ring" }, 36],
          ["a price up", { unitPrice: 5.5, overrideReason: "Agreed price" }, {}, 38],
          ["a due date", {}, { dueDate: "2027-01-15" }, 36],
        ] as const
      ).map(([what, plain, header, total]) => [held, what, plain, header, total] as const),
    ),
  )(
    "W-2956: %s, %s: the line stays and the rest saves",
    async (held, _what, plain, header, total) => {
      const s = await seedLoose();
      const [set, why] = HELD[held]!;
      await set(s);
      const body = { ...(await bodyOf(s, null, { plain })), ...header };
      const said = (await preview(s, body)).saleEdit!.byAnswer.KEPT;
      const saved: any = await save(s, body);
      expect(await takenOff(s)).toMatchObject({
        billed: [8, 16],
        delivered: 8,
        invoiceLines: 1,
        totals: [total, total, 0],
      });
      expect(said).toMatchObject({ wouldRefuse: null, totalAfter: total });
      expect(saved.notice).toBe(stayed(s, why));
      expect(said.notice).toBe(saved.notice);
    },
    90_000,
  );

  // --- W-3353: a take-off beside the payment the person chose to change, whose figures changed meanwhile -------------------
  const LOWER = { unitPrice: 4, overrideReason: "Agreed price" };
  /** The choice for the first payment; `from` is what the page showed. */
  async function toChange(s: Seeded, from: number, to: number) {
    const [{ id }] = await prisma.invoicePayment.findMany({ where: { invoiceId: s.invoice.id } });
    return { answer: "PAYMENT", paymentId: id, from, to };
  }
  const paidOn = async (s: Seeded) => {
    const rows = await prisma.invoicePayment.findMany({ where: { invoiceId: s.invoice.id } });
    const credits = await prisma.advancePayment.count({ where: { tenantId: s.tenantId } });
    return [...rows.map((p) => Number(p.amount)), `credits ${credits}`];
  };

  it.each([
    ["with a lower price", LOWER, 16],
    ["alone", {}, 20],
  ] as const)(
    "W-3353: a take-off %s, the payment is 35.00 by now: asked again about the same save",
    async (_what, plain, to) => {
      const s = await seedLoose();
      await money(s, 36);
      const sent = { ...(await bodyOf(s, null, { plain })), paidCut: await toChange(s, 36, to) };
      await prisma.invoicePayment.updateMany({
        where: { invoiceId: s.invoice.id },
        data: { amount: 35 },
      });
      const asked = await save(s, sent).catch((e: any) => e.response);
      expect(asked.choices?.correctPayment).toMatchObject({ from: 35, to });
      expect([(await takenOff(s)).totals, await paidOn(s)]).toEqual([
        [36, 36, 0],
        [35, "credits 0"],
      ]);
      const said = (await preview(s, sent)).saleEdit!.byAnswer.KEPT;
      expect([said.wouldRefuse, said.notice]).toEqual(["ORDER_EDIT_WOULD_OVERPAY", undefined]);

      const { invoiceId: _id, ...figures } = asked.choices.correctPayment;
      const again = { ...sent, paidCut: { answer: "PAYMENT", ...figures } };
      expect(((await save(s, again)) as any).notice).toBeUndefined();
      const right = [{ ...gone(8), totals: [to, to, 0] }, [to, "credits 0"]];
      expect([await takenOff(s), await paidOn(s)]).toEqual(right);
      await save(s, again).catch(() => undefined); // the same press again, then from the page as it is now
      await save(s, { ...(await bodyOf(s, null, { plain })), paidCut: again.paidCut });
      expect([await takenOff(s), await paidOn(s)]).toEqual(right);
    },
    90_000,
  );

  it("W-3353: a take-off with a lower price, two payments of 18.00: credit 20.00 is offered, not 4.00", async () => {
    const s = await seedLoose();
    await money(s, 18);
    await money(s, 18);
    const paidCut = await toChange(s, 18, 16);
    const sent = { ...(await bodyOf(s, null, { plain: LOWER })), paidCut };
    const asked = await save(s, sent).catch((e: any) => e.response);
    expect([asked.projectedTotal, asked.choices?.credit]).toEqual([16, 20]);
    expect([(await takenOff(s)).totals, await paidOn(s)]).toEqual([
      [36, 36, 0],
      [18, 18, "credits 0"],
    ]);
  }, 90_000);

  it("W-3353: a take-off with a choice, a colleague changed the other line: stale, nothing saved", async () => {
    const s = await seedLoose();
    await money(s, 36);
    const sent = { ...(await bodyOf(s, null)), paidCut: await toChange(s, 36, 20) };
    await edit(s, [{ id: s.plain!.id, action: "UPDATE", qty: 4, unitPrice: 6 }]);
    await expect(save(s, sent)).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
    expect([(await takenOff(s)).totals, await paidOn(s)]).toEqual([
      [40, 40, 0],
      [36, "credits 0"],
    ]);
  }, 90_000);

  it("W-2956: the other line free, a note: the line stays and the note saves", async () => {
    const s = await seedLoose();
    const row = await prisma.invoiceItem.findFirstOrThrow({ where: { orderItemId: s.plain!.id } });
    await prisma.orderItem.update({
      where: { id: s.plain!.id },
      data: { unitPrice: 0, subtotal: 0 },
    });
    await prisma.invoiceItem.update({ where: { id: row.id }, data: { unitPrice: 0, subtotal: 0 } });
    await prisma.order.update({ where: { id: s.order.id }, data: { total: 16, subtotal: 16 } });
    await prisma.invoice.update({ where: { id: s.invoice.id }, data: { total: 16, subtotal: 16 } });
    const saved: any = await save(s, { ...(await bodyOf(s, null)), notes: "Ring" });
    expect(await takenOff(s)).toMatchObject({ billed: [8, 16], totals: [16, 16, 0] });
    expect(saved.notice).toContain("stayed on the invoice. ");
  }, 90_000);

  it("W-2956: a refusal the take-off did not cause stays: a cut of the other line", async () => {
    const s = await seedLoose();
    await memoOnOtherLine(s);
    await money(s, 36);
    const body = await bodyOf(s, null, { plain: { qty: 1 } });
    await expect(save(s, body)).rejects.toMatchObject({ status: 409 });
    expect((await takenOff(s)).totals).toEqual([36, 36, 0]);
  }, 90_000);

  it("W-2956: paid, a stale screen is still refused as stale", async () => {
    const s = await seedLoose();
    await money(s, 36);
    const body = { ...(await bodyOf(s, null)), expectedUpdatedAt: new Date(0).toISOString() };
    await expect(save(s, body)).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
  }, 90_000);

  it.each([
    ["removed", null],
    ["sent as 0 pieces", { qty: 0, unitLabel: undefined, boxes: 0, pieces: 0 }],
  ] as const)(
    "W-2956: an unanswered take-off (%s) still asks where the goods went",
    async (_what, caseLine) => {
      const s = await seedLoose();
      await cover(s, "memo");
      await money(s, 36);
      const body = { ...(await bodyOf(s, caseLine)), shippedLines: [] };
      await expect(save(s, body)).rejects.toMatchObject({ status: 409 });
      expect((await takenOff(s)).billed).toEqual([8, 16]);
    },
    90_000,
  );

  it("W-2956: the only goods line taken off with a note keeps the line and saves the note", async () => {
    const s = await seedLoose();
    const other = await prisma.invoiceItem.findFirstOrThrow({
      where: { orderItemId: s.plain!.id },
    });
    await prisma.invoiceItem.delete({ where: { id: other.id } });
    await prisma.orderItem.delete({ where: { id: s.plain!.id } });
    await prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        description: "Returned check fee",
        systemKind: "NSF_FEE",
        qty: 1,
        unitPrice: 20,
        subtotal: 20,
      } as any,
    });
    await prisma.order.update({ where: { id: s.order.id }, data: { total: 16, subtotal: 16 } });
    const body = await bodyOf({ ...s, plain: undefined } as any, null);
    const saved: any = await save(s, { ...body, notes: "Ring" });
    expect(saved.notice).toContain("with nothing on it.");
    expect(await takenOff(s)).toMatchObject({ billed: [8, 16], invoiceLines: 1 });
  }, 90_000);

  it("W-2956: a credit memo tied to no line still refuses a save that lowers the total, as before", async () => {
    const s = await seedLoose();
    await cover(s, "untied memo");
    const body = await bodyOf(s, null, { plain: { unitPrice: 4, overrideReason: "Agreed" } });
    const said = (await preview(s, body)).saleEdit!.byAnswer.KEPT;
    expect(said.wouldRefuse).toBe("ORDER_EDIT_BELOW_CREDIT");
    expect(said.notice).toBeUndefined();
    await expect(save(s, body)).rejects.toMatchObject({ status: 409 });
    expect((await takenOff(s)).totals).toEqual([36, 36, 0]);
  }, 90_000);
});
