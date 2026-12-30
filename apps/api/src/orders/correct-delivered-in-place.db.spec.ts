/**
 * W-3175: an admin corrects a DELIVERED order in one save. The order stays DELIVERED on its old day; the shelf, the order and
 * its invoice follow the change. Real OrdersService and InvoicesService over Postgres; every entry is what the order page sends
 * for the line as the server returned it. A line whose box size changed since the sale, a save with no mark, an employee, a
 * buyer and a driver keep the answer they always got.
 *
 * Test tenants only (qa-w3175-*); acme placeholders. Run via `npm run local:test:db`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { describeDb } from "../common/testing/db-spec";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "../invoices/correction/testing/invoice-led-db-harness";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const run = randomUUID().slice(0, 8);
const DAY = new Date("2026-12-03T18:30:00.000Z");

type Sold = {
  pack: number | null;
  qty: number;
  boxes?: number;
  pieces?: number;
  unitLabel?: string;
};
const PIECES: Sold = { pack: null, qty: 10 };
const BOXES: Sold = { pack: 24, qty: 10 };
const SPLIT: Sold = { pack: 24, qty: 240, boxes: 10, pieces: 0 };
type Setup = {
  two?: boolean;
  on?: boolean;
  packAfter?: number;
  paid?: number;
  openReturn?: boolean;
  ownLine?: boolean;
  /** Billed short: 6 of the 10 boxes, or all of A and none of C. */
  short?: "line" | "order";
  /** A named unit of A: label, pieces in it, price. */
  unit?: [string, number, number];
  /** W-3487: two waiting orders of 6 and 4, joined by this door, then handed over. */
  joined?: "mergeAllPendingForCustomer" | "forceConsolidateCustomer";
};
type Count = { qty?: number; boxes?: number; pieces?: number };
type Change = Count & { price?: number; remove?: boolean; add?: number };

describeDb("W-3175: a Delivered order is corrected without Reopen", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let prisma: any;
  let orders: any;
  const tenantIds: string[] = [];
  const statusChanged = jest.fn();

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    prisma = h.prisma;
    orders = h.orders;
    const wired = orders.gateway;
    orders.gateway = new Proxy(wired, {
      get: (t, k) => (k === "emitOrderStatusChanged" ? statusChanged : t[k]),
    });
  }, 120_000);
  afterAll(async () => {
    await deleteTestTenants(prisma, tenantIds);
    await prisma?.$disconnect();
  }, 120_000);

  /** W-3487: what joining two orders must leave alone: stock on hand, average cost, and the log's rows but for their order. */
  async function stockFacts(productId: string) {
    const p = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
    const rows = await prisma.stockMovement.findMany({
      where: { productId },
      orderBy: { id: "asc" },
    });
    return {
      ...{ onHand: Number(p.currentStock), averageCost: Number(p.averageCost) },
      ledger: [rows.length, rows.reduce((n: number, r: any) => n + Number(r.quantity), 0)],
      rows: rows.map(({ reference: _moved, ...rest }: any) => rest),
    };
  }

  /** A sale handed over on DAY: 10 of A at 50.00 (and 5 of C at 10.00), 1000 of each on the shelf before it. */
  async function sell(sold: Sold, setup: Setup = {}) {
    const slug = assertTestTenant(
      `qa-w3175-${run}-${tenantIds.length + 1}`,
      "correct-delivered-in-place.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `Acme ${slug}` } })).id;
    tenantIds.push(tenantId);
    if (setup.on) {
      h.switchOn.add(tenantId);
      await prisma.tenantFeatureConfig.create({
        data: { tenantId, featureKey: INVOICE_EDIT_MOVES_STOCK_KEY, mode: "on", reason: "seed" },
      });
    }
    const person = async (role: string) => {
      const name = `${role.toLowerCase()}-${slug}`;
      const u = await prisma.user.create({
        data: { email: `${name}@example.invalid`, username: name, role, tenantId },
      });
      return {
        ...{ sub: u.id, username: name, role, status: "ACTIVE", forcePasswordChange: false },
        ...{ tenantId, tenantSlug: slug },
      };
    };
    const admin = await person("TENANT_ADMIN");
    const buyer = await person("CUSTOMER");
    const customer = await prisma.customer.create({
      data: { userId: buyer.sub, businessName: "Acme Shop", contactName: "Tester", tenantId },
    });
    const product = async (unitsPerBox: number | null, pricePerUnit: number) =>
      (
        await prisma.product.create({
          data: {
            ...{ name: `Acme ${randomUUID().slice(0, 6)}`, sku: randomUUID().slice(0, 8) },
            ...{ unit: "Box", pricePerUnit, currentStock: 1000, unitsPerBox, tenantId },
          },
        })
      ).id as string;
    const a = await product(sold.pack, 50);
    const c = await product(null, 10);
    if (setup.unit) {
      const [label, factorToBase, price] = setup.unit;
      await prisma.productUnit.create({
        data: { tenantId, productId: a, label, factorToBase, price },
      });
    }
    const { pack: _pack, ...count } = sold;
    const items = [{ productId: a, ...count }, ...(setup.two ? [{ productId: c, qty: 5 }] : [])];
    const inRun = <T>(fn: () => Promise<T>): Promise<T> => h.tenantCtx.run(tenantId, fn);
    const joinedSale = async (door: NonNullable<Setup["joined"]>) => {
      await prisma.product.update({ where: { id: a }, data: { averageCost: 20 } });
      for (const qty of [6, 4]) {
        const items = [{ productId: a, qty }];
        // eslint-disable-next-line no-await-in-loop -- the second order is the newer one, the one kept
        const o: any = await inRun(() =>
          orders.create({ customerId: customer.id, items }, admin, { skipAutoMerge: true }),
        );
        // eslint-disable-next-line no-await-in-loop
        await prisma.order.update({ where: { id: o.id }, data: { skipAutoMerge: false } });
      }
      const before = await stockFacts(a);
      await inRun(() => orders[door](customer.id));
      expect([before, await stockFacts(a)]).toEqual([before, before]);
      expect(before).toMatchObject({ onHand: 880, averageCost: 20, ledger: [2, -120] });
      const { id } = await prisma.order.findFirstOrThrow({ where: { tenantId } });
      for (const status of ["CONFIRMED", "DELIVERED"])
        // eslint-disable-next-line no-await-in-loop -- one step after the other
        await inRun(() => orders.changeStatus(id, { status }, admin));
      const bill = await prisma.invoice.findFirstOrThrow({ where: { orderId: id } });
      return prisma.invoice.update({ where: { id: bill.id }, data: { status: "SENT" } });
    };
    const oneSale = () =>
      orders.createSale(
        { customerId: customer.id, items, deliveredNow: true, orderDate: "2026-12-01" },
        admin,
      );
    const invoice: any = setup.joined ? await joinedSale(setup.joined) : await inRun(oneSale);
    const orderId = invoice.orderId as string;
    await prisma.order.update({ where: { id: orderId }, data: { deliveredAt: DAY } });
    if (setup.packAfter)
      await prisma.product.update({ where: { id: a }, data: { unitsPerBox: setup.packAfter } });
    if (setup.paid) {
      await prisma.invoicePayment.create({
        data: {
          ...{ invoiceId: invoice.id, amount: setup.paid, method: "CASH", tenantId },
          ...{ status: "PAID", paidAt: DAY },
        },
      });
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { status: setup.paid === 500 ? "PAID" : "PARTIAL" },
      });
    }
    if (setup.ownLine) {
      const own = { description: "Delivery help", qty: 1, unitPrice: 20, subtotal: 20 };
      await prisma.invoiceItem.create({ data: { tenantId, invoiceId: invoice.id, ...own } });
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { subtotal: 520, total: 520 },
      });
    }
    if (setup.short) {
      const line = setup.short === "line" ? a : c;
      const [billed, total] = setup.short === "line" ? [6, 300] : [0, 500];
      await prisma.orderItem.updateMany({
        where: { orderId, productId: line },
        data: { invoicedQty: billed },
      });
      const row = { invoiceId: invoice.id, productId: line };
      if (billed)
        await prisma.invoiceItem.updateMany({
          where: row,
          data: { qty: billed, subtotal: total },
        });
      else await prisma.invoiceItem.deleteMany({ where: row });
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { subtotal: total, total },
      });
    }
    const openReturn = () =>
      prisma.return.create({
        data: {
          ...{ tenantId, orderId, customerId: customer.id },
          ...{ reason: "EXCESS_ORDER", status: "PENDING" },
        },
      });
    if (setup.openReturn) await openReturn();
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: a } });
    return { tenantId, orderId, a, c, lineId: line.id, admin, buyer, person, inRun, openReturn };
  }
  type Sale = Awaited<ReturnType<typeof sell>>;

  const pageLine = async (s: Sale) => {
    const page: any = await s.inRun(() => orders.findOne(s.orderId, s.admin));
    return page.lineItems.find((l: any) => l.id === s.lineId);
  };

  /** What the order page sends for one change, from the line as the server returned it (`buildItemUpdates`). */
  function sent(s: Sale, line: any, ch: Change, mark = true) {
    const correct = mark && line.lineEditMode === "CORRECT";
    const added = ch.add ? [{ productId: s.c, qty: ch.add, unitPrice: 10 }] : [];
    if (ch.remove)
      return [{ id: line.id, action: "DELETE", ...(correct ? { deliveredTo: 0 } : {}) }];
    const { boxes, pieces = 0 } = ch;
    const counted = ch.qty != null || boxes != null;
    if (!counted && ch.price == null) return added;
    const own = line.boxes != null ? { boxes: line.boxes, pieces: line.pieces ?? 0 } : {};
    const held = correct ? {} : { qty: Number(line.qty), ...own };
    const typed =
      boxes != null
        ? {
            qty: boxes * Number(line.unitsPerBox ?? line.product.unitsPerBox) + pieces,
            boxes,
            pieces,
          }
        : { qty: ch.qty };
    return [
      {
        ...{ id: line.id, action: "UPDATE" },
        ...(counted ? { ...typed, ...(correct ? { correctDelivered: true } : {}) } : held),
        ...(ch.price != null ? { unitPrice: ch.price } : {}),
      },
      ...added,
    ];
  }

  const save = (s: Sale, items: unknown[], user: any = s.admin, more: object = {}) =>
    s.inRun(() => orders.updateOrderItems(s.orderId, { items, replaceAll: false, ...more }, user));
  const change = async (s: Sale, ch: Change, mark = true) =>
    save(s, sent(s, await pageLine(s), ch, mark));
  /** The code and words of a refused save, or "saved". */
  const answer = (p: Promise<unknown>) =>
    p.then(
      () => "saved",
      (e: any) => `${e?.response?.code ?? e?.status}: ${e?.response?.message ?? e?.message}`,
    );

  /** The shelf of A, the order's total, its live invoice, and the two things a correction never touches. */
  async function state(s: Sale) {
    const order = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    const invoices = await prisma.invoice.findMany({ where: { orderId: s.orderId } });
    const product = await prisma.product.findUniqueOrThrow({ where: { id: s.a } });
    return {
      shelf: Number(product.currentStock),
      order: Number(order.total),
      invoice: invoices.map((i: any) => Number(i.total)),
      status: order.status,
      day: order.deliveredAt.toISOString(),
    };
  }
  /** Runs `act` and checks where the sale ends: same status, same day, no status event. */
  async function endsAt(s: Sale, act: () => Promise<unknown>, shelf: number, total: number) {
    statusChanged.mockClear();
    await act();
    expect(statusChanged).not.toHaveBeenCalled();
    expect(await state(s)).toEqual({
      ...{ shelf, order: total, invoice: [total] },
      ...{ status: "DELIVERED", day: DAY.toISOString() },
    });
  }

  it.each<[string, Sold, Setup, Change[], number, number]>([
    ["pieces 10 to 7", PIECES, {}, [{ qty: 7 }], 993, 350],
    ["10 boxes of 24 to 7", BOXES, {}, [{ boxes: 7 }], 832, 350],
    ["10 stored split boxes to 7", SPLIT, {}, [{ boxes: 7 }], 832, 350],
    ["7 boxes, then 5", BOXES, {}, [{ boxes: 7 }, { boxes: 5 }], 880, 250],
    ["7 boxes, then 11", BOXES, {}, [{ boxes: 7 }, { boxes: 11 }], 736, 550],
    ["10 boxes to 10 loose pieces", BOXES, {}, [{ boxes: 0, pieces: 10 }], 990, 20.83],
    ["7 boxes at 45.00 in one save", BOXES, {}, [{ boxes: 7, price: 45 }], 832, 315],
    ["7 boxes and a new line in one save", BOXES, {}, [{ boxes: 7, add: 2 }], 832, 370],
    ["one line of two removed", BOXES, { two: true }, [{ remove: true }], 1000, 50],
    ["part paid 100, 10 boxes to 7", BOXES, { paid: 100 }, [{ boxes: 7 }], 832, 350],
    // as before this change
    ["pieces 10 to 12", PIECES, {}, [{ qty: 12 }], 988, 600],
    ["10 boxes to 11", BOXES, {}, [{ boxes: 11 }], 736, 550],
    ["a line added", BOXES, {}, [{ add: 2 }], 760, 520],
    ["price 50.00 to 45.00 on the page", BOXES, {}, [{ price: 45 }], 760, 450],
    ["box size 24 to 12 since, to 7", BOXES, { packAfter: 12 }, [{ boxes: 7 }], 760, 350],
    ["an open return, to 7", BOXES, { openReturn: true }, [{ boxes: 7 }], 760, 350],
    ["invoice-first switch on, to 7", BOXES, { on: true }, [{ boxes: 7 }], 832, 350],
  ])(
    "%s",
    async (_name, sold, setup, changes, shelf, total) => {
      const s = await sell(sold, setup);
      await endsAt(
        s,
        async () => {
          for (const ch of changes) await change(s, ch);
        },
        shelf,
        total,
      );
    },
    60_000,
  );

  it.each([
    ["paid in full", 500, 150],
    ["part paid 400.00", 400, 50],
  ])(
    "%s: 10 boxes to 7 leaves the invoice paid and the rest as the customer's credit",
    async (_name, paid, credit) => {
      const s = await sell(BOXES, { paid });
      await endsAt(s, () => change(s, { boxes: 7 }), 832, 350);
      const where = { tenantId: s.tenantId };
      expect((await prisma.invoice.findFirstOrThrow({ where })).status).toBe("PAID");
      const advances = await prisma.advancePayment.findMany({ where });
      expect(advances.map((a: any) => Number(a.amount))).toEqual([credit]);
    },
    60_000,
  );

  it.each(["mergeAllPendingForCustomer", "forceConsolidateCustomer"] as const)(
    "W-3487: 6 and 4 boxes of 12 joined by %s, delivered, then 10 boxes to 7 in one save",
    async (joined) => {
      const s = await sell({ pack: 12, qty: 10 }, { joined });
      const rows = await prisma.stockMovement.findMany({
        where: { tenantId: s.tenantId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      expect(rows.map((r: any) => [r.reference, Number(r.quantity), r.notes])).toEqual([
        [`ORDER:${s.orderId}`, -72, "CREATE"],
        [`ORDER:${s.orderId}`, -48, "CREATE"],
      ]);
      expect(await state(s)).toMatchObject({ shelf: 880, order: 500, invoice: [500] });
      expect((await pageLine(s)).lineEditMode).toBe("CORRECT"); // was "Reopen the order"
      await endsAt(s, () => change(s, { boxes: 7 }), 916, 350);
    },
    60_000,
  );

  it("a price sent alone is saved, never dropped", async () => {
    const s = await sell(BOXES);
    const only = [{ id: s.lineId, action: "UPDATE", unitPrice: 45 }];
    await endsAt(s, () => save(s, only), 760, 450);
  }, 60_000);

  it.each([
    ["whole boxes", BOXES],
    ["stored split boxes", SPLIT],
  ])(
    "a new price beside a return on the same save is still saved (%s)",
    async (_name, sold) => {
      const s = await sell(sold);
      const wired = orders.inlineReturns;
      orders.inlineReturns = {
        assertInlineReturnAllowed: async () => undefined,
        preflightCapture: async () => 1,
        reserveCreditNoteNumber: async () => "CM-1",
        lockCustomerInTx: async () => undefined,
        captureAndIssueInTx: async () => ({ minted: null }),
      };
      try {
        const items = sent(s, await pageLine(s), { price: 45 });
        const more = { inlineReturn: { items: [] } };
        await endsAt(s, () => save(s, items, s.admin, more), 760, 450);
      } finally {
        orders.inlineReturns = wired;
      }
    },
    60_000,
  );

  // Another unit is no correction: the page marks it (or sends no quantity when the number stays), and it saves as before.
  const PALLET: [string, number, number] = ["Pallet", 240, 480];
  it.each<[string, Sold, [string, number, number], object, number, number]>([
    ["10 boxes to 1 Pallet", BOXES, PALLET, { qty: 1 }, 760, 480],
    ["10 boxes to 2 Pallets", BOXES, PALLET, { qty: 2 }, 520, 960],
    ["10 pieces to 1 Pack of 10", PIECES, ["Pack", 10, 480], { qty: 1 }, 990, 480],
    ["10 stored split boxes to 1 Pallet", SPLIT, PALLET, { qty: 1 }, 760, 480],
    ["1 box to 1 Pallet, no quantity sent", { pack: 24, qty: 1 }, PALLET, {}, 760, 480],
    [
      "1 box to a unit at the same price, with a note",
      { pack: 24, qty: 1 },
      ["Tray", 48, 50],
      { notes: "Trays now" },
      952,
      50,
    ],
  ])(
    "another unit: %s",
    async (_name, sold, unit, more: { qty?: number; notes?: string }, shelf, total) => {
      const s = await sell(sold, { unit });
      const entry = {
        ...{ id: s.lineId, action: "UPDATE", unitLabel: unit[0], productId: s.a, ...more },
        ...(more.qty != null ? { correctDelivered: true } : {}),
        ...(more.notes ? {} : { unitPrice: unit[2] }),
      };
      await endsAt(s, () => save(s, [entry]), shelf, total);
      const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.lineId } });
      expect(line).toMatchObject({ unitLabel: unit[0], notes: more.notes ?? null });
    },
    60_000,
  );

  it("another unit beside a correction of a second line: both are saved", async () => {
    const s = await sell(BOXES, { two: true, unit: PALLET });
    const second = await prisma.orderItem.findFirstOrThrow({ where: { productId: s.c } });
    const mark = { action: "UPDATE", correctDelivered: true };
    const items = [
      { id: s.lineId, ...mark, qty: 1, unitLabel: "Pallet", productId: s.a, unitPrice: 480 },
      { id: second.id, ...mark, qty: 3 },
    ];
    await endsAt(s, () => save(s, items), 760, 510);
    const c = await prisma.product.findUniqueOrThrow({ where: { id: s.c } });
    expect(Number(c.currentStock)).toBe(997);
  }, 60_000);

  it("a new price sent alone for a line sold by the Case keeps its count", async () => {
    const s = await sell({ pack: 24, qty: 2, unitLabel: "Case" }, { unit: ["Case", 12, 30] });
    const line = { id: s.lineId, action: "UPDATE", unitLabel: "Case", productId: s.a };
    await endsAt(s, () => save(s, [{ ...line, unitPrice: 28 }]), 976, 56);
  }, 60_000);

  it.each<[string, Sold, "return" | "box size"]>([
    ["whole boxes, a return opened", BOXES, "return"],
    ["whole boxes, the box size changed", BOXES, "box size"],
    ["stored split boxes, a return opened", SPLIT, "return"],
    ["stored split boxes, the box size changed", SPLIT, "box size"],
  ])(
    "a new price is saved when the line stopped being correctable after the page was opened: %s",
    async (_name, sold, event) => {
      const s = await sell(sold);
      const items = sent(s, await pageLine(s), { price: 45 });
      expect(items[0]).not.toHaveProperty("qty");
      if (event === "return") await s.openReturn();
      else await prisma.product.update({ where: { id: s.a }, data: { unitsPerBox: 12 } });
      await endsAt(s, () => save(s, items), 760, 450);
    },
    60_000,
  );

  it.each<[string, Setup, number, number]>([
    ["6 of the 10 boxes billed", { short: "line" }, 500, 300],
    ["the second line not billed", { short: "order", two: true }, 550, 500],
  ])(
    "partly invoiced (%s): 10 boxes to 7 is refused with today's words, a new price is saved",
    async (_name, setup, order, billed) => {
      const s = await sell(BOXES, setup);
      const cut = { id: s.lineId, action: "UPDATE", qty: 7 };
      for (const item of [cut, { ...cut, correctDelivered: true }])
        expect(await answer(save(s, [item]))).toBe(
          "LINE_ALREADY_DELIVERED: Reopen the order to correct delivered items.",
        );
      expect(await state(s)).toMatchObject({ shelf: 760, order, invoice: [billed] });
      await change(s, { price: 45 });
      expect(await state(s)).toMatchObject({ shelf: 760, order: order - 50 });
    },
    60_000,
  );

  // W-3647: a line's own discount would be lost by a correction, so its order asks for Reopen, as before.
  it.each<[string, object, object]>([
    ["on the invoice", { discount: 20 }, {}],
    ["left only in the order line's amount", {}, { subtotal: 480 }],
  ])(
    "a delivered line with a discount %s still asks for Reopen: 550.00 less 20.00, 10 boxes to 7",
    async (_name, onInvoice, onLine) => {
      const s = await sell(BOXES, { two: true });
      await prisma.invoiceItem.updateMany({
        where: { productId: s.a },
        data: { subtotal: 480, ...onInvoice },
      });
      await prisma.orderItem.update({ where: { id: s.lineId }, data: onLine });
      await prisma.invoice.updateMany({
        where: { orderId: s.orderId },
        data: { subtotal: 530, total: 530 },
      });
      expect((await pageLine(s)).lineEditMode).toBe("LOCKED");
      const cut = { id: s.lineId, action: "UPDATE", qty: 7, correctDelivered: true };
      expect(await answer(save(s, [cut]))).toBe(
        "LINE_ALREADY_DELIVERED: Reopen the order to correct delivered items.",
      );
      expect(await state(s)).toMatchObject({ shelf: 760, invoice: [530] });
    },
    60_000,
  );

  it("a save with no mark (an old page, a phone) moves the money and no stock, as before", async () => {
    const s = await sell(BOXES);
    await endsAt(s, () => change(s, { boxes: 7 }, false), 760, 350);
    const t = await sell(PIECES);
    expect(await answer(change(t, { remove: true }, false))).toMatch(/^LINE_ALREADY_DELIVERED: /);
  }, 60_000);

  it("the box size changed since the sale: taking the line off is refused with today's words", async () => {
    const s = await sell(BOXES, { two: true, packAfter: 12 });
    const items = [{ id: s.lineId, action: "DELETE", deliveredTo: 0 }];
    expect(await answer(save(s, items))).toBe(
      "LINE_ALREADY_DELIVERED: Reopen the order to correct delivered items.",
    );
    expect(await state(s)).toMatchObject({ shelf: 760, order: 550 });
  }, 60_000);

  it("an employee, a buyer and a driver get the answer they always got", async () => {
    const s = await sell(PIECES);
    const cut = [{ id: s.lineId, action: "UPDATE", qty: 7, correctDelivered: true }];
    const said: Record<string, string> = {};
    for (const role of ["OPERATOR", "DRIVER"])
      said[role] = await answer(save(s, cut, await s.person(role)));
    said.CUSTOMER = await answer(
      save(s, [{ productId: s.a, qty: 7 }], s.buyer, { replaceAll: undefined }),
    );
    expect(said).toEqual({
      OPERATOR:
        "LINE_ALREADY_DELIVERED: This line's quantity can't be less than what was delivered. To take goods back, record a return.",
      DRIVER: "403: You do not have access to this order",
      CUSTOMER: "403: This order is already out for delivery. Send a change request instead.",
    });
    expect(await state(s)).toMatchObject({ shelf: 990, order: 500, invoice: [500] });
  }, 60_000);

  it("an invoice with a line of its own is refused with the step to take, nothing written", async () => {
    const s = await sell(BOXES, { ownLine: true });
    expect(await answer(change(s, { boxes: 7 }))).toMatch(
      /Make the change on the invoice itself\.$/,
    );
    expect(await state(s)).toMatchObject({ shelf: 760, order: 500, invoice: [520] });
  }, 60_000);
});
