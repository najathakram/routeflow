/**
 * W-3487, W-3188, W-2865: staff's Merge keeps what was typed on either order: the larger shipping fee once, every note, the
 * urgent mark, and the newest typed price (else the open line's agreed one). Real Postgres, the real create door on its real
 * lock. Every row is saved once more with nothing changed: the same total.
 *
 * Runs only under `npm run local:test:db`, on one throwaway `qa-w3487-<run>` tenant; afterAll deletes its rows.
 */
jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaClient, UserRole } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { BuyerController } from "../buyer/buyer.controller";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbOrdersService } from "../common/testing/orders-service-db-harness";
import { _resetLockPoolForTests } from "../common/db-locks";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OrdersController } from "./orders.controller";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Line = {
  qty: number;
  unitPrice?: number;
  notes?: string;
  boxes?: number;
  pieces?: number;
  of?: "plum";
};
type Side = { items: Line[]; shippingFee?: number; notes?: string; urgent?: boolean };
type Row = {
  open: Side;
  add: Side;
  total: number;
  /** What the kept order says: its fee, notes, urgent mark, and the first line's price and note. */
  says?: Record<string, unknown>;
  by?: "staff" | "no price right" | "customer";
  of?: "can" | "box";
  /** The list price once the open order is in. */
  list?: number;
  limit?: number;
  /** Refused over that limit, as before: the open order keeps its total. */
  over?: boolean;
  promo?: boolean;
  /** The open line as an older promotion left it, at 36.00. */
  held?: object;
};

const one = (qty: number, unitPrice?: number, more: Partial<Line> = {}): Side => ({
  items: [{ qty, ...(unitPrice != null && { unitPrice }), ...more }],
});
const boxes = (n: number, loose: number, unitPrice?: number): Side =>
  one(n * 12 + loose, unitPrice, { boxes: n, pieces: loose });

const plums = (qty: number): Side => ({ items: [{ of: "plum", qty }] });
const both = (...prices: number[]): Side => ({
  items: prices.map((unitPrice) => ({ qty: 1, unitPrice })),
});
const free = { held: { promoFreeUnits: 2, subtotal: 36 }, open: one(6, 9) };

/** Peach cans at 10.00 each; a box of 12 at 60.00; plums at 4.00. */
const ROWS: Record<string, Row> = {
  "a fee, a note and urgent typed on the new order": {
    open: { ...one(10), notes: "A" },
    add: { ...one(5), shippingFee: 25, notes: "B", urgent: true },
    total: 175,
    says: { fee: 25, notes: "A\nB", urgent: true },
  },
  "a larger fee on the new order": {
    open: { ...one(10), shippingFee: 10 },
    add: { ...one(5), shippingFee: 25 },
    total: 175,
    says: { fee: 25, notes: null, urgent: false },
  },
  "a smaller fee on the new order; the open one's note and mark stay": {
    open: { ...one(10), shippingFee: 25, notes: "A\n\nB", urgent: true },
    add: { ...one(5), shippingFee: 10, notes: "B" },
    total: 175,
    says: { fee: 25, notes: "A\n\nB", urgent: true },
  },
  "a price typed on both": { open: one(1, 13), add: one(1, 15), total: 30, says: { price: 15 } },
  "a price typed on the new one only": { open: one(1), add: one(1, 8), total: 16 },
  "a discounted price on the open one": { open: one(2, 8), add: one(1), total: 24 },
  "a price above list on the open one": { open: one(2, 13), add: one(1), total: 39 },
  "the open one's own price typed again after the list moved": {
    open: one(1),
    add: one(1, 10),
    list: 12,
    total: 20,
  },
  "the customer's own cart": { open: one(2, 8), add: one(1), by: "customer", total: 24 },
  "staff without the price right": {
    open: one(1, 13),
    add: one(1, 15),
    by: "no price right",
    total: 26,
    says: { price: 13 },
  },
  "a discounted price, staff without the price right": {
    open: one(2, 8),
    add: one(1),
    by: "no price right",
    total: 24,
  },
  "boxes of 12 with loose pieces, a price per box": {
    of: "box",
    open: boxes(1, 6, 50),
    add: boxes(1, 6, 55),
    total: 165,
  },
  "buy 2 get 1 free, no price typed": { promo: true, open: one(3), add: one(3), total: 40 },
  "buy 2 get 1 free, a price typed": { promo: true, open: one(3), add: one(3, 9), total: 54 },
  "a note on the line of each": {
    open: one(1, undefined, { notes: "cold" }),
    add: one(1, undefined, { notes: "ripe" }),
    total: 20,
    says: { line: "cold\nripe" },
  },
  "a credit limit the goods alone fit": {
    limit: 160,
    open: one(10),
    add: { ...one(5), shippingFee: 25 },
    total: 175,
  },
  "a credit limit the open price fits": {
    limit: 28,
    open: one(1, 13),
    add: one(1, 15),
    total: 30,
  },
  "an agreed price above today's list": { open: one(2, 8), list: 5, add: one(1), total: 15 },
  "an agreed price above today's list, a limit of just that": {
    limit: 15,
    open: one(2, 8),
    list: 5,
    add: one(1),
    total: 15,
  },
  "an agreed price above today's list, typed again": {
    limit: 15,
    open: one(2, 8),
    list: 5,
    add: one(1, 8),
    total: 24,
  },
  "a typed price above today's list": { open: one(2, 13), list: 5, add: one(1), total: 39 },
  "a limit the open price fits, today's list typed": {
    limit: 39,
    open: one(2, 13),
    list: 15,
    add: one(1, 15),
    total: 45,
  },
  "a limit free units fit, the list typed": { ...free, limit: 45, add: one(1, 10), total: 50 },
  "a limit only the fee breaks, free units shared by two lines": {
    promo: true,
    limit: 90,
    open: { items: [{ qty: 6 }, { qty: 1 }] },
    add: { ...one(6), shippingFee: 25 },
    total: 115,
  },
  "two agreed lines keep the free units of an older promotion": {
    ...free,
    open: { items: [...free.open.items, ...free.open.items] },
    add: plums(2),
    total: 80,
  },
  "a limit free units break": { ...free, limit: 44.99, add: one(1, 10), over: true, total: 36 },
  "a limit only the fee breaks, on an order today's list makes smaller": {
    limit: 17.99,
    open: one(2),
    list: 5,
    add: { ...plums(2), shippingFee: 25 },
    total: 43,
  },
  "one product on two lines, a limit the goods break": {
    limit: 40,
    open: both(13, 20),
    add: plums(2),
    over: true,
    total: 33,
  },
  "the same, the lines the other way round": {
    limit: 40,
    open: both(20, 13),
    add: plums(2),
    over: true,
    total: 33,
  },
  "one product on two lines, a limit the goods fit": {
    limit: 41,
    open: both(13, 20),
    add: plums(2),
    total: 41,
  },
  "one product on two lines, a price typed, a limit the open prices fit": {
    limit: 46,
    open: both(13, 20),
    add: one(1, 15),
    total: 50,
  },
};

/**
 * One product on several lines, buy 2 get 1 free; the new order's piece (or box) joins the first. `page`: what the order's
 * own page stores for the same change, the same as the merge unless the list price fell.
 */
type Split = {
  open: Line[];
  at?: number;
  agreed?: number;
  /** The one at 8.00 that staff set (MANUAL), not a discount. */
  manual?: number;
  list?: number;
  box?: boolean;
  total: number;
  page?: number;
};
const qtys = (...all: number[]): Line[] => all.map((qty) => ({ qty }));
const SPLITS: Record<string, Split> = {
  "4 and 5, 9.00 typed": { open: qtys(4, 5), at: 9, total: 85 },
  "5 and 4, 9.00 typed": { open: qtys(5, 4), at: 9, total: 84 },
  "1 and 8, 9.00 typed": { open: qtys(1, 8), at: 9, total: 78 },
  "three lines, 9.00 typed": { open: qtys(4, 5, 3), at: 9, total: 105 },
  "boxes with loose pieces, 54.00 typed": {
    box: true,
    open: [...boxes(2, 6).items, ...boxes(3, 0).items],
    at: 54,
    total: 309,
  },
  "the first agreed at 8.00, no price typed": { open: qtys(4, 5), agreed: 0, total: 80 },
  "the first agreed at 8.00, 9.00 typed": { open: qtys(4, 5), agreed: 0, at: 9, total: 85 },
  "the second agreed at 8.00, no price typed": { open: qtys(5, 4), agreed: 1, total: 72 },
  "the second agreed at 8.00, 9.00 typed": { open: qtys(4, 5), agreed: 1, at: 9, total: 85 },
  "9.00 typed, the list price rose": { open: qtys(4, 5), at: 9, list: 15, total: 85 },
  "the second agreed at 8.00, the list price typed": {
    open: qtys(4, 5),
    agreed: 1,
    at: 10,
    total: 80,
  },
  "the second agreed at 8.00, the list price rose and is typed": {
    open: qtys(6, 4),
    agreed: 1,
    at: 15,
    list: 15,
    total: 107,
  },
  "the second set to 8.00, the list price rose and is typed": {
    open: qtys(6, 3),
    manual: 1,
    at: 15,
    list: 15,
    total: 99,
  },
  "the second set to 8.00, no price typed": { open: qtys(6, 3), manual: 1, total: 74 },
  "one line, 9.00 typed": { open: qtys(6), at: 9, total: 63 },
  "two lines, the list price rose, no price typed": {
    open: qtys(4, 5),
    list: 15,
    total: 105,
    page: 70,
  },
  "two lines, the list price fell, no price typed": {
    open: qtys(4, 5),
    list: 5,
    total: 35,
    page: 70,
  },
  "one line, the list price rose and is typed": { open: qtys(6), at: 15, list: 15, total: 75 },
  "one line, the list price fell and is typed": { open: qtys(6), at: 5, list: 5, total: 25 },
  "two lines, the list price rose and is typed": { open: qtys(4, 5), at: 15, list: 15, total: 80 },
  "9.00 typed, the list price fell": { open: qtys(4, 5), at: 9, list: 5, total: 65, page: 85 },
};

describeDb("W-3487: staff's Merge keeps price, fee, notes and urgent, real Postgres", () => {
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w3487-${run}`, "merge-header.db.spec.ts");
  const raw = new PrismaClient({
    adapter: new PrismaPg({ connectionString: requireLocalDatabaseUrl() }),
  });
  const tenantCtx = new TenantContextService();
  const prisma = new PrismaService(tenantCtx);
  const orders = buildDbOrdersService(prisma, tenantCtx);
  orders.gateway.emitUrgentOrder = jest.fn();
  const door = (proto: object) =>
    Object.assign(Object.create(proto), {
      prisma,
      ordersService: orders,
      permissions: new OperatorPermissionsService(prisma),
      logger: new Logger("doors"),
    });
  const staffDoor = door(OrdersController.prototype);
  const buyerDoor = door(BuyerController.prototype);
  const ids: Record<string, string> = {};
  const staff: Record<string, any> = {};
  const as = <T>(fn: () => Promise<T>) => tenantCtx.run(ids.tenant, fn);
  const where = () => ({ where: { tenantId: ids.tenant } });

  const body = (side: Side, of: Row["of"] = "can") => ({
    customerId: ids.customer,
    ...side,
    items: side.items.map(({ of: other, ...l }) => ({ productId: ids[other ?? of], ...l })),
  });
  /** The open order as the doors meet it; only the customer's own gets a promotion's free units. */
  async function open(side: Side, of?: Row["of"], user = staff.staff) {
    const opts = { skipAutoMerge: true };
    const { id } = await as<any>(() => orders.create(body(side, of), user, opts));
    await raw.order.update({ where: { id }, data: { skipAutoMerge: false } });
    return id;
  }
  const merge = (dto: object, user = staff.staff, key?: string) =>
    as<any>(() => staffDoor.create({ mergeChoice: "merge", ...dto }, user, key));
  async function kept() {
    const [o, ...more] = await raw.order.findMany({ ...where(), include: { lineItems: true } });
    expect(more).toEqual([]);
    return o;
  }
  const saveAgain = async () => {
    const o = await kept();
    const items = o.lineItems.map((l) => ({ id: l.id, qty: Number(l.qty) }));
    await as(() => orders.updateOrderItems(o.id, { items }, staff.staff));
  };

  async function wipe() {
    await raw.regulatedSalesLedger.deleteMany(where());
    await raw.orderRevision.deleteMany(where());
    await raw.auditLog.deleteMany(where());
    await raw.stockMovement.deleteMany({
      where: { productId: { in: [ids.can, ids.box, ids.plum] } },
    });
    await raw.orderItem.deleteMany(where());
    await raw.order.deleteMany(where());
  }

  beforeAll(async () => {
    await prisma.$connect();
    ids.tenant = (await raw.tenant.create({ data: { slug, name: slug, status: "ACTIVE" } })).id;
    const tenantId = ids.tenant;
    const user = async (name: string, role: UserRole, deniedPermissionGroups: any[] = []) => {
      const username = `${name}-${run}`.replace(/ /g, "-");
      const email = `${username}@example.test`;
      const data = { email, username, role, tenantId, deniedPermissionGroups };
      const { id: sub } = await raw.user.create({ data });
      staff[name] = { sub, username, role, status: "ACTIVE", tenantId };
    };
    await user("staff", "OPERATOR");
    await user("no price right", "OPERATOR", ["PRICING"]);
    await user("no orders", "OPERATOR", ["ORDERS"]);
    await user("customer", "CUSTOMER");
    const acme = { businessName: "acme", contactName: "acme", tenantId };
    const customer = { ...acme, userId: staff.customer.sub };
    ids.customer = (await raw.customer.create({ data: customer })).id;
    const can = { tenantId, name: "Peach", unit: "each", pricePerUnit: 10, currentStock: 9999 };
    ids.can = (await raw.product.create({ data: can })).id;
    const plum = { ...can, name: "Plum", pricePerUnit: 4 };
    ids.plum = (await raw.product.create({ data: plum })).id;
    const box = { ...can, name: "Peach box", pricePerUnit: 60, unitsPerBox: 12 };
    ids.box = (await raw.product.create({ data: box })).id;
  });

  beforeEach(async () => {
    await wipe();
    orders.promotionsService = { activeForCatalog: async () => [] };
    await raw.product.update({ where: { id: ids.can }, data: { pricePerUnit: 10 } });
    await raw.customer.update({ where: { id: ids.customer }, data: { creditLimit: null } });
  });

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    await wipe().catch(swallow);
    await raw.product.deleteMany(where()).catch(swallow);
    await raw.customer.deleteMany(where()).catch(swallow);
    await raw.user.deleteMany(where()).catch(swallow);
    await raw.tenant.delete({ where: { id: ids.tenant } }).catch(swallow);
    await _resetLockPoolForTests();
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  it.each(Object.entries(ROWS))("%s", async (_name, row) => {
    if (row.promo) {
      const promo = { id: "promo", type: "BUY_N_GET_M", value: 1, minQty: 2, scope: "ALL" };
      orders.promotionsService = { activeForCatalog: async () => [promo] };
    }
    const id = await open(row.open, row.of, row.promo ? staff.customer : staff.staff);
    if (row.held) {
      await raw.orderItem.updateMany({ where: { orderId: id }, data: row.held });
      await raw.order.update({ where: { id }, data: { subtotal: 36, total: 36 } });
    }
    if (row.list)
      await raw.product.update({ where: { id: ids.can }, data: { pricePerUnit: row.list } });
    if (row.limit)
      await raw.customer.update({
        where: { id: ids.customer },
        data: { creditLimit: row.limit },
      });
    const by = row.by ?? "staff";
    if (by === "customer") {
      const ctx = { customerId: ids.customer, tenantId: ids.tenant, tenantSlug: slug };
      const buyer = { ...ctx, userId: staff.customer.sub, customer: { id: ids.customer } };
      const { customerId: _own, ...cart } = body(row.add);
      await as(() => buyerDoor.createOrder(cart, buyer));
    } else {
      const code = merge(body(row.add, row.of), staff[by]).then(
        () => undefined,
        (e) => e.getResponse().code,
      );
      expect(await code).toBe(row.over ? "CREDIT_LIMIT_EXCEEDED" : undefined);
    }

    const o = await kept();
    const says: Record<string, unknown> = {
      fee: Number(o.shippingFee),
      notes: o.notes,
      urgent: o.urgent,
      price: Number(o.lineItems[0].unitPrice),
      line: o.lineItems[0].notes,
    };
    const asked = Object.keys(row.says ?? {});
    const answer = (total: unknown) => ({
      total: Number(total),
      ...Object.fromEntries(asked.map((k) => [k, says[k]])),
    });
    expect(answer(o.total)).toEqual({ total: row.total, ...row.says });
    await raw.customer.update({ where: { id: ids.customer }, data: { creditLimit: null } });
    await saveAgain();
    expect(Number((await kept()).total)).toBe(row.total);
  });

  it.each(Object.entries(SPLITS))("free units of the other lines stay: %s", async (_name, row) => {
    const promo = { id: "promo", type: "BUY_N_GET_M", value: 1, minQty: 2, scope: "ALL" };
    orders.promotionsService = { activeForCatalog: async () => [promo] };
    const of = row.box ? "box" : "can";
    const start = async () => {
      await wipe();
      await raw.product.update({ where: { id: ids.can }, data: { pricePerUnit: 10 } });
      const id = await open({ items: row.open }, of, staff.customer);
      const lines = await raw.orderItem.findMany({
        where: { orderId: id },
        orderBy: { position: "asc" },
      });
      const eight = row.agreed ?? row.manual;
      if (eight != null) {
        const { id: lineId, qty } = lines[eight];
        const priceType = row.manual != null ? ("MANUAL" as const) : ("DISCOUNTED" as const);
        const own = { unitPrice: 8, priceType, originalPrice: 10 };
        const data = { ...own, overriddenBy: staff.staff.sub, promoFreeUnits: null };
        const subtotal = 8 * Number(qty);
        await raw.orderItem.update({ where: { id: lineId }, data: { ...data, subtotal } });
      }
      if (row.list)
        await raw.product.update({ where: { id: ids.can }, data: { pricePerUnit: row.list } });
      return { id, first: lines[0] };
    };
    const price = row.at != null && { unitPrice: row.at };

    const { id, first } = await start();
    const split = row.box && { boxes: first.boxes! + 1, pieces: first.pieces };
    const qty = Number(first.qty) + (row.box ? 12 : 1);
    const change = { id: first.id, action: "UPDATE", qty, ...split, ...price };
    await as(() => orders.updateOrderItems(id, { items: [change] }, staff.staff));
    const page = Number((await kept()).total);

    await start();
    await merge(body(row.box ? boxes(1, 0, row.at) : one(1, row.at), of));
    const saved = Number((await kept()).total);
    await saveAgain();
    const again = Number((await kept()).total);
    expect({ page, saved, again }).toEqual({
      page: row.page ?? row.total,
      saved: row.total,
      again: row.total,
    });
  });

  // CreateOrderModal.price-history.test.tsx holds the page to this body; its first answer is the question.
  const fromPage = (unitPrice?: number) => ({
    customerId: ids.customer,
    items: [{ productId: ids.can, qty: 1, ...(unitPrice != null && { unitPrice }) }],
    notes: "",
    urgent: false,
    fulfillPath: "ROUTE",
  });

  it.each([
    [1, 30],
    [2, 45],
  ])(
    "the page's own request: %s open at 13.00, today's list of 15.00 typed: %s.00",
    async (qty, total) => {
      await open(one(qty, 13));
      await raw.product.update({ where: { id: ids.can }, data: { pricePerUnit: 15 } });
      await merge(fromPage(15));
      const o = await kept();
      const line = [o.lineItems[0].priceType, Number(o.lineItems[0].unitPrice)];
      expect([line, Number(o.total)]).toEqual([["STANDARD", 15], total]);
    },
  );

  it.each([
    [1, "STANDARD", 10],
    [2, "SPECIAL", 8],
  ])(
    "a plain new order, tier %s: the %s price typed stores what a line with no price stores",
    async (pricingTier, priceType, price) => {
      const stored = async (typed?: number) => {
        await wipe();
        await as(() => staffDoor.create(fromPage(typed), staff.staff));
        const { lineItems, total } = await kept();
        const { id: _id, orderId: _order, createdAt: _at, updatedAt: _up, ...line } = lineItems[0];
        const remembered = await as(() => orders.getCustomerPriceHistory(ids.customer));
        return JSON.parse(JSON.stringify({ line, total, remembered }));
      };
      await raw.customer.update({ where: { id: ids.customer }, data: { pricingTier } });
      await raw.product.update({ where: { id: ids.can }, data: { priceTier2: 8 } });
      const plain = await stored();
      const typed = await stored(price);
      await raw.customer.update({ where: { id: ids.customer }, data: { pricingTier: 1 } });
      expect(typed).toEqual(plain);
      expect(typed.line).toMatchObject({ priceType, overriddenBy: null });
      expect(Number(typed.total)).toBe(price);
    },
  );

  it("a discounted line the new order doesn't touch keeps its price", async () => {
    await open(one(2, 8));
    await merge(body(one(1, undefined), "box"));
    expect(Number((await kept()).total)).toBe(76); // 2 x 8.00 + 60.00
  });

  it("a limit the goods alone break still refuses the merge, as before", async () => {
    await open(one(10));
    await raw.customer.update({ where: { id: ids.customer }, data: { creditLimit: 140 } });
    const refused = await merge(body(one(5))).catch((e) => e.getResponse().code);
    expect([refused, Number((await kept()).total)]).toEqual(["CREDIT_LIMIT_EXCEEDED", 100]);
  });

  it("a dearer price on an order's own replace-all edit is still refused over the limit", async () => {
    const id = await open(one(10, 13));
    await raw.customer.update({ where: { id: ids.customer }, data: { creditLimit: 135 } });
    const dto = { items: [{ productId: ids.can, qty: 10, unitPrice: 15 }], replaceAll: true };
    const edit = as(() => orders.updateOrderItems(id, dto, staff.staff));
    await expect(edit).rejects.toMatchObject({ response: { code: "CREDIT_LIMIT_EXCEEDED" } });
    expect(Number((await kept()).total)).toBe(130);
  });

  it("the same press sent twice adds nothing: one fee, each note once", async () => {
    await open({ ...one(10), notes: "A" });
    const dto = body({ ...one(5), shippingFee: 25, notes: "B" });
    const key = `w3487-${run}`;
    await merge(dto, staff.staff, key);
    await merge(dto, staff.staff, key);
    const o = await kept();
    expect([Number(o.total), Number(o.shippingFee), o.notes]).toEqual([175, 25, "A\nB"]);
  });

  it("a confirmed order that goes back to pending keeps the joined notes and its own line", async () => {
    const id = await open({ ...one(1), notes: "A" });
    await raw.order.update({ where: { id }, data: { status: "CONFIRMED" } });
    const dto = { items: [{ productId: ids.can, qty: 2 }], replaceAll: true };
    const opts = { isCreateMerge: true, header: { notes: "B" } };
    await as(() => orders.updateOrderItems(id, dto, staff.staff, opts));
    const o = await kept();
    expect([o.status, o.notes?.startsWith("A\nB")]).toEqual(["PENDING", true]);
    expect(o.notes!.length).toBeGreaterThan("A\nB".length);
  });

  /** Staff's Merge while a colleague works: `first` runs just before its nth call of `method` (1 is the first). */
  async function mergeBeside(dto: object, method: string, first: (n: number) => Promise<unknown>) {
    let calls = 0;
    const beside = async (...args: unknown[]) => {
      await first(++calls);
      return orders[method](...args);
    };
    const ordersService = Object.assign(Object.create(orders), { [method]: beside });
    const own = Object.assign(door(OrdersController.prototype), { ordersService });
    await as(() => own.create({ mergeChoice: "merge", ...dto }, staff.staff));
    return calls;
  }
  const colleague = async (of: string, change: object) => {
    const { id, lineItems } = await kept();
    const line = lineItems.find((l) => l.productId === ids[of])!;
    const items = [{ id: line.id, qty: Number(line.qty), ...change }];
    await as(() => orders.updateOrderItems(id, { items }, staff.staff));
  };

  it("a colleague's price saved while the Merge runs is the newest: it counts for the whole line", async () => {
    await open(one(2, 8));
    await raw.product.update({ where: { id: ids.can }, data: { pricePerUnit: 5 } });
    const calls = await mergeBeside(body(one(1)), "updateOrderItems", async (n) => {
      if (n === 1) await colleague("can", { unitPrice: 12, overrideReason: "x" });
    });
    expect([calls, Number((await kept()).total)]).toEqual([2, 36]);
    await saveAgain();
    expect(Number((await kept()).total)).toBe(36);
  });

  it("a status change's reason saved while the Merge runs stays beside the new order's note", async () => {
    const id = await open({ ...one(1), notes: "A" });
    await mergeBeside({ ...body(one(1)), notes: "B" }, "updateOrderItems", () =>
      raw.order.update({ where: { id }, data: { notes: "A\nwhy" } }),
    );
    expect((await kept()).notes).toBe("A\nwhy\nB");
  });

  it("a colleague saves before every try: the Merge still saves, on the fourth", async () => {
    await open({ items: [{ qty: 10 }, { of: "plum", qty: 1 }] });
    const calls = await mergeBeside(body(one(1)), "updateOrderItems", (n) =>
      colleague("plum", { qty: 1 + n }),
    );
    expect([calls, Number((await kept()).total)]).toEqual([4, 126]); // 11 x 10.00 + 4 x 4.00
    await saveAgain();
    expect(Number((await kept()).total)).toBe(126);
  });

  it.each([
    ["no other order is open: a new one", false, 10],
    ["another order is open: it joins that one", true, 18],
  ])("the open order is gone once the Merge has its turn, %s", async (_case, another, total) => {
    const id = await open(one(10));
    const calls = await mergeBeside(body(one(1)), "findActiveOrder", async (n) => {
      if (n !== 2) return;
      await raw.orderRevision.deleteMany({ where: { orderId: id } });
      await raw.orderItem.deleteMany({ where: { orderId: id } });
      await raw.order.delete({ where: { id } });
      if (another) await open(plums(2));
    });
    expect([calls, Number((await kept()).total)]).toEqual([another ? 3 : 2, total]);
  });

  it("the question and its refusal carry the open order's fee, mark and prices", async () => {
    await open({ ...one(2, 13), shippingFee: 10, urgent: true });
    const asked = await as(() =>
      staffDoor.getActiveOrderForCustomer(ids.customer, "", staff.staff),
    );
    const refused = await merge({ ...body(one(1)), mergeChoice: undefined }).catch(
      (e) => e.getResponse().activeOrder,
    );
    const lines = [{ productId: ids.can, qty: 2, unitPrice: 13, unitsPerBox: null }];
    for (const it of [asked, refused])
      expect(it).toMatchObject({ total: 36, shippingFee: 10, urgent: true, lines });
  });

  it("who may not save an order gets the question without prices, quantities and fee", async () => {
    await open({ ...one(2, 13), shippingFee: 10, urgent: true });
    const ask = (user: object) =>
      as<any>(() => staffDoor.getActiveOrderForCustomer(ids.customer, "", user));
    const before = "createdAt,id,itemCount,orderNumber,requestedDeliveryDate,status,total";
    expect(
      Object.keys(await ask(staff["no orders"]))
        .sort()
        .join(),
    ).toBe(before);
    expect(await ask(staff["no price right"])).toMatchObject({ shippingFee: 10, urgent: true });
  });
});
