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
import { BuyerController } from "../buyer/buyer.controller";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbOrdersService } from "../common/testing/orders-service-db-harness";
import { _resetLockPoolForTests } from "../common/db-locks";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OrdersController } from "./orders.controller";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Line = { qty: number; unitPrice?: number; notes?: string; boxes?: number; pieces?: number };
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
  promo?: boolean;
};

const one = (qty: number, unitPrice?: number, more: Partial<Line> = {}): Side => ({
  items: [{ qty, ...(unitPrice != null && { unitPrice }), ...more }],
});
const boxes = (n: number, loose: number, unitPrice: number): Side =>
  one(n * 12 + loose, unitPrice, { boxes: n, pieces: loose });

/** Peach cans at 10.00 each; a box of 12 at 60.00. */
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
    items: side.items.map((l) => ({ productId: ids[of], ...l })),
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
    await raw.stockMovement.deleteMany({ where: { productId: { in: [ids.can, ids.box] } } });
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
    await user("customer", "CUSTOMER");
    const acme = { businessName: "acme", contactName: "acme", tenantId };
    const customer = { ...acme, userId: staff.customer.sub };
    ids.customer = (await raw.customer.create({ data: customer })).id;
    const can = { tenantId, name: "Peach", unit: "each", pricePerUnit: 10, currentStock: 9999 };
    ids.can = (await raw.product.create({ data: can })).id;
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
    await open(row.open, row.of, row.promo ? staff.customer : staff.staff);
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
    } else await merge(body(row.add, row.of), staff[by]);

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
    const opts = { isCreateMerge: true, header: { notes: "A\nB" } };
    await as(() => orders.updateOrderItems(id, dto, staff.staff, opts));
    const o = await kept();
    expect([o.status, o.notes?.startsWith("A\nB")]).toEqual(["PENDING", true]);
    expect(o.notes!.length).toBeGreaterThan("A\nB".length);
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
});
