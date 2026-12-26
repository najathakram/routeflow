/**
 * W-3193 (P1), real Postgres, real OrdersService over a real InvoicesService: a save that rewrites the lines and sends
 * no note keeps the stored one; a note sent empty clears it; the draft invoice's line says the same.
 * Throwaway `qa-w3193-<run>-<n>` tenants (`assertTestTenant`), acme dummy data.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { BuyerController } from "../buyer/buyer.controller";
import { describeDb } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { UpdateOrderItemsDto } from "./dto/update-order-items.dto";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-3193: a rewritten line keeps its note", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];
  const pipe = buildGlobalValidationPipe();

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    await warmLockPool("order-merge", 2);
  }, 120_000);

  afterAll(async () => {
    const p = h.prisma as any;
    for (const tenantId of tenants) {
      for (const m of [
        "auditLog",
        "stockMovement",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "routeRunStop",
        "routeRun",
        "routeStop",
        "route",
        "driver",
        "customer",
        "productUnit",
        "product",
        "user",
      ]) {
        await p[m].deleteMany({ where: { tenantId } }).catch(() => undefined);
      }
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** An open order: A x10 "nA" (+ A x3 "nA2"), B x4, optionally an unlisted line and a Case line, billed into a draft. */
  async function seed(o: { two?: boolean; unlisted?: boolean; unit?: boolean } = {}) {
    const p = h.prisma;
    const slug = assertTestTenant(`qa-w3193-${RUN}-${++seq}`, "line-note-kept.db.spec");
    const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    const who = async (role: string) => {
      const u = await p.user.create({
        data: {
          email: `${role}-${slug}@example.invalid`,
          username: `${role}-${slug}`,
          role: role as never,
          tenantId,
        },
      });
      return {
        sub: u.id,
        username: u.username,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      } as any;
    };
    const staff = await who("OPERATOR");
    const buyer = await who("CUSTOMER");
    const customer = await p.customer.create({
      data: { userId: buyer.sub, businessName: "Acme Buyer", contactName: "Tester", tenantId },
    });
    const product = async (tag: string, price: number) =>
      (
        await p.product.create({
          data: {
            name: `${tag} ${slug}`,
            unit: "ea",
            pricePerUnit: price,
            currentStock: 500,
            tenantId,
          },
        })
      ).id;
    const [A, B, C, D] = [
      await product("A", 5),
      await product("B", 7),
      await product("C", 100),
      await product("D", 3),
    ];
    const lines: any[] = [{ productId: A, qty: 10, unitPrice: 5, subtotal: 50, notes: "nA" }];
    if (o.two) lines.push({ productId: A, qty: 3, unitPrice: 5, subtotal: 15, notes: "nA2" });
    lines.push({ productId: B, qty: 4, unitPrice: 7, subtotal: 28 });
    if (o.unlisted)
      lines.push({
        name: "Delivery crate",
        qty: 1,
        unitPrice: 9,
        subtotal: 9,
        notes: "nU",
        priceType: "MANUAL",
      });
    if (o.unit) {
      await p.productUnit.create({
        data: { tenantId, productId: C, label: "Case", factorToBase: 12, price: "100.00" },
      });
      lines.push({
        productId: C,
        unitLabel: "Case",
        unitsPerBox: 12,
        qty: 36,
        boxes: 3,
        pieces: 0,
        unitPrice: 100,
        subtotal: 300,
        notes: "nC",
      });
    }
    const total = lines.reduce((s, l) => s + l.subtotal, 0);
    const orderId = (
      await p.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderNumber: `ORD-${slug}`,
          status: "PENDING",
          subtotal: total,
          total,
        },
      })
    ).id;
    const ids: string[] = [];
    for (const [position, l] of lines.entries())
      ids.push((await p.orderItem.create({ data: { tenantId, orderId, position, ...l } })).id);
    const tid = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    await tid(async () => {
      await h.bookSale(
        tenantId,
        orderId,
        lines.filter((l) => l.productId).map((l) => ({ productId: l.productId, qty: l.qty })),
      );
      await h.invoicesService.createInvoiceFromOrder(orderId);
    });
    return { tenantId, orderId, staff, buyer, customer, A, B, C, D, ids, lines, tid, who };
  }
  type S = Awaited<ReturnType<typeof seed>>;

  const stored = (s: S) =>
    h.prisma.orderItem.findMany({
      where: { orderId: s.orderId },
      orderBy: [{ position: "asc" }, { qty: "desc" }],
    });
  /** The page's list, built from the stored lines: names each line, sends no note. */
  const buyerList = async (s: S) =>
    (await stored(s))
      .filter((l) => l.productId)
      .map((l) => ({
        productId: l.productId!,
        qty: l.unitLabel ? Number(l.boxes) * 12 : Number(l.qty),
        orderItemId: l.id,
      }));
  const staffList = async (s: S) =>
    (await stored(s)).map((l) =>
      l.productId
        ? {
            id: l.id,
            productId: l.productId,
            qty: l.unitLabel ? Number(l.boxes) : Number(l.qty),
            ...(l.unitLabel ? { unitLabel: l.unitLabel } : {}),
          }
        : { id: l.id, name: l.name!, qty: Number(l.qty), unitPrice: Number(l.unitPrice) },
    );
  const dtoOf = (body: object) =>
    pipe.transform(body, {
      type: "body",
      metatype: UpdateOrderItemsDto,
    }) as Promise<UpdateOrderItemsDto>;
  const buyerSave = async (s: S, items: unknown[]) => {
    const dto = await dtoOf({ items, namesLines: true });
    return s.tid(() => h.orders.updateOrderItems(s.orderId, dto, s.buyer, { buyerLineIds: true }));
  };
  const staffSave = async (s: S, items: unknown[]) => {
    const dto = await dtoOf({ replaceAll: true, items });
    return s.tid(() => h.orders.updateOrderItems(s.orderId, dto, s.staff));
  };

  /** Order-line notes and draft-invoice notes by "product x qty"; the money / stock / revision figures go to ROW. */
  async function read(name: string, s: S) {
    const p = h.prisma;
    const tag = (id: string | null) =>
      id === s.A ? "A" : id === s.B ? "B" : id === s.C ? "C" : id === s.D ? "D" : "U";
    const lines = await stored(s);
    const invoice = await p.invoice.findFirstOrThrow({
      where: { orderId: s.orderId },
      include: { items: true },
    });
    const order = await p.order.findUniqueOrThrow({ where: { id: s.orderId } });
    const notes = (rows: any[]) =>
      rows
        .map((l) => `${tag(l.productId)}${Number(l.qty)}=${l.notes ?? "-"}`)
        .sort()
        .join(" ");
    const figures = [
      lines
        .map(
          (l) => `${tag(l.productId)}${Number(l.qty)}@${Number(l.unitPrice)}:${Number(l.subtotal)}`,
        )
        .sort()
        .join(" "),
      `order ${Number(order.total)}`,
      `invoice ${invoice.status} ${Number(invoice.total)}`,
      `stock ${(await p.product.findMany({ where: { id: { in: [s.A, s.B, s.C, s.D] } }, orderBy: { pricePerUnit: "asc" } })).map((x) => Number(x.currentStock)).join(",")}`,
      `moves ${await p.stockMovement.count({ where: { tenantId: s.tenantId } })}`,
      `revisions ${await p.orderRevision.count({ where: { orderId: s.orderId } })}`,
    ].join(" | ");
    const out = { order: notes(lines), invoice: notes(invoice.items) };
    process.stdout.write(
      `ROW | ${name} | ${figures}\nNOTES | ${name} | order: ${out.order} | invoice: ${out.invoice}\n`,
    );
    return out;
  }
  const both = (n: string) => ({ order: n, invoice: n });

  it("customer, nothing changed (with a no-product line and a Case line)", async () => {
    const s = await seed({ unlisted: true, unit: true });
    await buyerSave(s, await buyerList(s));
    expect(await read("buyer unchanged", s)).toEqual(both("A10=nA B4=- C36=nC U1=nU"));
  }, 120_000);

  it("customer changes another line", async () => {
    const s = await seed();
    const items = await buyerList(s);
    items[1].qty = 6;
    await buyerSave(s, items);
    expect(await read("buyer other line", s)).toEqual(both("A10=nA B6=-"));
  }, 120_000);

  it("customer raises the noted line", async () => {
    const s = await seed();
    const items = await buyerList(s);
    items[0].qty = 12;
    await buyerSave(s, items);
    expect(await read("buyer raised", s)).toEqual(both("A12=nA B4=-"));
  }, 120_000);

  it("two lines of one product keep their own", async () => {
    const s = await seed({ two: true });
    await buyerSave(s, (await buyerList(s)).reverse());
    expect(await read("buyer two lines", s)).toEqual(both("A10=nA A3=nA2 B4=-"));
  }, 120_000);

  it("a swapped product takes no note (customer removes and adds)", async () => {
    const s = await seed();
    await buyerSave(s, [...(await buyerList(s)).slice(1), { productId: s.D, qty: 2 }]);
    expect(await read("buyer swap", s)).toEqual(both("B4=- D2=-"));
  }, 120_000);

  it("a swapped product takes no note (staff, same line id, another product)", async () => {
    const s = await seed();
    const items: any[] = await staffList(s);
    items[0] = { id: s.ids[0], productId: s.D, qty: 2 };
    await staffSave(s, items);
    expect(await read("staff swap", s)).toEqual(both("B4=- D2=-"));
  }, 120_000);

  it("a customer naming a line of another order, or of another business, gets no note from it", async () => {
    const s = await seed();
    const other = await seed();
    const p = h.prisma;
    const { total, subtotal, customerId } = await p.order.findUniqueOrThrow({
      where: { id: s.orderId },
    });
    const second = await p.order.create({
      data: {
        tenantId: s.tenantId,
        customerId,
        orderNumber: `ORD2-${s.orderId}`,
        status: "PENDING",
        subtotal,
        total,
      },
    });
    const note = { productId: s.A, qty: 1, unitPrice: 5, subtotal: 5, notes: "theirs" };
    const mine = await p.orderItem.create({
      data: { tenantId: s.tenantId, orderId: second.id, position: 0, ...note },
    });
    // the same product id on the other business's line, so only the order scope can keep it out
    await p.orderItem.update({ where: { id: other.ids[0] }, data: note });
    for (const foreign of [mine.id, other.ids[0]]) {
      const items = await buyerList(s);
      items[0].orderItemId = foreign;
      await buyerSave(s, items).catch((e: Error) =>
        process.stdout.write(`NOTES | foreign line answer | ${e.message}\n`),
      );
      const out = await read("buyer foreign line", s);
      expect(`${out.order} ${out.invoice}`).not.toContain("theirs");
    }
  }, 120_000);

  it("cart into the open order keeps it", async () => {
    const s = await seed();
    const controller = Object.assign(Object.create(BuyerController.prototype), {
      ordersService: h.orders,
      prisma: h.prisma,
      logger: new Logger("w3193"),
    });
    await s.tid(() =>
      controller
        .createOrder({ items: [{ productId: s.A, qty: 1 }] } as any, {
          customerId: s.customer.id,
          userId: s.buyer.sub,
          tenantId: s.tenantId,
        })
        .catch((e: Error) => process.stdout.write(`NOTES | cart answer | ${e.message}\n`)),
    );
    expect(await read("cart", s)).toEqual(both("A11=nA B4=-"));
  }, 120_000);

  it("staff without a note keeps it (with a no-product line)", async () => {
    const s = await seed({ unlisted: true });
    await staffSave(s, await staffList(s));
    expect(await read("staff unsent", s)).toEqual(both("A10=nA B4=- U1=nU"));
  }, 120_000);

  it('staff send "" and null: cleared', async () => {
    const s = await seed({ two: true, unlisted: true });
    const items: any[] = await staffList(s);
    items[0].notes = "";
    items[1].notes = null;
    items[3].notes = "";
    await staffSave(s, items);
    expect(await read("staff empty", s)).toEqual(both("A10= A3=- B4=- U1="));
  }, 120_000);

  it("staff send a new note: the new one", async () => {
    const s = await seed({ unlisted: true });
    const items: any[] = await staffList(s);
    items[0].notes = "new A";
    items[2].notes = "new U";
    await staffSave(s, items);
    expect(await read("staff new", s)).toEqual(both("A10=new A B4=- U1=new U"));
  }, 120_000);

  it("driver's full list keeps it", async () => {
    const s = await seed();
    const p = h.prisma;
    const tenantId = s.tenantId;
    const user = await s.who("DRIVER");
    const driver = await p.driver.create({ data: { userId: user.sub, tenantId } });
    const route = await p.route.create({ data: { name: "R", tenantId } });
    const routeStop = await p.routeStop.create({
      data: { routeId: route.id, stopNumber: 1, tenantId },
    });
    const run = await p.routeRun.create({
      data: {
        routeId: route.id,
        driverId: driver.id,
        status: "IN_PROGRESS",
        scheduledDate: new Date(),
        tenantId,
      },
    });
    const stop = await p.routeRunStop.create({
      data: { routeRunId: run.id, routeStopId: routeStop.id, stopNumber: 1, tenantId },
    });
    await p.order.update({
      where: { id: s.orderId },
      data: { routeRunId: run.id, routeRunStopId: stop.id },
    });
    const dto = await dtoOf({
      items: (await buyerList(s)).map(({ productId, qty }) => ({ productId, qty })),
    });
    await s.tid(() => h.orders.updateOrderItems(s.orderId, dto, user));
    expect(await read("driver", s)).toEqual(both("A10=nA B4=-"));
  }, 120_000);

  it("a retried save reads the note again: the one changed in between wins", async () => {
    const s = await seed();
    const real = h.prisma.tenantTransaction.bind(h.prisma) as any;
    let runs = 0;
    const spy = jest.spyOn(h.prisma as any, "tenantTransaction").mockImplementation((async (
      fn: any,
      opts: any,
    ) => {
      runs += 1;
      if (runs === 1)
        return real(async (tx: any) => {
          await fn(tx);
          throw Object.assign(new Error("write conflict"), { code: "P2034" });
        }, opts);
      if (runs === 2)
        await h.prisma.orderItem.update({
          where: { id: s.ids[0] },
          data: { notes: "changed in between" },
        });
      return real(fn, opts);
    }) as any);
    try {
      await staffSave(s, await staffList(s));
    } finally {
      spy.mockRestore();
    }
    expect(runs).toBeGreaterThan(1);
    expect(await read("retry", s)).toEqual(both("A10=changed in between B4=-"));
  }, 120_000);
});
