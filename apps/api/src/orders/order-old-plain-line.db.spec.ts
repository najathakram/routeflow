/**
 * W-3357, REAL Postgres: a plain line sold before its product's first box size keeps the size it
 * was sold in at every stock door. 100 in and 10 sold, then 12 a box, answered "Pieces" (stock 90)
 * or "Boxes" (1,080). The real order and invoice doors, the real answer.
 * Tenants `qa-w3357-<run>-*` only. Run with `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { Logger } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { releaseLiveOrderStockInTx } from "../customers/customer-delete-stock";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { recorderOf } from "../invoices/payment-row-writer";
import { applyPackIntroduction } from "../products/pack-intro-apply";
import * as editedLine from "./edited-line-qty";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;
type Reading = "piece" | "box";

describeDb("W-3357: an order from before the first box size", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let db: any;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    db = h.prisma;
  }, 120_000);

  afterAll(async () => {
    const where = { where: { tenantId: { in: tenantIds } } };
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const model of [
      "tenantFeatureConfig",
      "systemConfig",
      "tenantConfig",
      "regulatedSalesLedger",
      "auditLog",
      "stockMovement",
      "deliveryMutation",
      "invoicePayment",
      "invoiceItem",
      "invoice",
      "changeRequest",
      "orderRevision",
      "orderItem",
      "order",
      "routeRunStop",
      "routeRun",
      "routeStop",
      "route",
      "driver",
      "customer",
      "product",
      "user",
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await db[model].deleteMany(where).catch(swallow);
    }
    await db.tenant.deleteMany({ where: { id: { in: tenantIds } } }).catch(swallow);
    await db.$disconnect();
  }, 120_000);

  /** `had`: 1,200 on hand at 12 a box from the start; else 100 on hand and no size. */
  async function business({ had = false, on = false } = {}) {
    const slug = assertTestTenant(`qa-w3357-${RUN}-${++seq}`, "order-old-plain-line.db.spec.ts");
    const tenantId: string = (await db.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(tenantId);
    if (on) h.switchOn.add(tenantId);
    const userOf = async (tag: string, role: string): Promise<string> =>
      (
        await db.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role,
            tenantId,
          },
        })
      ).id;
    const adminId = await userOf("a", "TENANT_ADMIN");
    const customerId: string = (
      await db.customer.create({
        data: {
          userId: await userOf("c", "CUSTOMER"),
          businessName: "Acme Retail",
          contactName: "Tester",
          tenantId,
        },
      })
    ).id;
    const productId: string = (
      await db.product.create({
        data: {
          name: `Widget ${slug}`,
          unit: "ea",
          pricePerUnit: 10,
          currentStock: had ? 1200 : 100,
          unitsPerBox: had ? 12 : null,
          tenantId,
        },
      })
    ).id;
    const user: any = {
      sub: adminId,
      username: "admin",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    const run = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn) as Promise<T>;
    const setSize = (unitsPerBox: number | null) =>
      db.product.update({ where: { id: productId }, data: { unitsPerBox } });
    const answer = (reading: Reading, to = 12) =>
      run(() =>
        h.prisma.tenantTransaction(async (tx) => {
          const data: Record<string, unknown> = { unitsPerBox: to };
          await applyPackIntroduction(tx as any, {
            tenantId,
            productId,
            from: null,
            to,
            reading,
            data,
            actorId: null,
          });
          await tx.product.update({ where: { id: productId }, data });
        }),
      );
    const stock = async () =>
      Number((await db.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
    let orderId = "";
    const linesNow = () =>
      db.orderItem.findMany({ where: { orderId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const order = async (items: Record<string, unknown>[] = [{ qty: 10 }], extra = {}) => {
      const dto = { customerId, items: items.map((i) => ({ productId, ...i })), ...extra };
      const made: any = await run(() => h.orders.create(dto, user));
      orderId = made.id ?? made.order?.id;
    };
    /** Sold in the office and delivered now: the order and its sent invoice. */
    const deliveredSale = async () => {
      const dto = { customerId, items: [{ productId, qty: 10 }], deliveredNow: true };
      const invoice: any = await run(() => h.orders.createSale(dto, user));
      orderId = invoice.orderId;
      return invoice.id as string;
    };
    const to = (status: string) =>
      run(() => h.orders.changeStatus(orderId, { status, reason: "test" }, user));
    /** Edits the order's line of 10. */
    const edit = async (entry: Record<string, unknown>) => {
      const line = (await linesNow()).find((l: any) => Number(l.unitPrice) === 10);
      const dto = { items: [{ id: line.id, ...entry }], ackSentRevert: true };
      await run(() => h.orders.updateOrderItems(orderId, dto, user));
    };
    const add = (entry: Record<string, unknown>) =>
      run(() => h.orders.updateOrderItems(orderId, { items: [{ productId, ...entry }] }, user));
    const reopen = () => run(() => h.orders.reopenOrder(orderId, user));
    const remove = () => run(() => h.orders.deleteOrder(orderId, user));
    const billAt = async (invoiceId: string, qty: number) => {
      const inv = await db.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        include: { items: true },
      });
      const items = inv.items.map((r: any) => ({
        id: r.id,
        productId: r.productId,
        description: r.description,
        qty,
        unitPrice: Number(r.unitPrice),
      }));
      const dto = { items, expectedUpdatedAt: inv.updatedAt.toISOString() };
      await run(() => h.invoicesService.update(invoiceId, dto as never, user));
    };
    /** The order on a driver's run, and the line's new quantity approved at the stop. */
    const atTheStop = async (newQty: number, onHand: number) => {
      const own = { tenantId };
      const sub = await userOf("d", "DRIVER");
      const driver = await db.driver.create({ data: { ...own, userId: sub } });
      const route = await db.route.create({ data: { ...own, name: `Run ${slug}` } });
      const routeStop = await db.routeStop.create({
        data: { ...own, routeId: route.id, stopNumber: 1, customerId },
      });
      const day = { scheduledDate: new Date(), status: "IN_PROGRESS", driverId: driver.id };
      const routeRun = await db.routeRun.create({ data: { ...own, routeId: route.id, ...day } });
      const stop = await db.routeRunStop.create({
        data: { ...own, routeRunId: routeRun.id, routeStopId: routeStop.id, stopNumber: 1 },
      });
      const placed = { routeRunId: routeRun.id, routeRunStopId: stop.id };
      await db.order.update({ where: { id: orderId }, data: placed });
      await db.product.update({ where: { id: productId }, data: { currentStock: onHand } });
      const [line] = await linesNow();
      const request = { orderId, orderItemId: line.id, type: "CHANGE_QTY", payload: { newQty } };
      const cr = await db.changeRequest.create({ data: { ...own, ...request } });
      const actor = { ...user, sub, username: "driver", role: "DRIVER" };
      return run(() => h.orders.approveChangeRequestAtStop(cr.id, actor)).then(
        () => "saved",
        (e: any) => e.response?.code ?? String(e),
      );
    };
    const pay = (invoiceId: string, amount: number) =>
      run(() =>
        h.invoicesService.recordPayment(invoiceId, { amount, method: "CASH" } as any, {
          by: recorderOf(user, "STAFF"),
        }),
      );
    const deleteCustomer = () =>
      run(() =>
        db.$transaction((tx: any) =>
          releaseLiveOrderStockInTx(tx, tenantId, new Logger("w3357"), [customerId]),
        ),
      );
    const where = () => ({ where: { orderId } });
    return {
      tenantId,
      productId,
      setSize,
      answer,
      stock,
      order,
      deliveredSale,
      to,
      edit,
      add,
      reopen,
      remove,
      billAt,
      deleteCustomer,
      atTheStop,
      pay,
      linesNow,
      where,
    };
  }
  type B = Awaited<ReturnType<typeof business>>;

  type Step = (b: B) => Promise<unknown>;

  /** The stock after each step. */
  const walk = async (b: B, steps: Step[]) => {
    const seen: number[] = [];
    for (const step of steps) {
      // eslint-disable-next-line no-await-in-loop
      await step(b);
      // eslint-disable-next-line no-await-in-loop
      seen.push(await b.stock());
    }
    return seen;
  };
  // [story, stock after each step for a Pieces answer, for a Boxes answer, the steps]
  const stories: [string, number[], number[], Step[]][] = [];
  const story = (name: string, pieces: number[], boxes: number[], ...steps: Step[]) =>
    stories.push([name, pieces, boxes, steps]);
  const cancel = (b: B) => b.to("CANCELLED");
  const cutTo7 = (b: B) => b.edit({ qty: 7 });
  story("cut to 7, back to 10", [93, 90], [1116, 1080], cutTo7, (b) => b.edit({ qty: 10 }));
  story("raised to 12", [88], [1056], (b) => b.edit({ qty: 12 }));
  story("canceled, reopened", [100, 90], [1200, 1080], cancel, (b) => b.reopen());
  story("deleted", [100], [1200], (b) => b.remove());
  story("the customer deleted", [100], [1200], (b) => b.deleteCustomer());
  story(
    "one more plain line, then canceled",
    [78, 100],
    [1068, 1200],
    (b) => b.add({ qty: 1 }),
    cancel,
  );
  // what the order page sends when `n` is typed in Cases: the line's 10 shows there as 10 cases
  const typed = (n: number, size = 12) => ({ qty: n * size, boxes: n, pieces: 0 });
  const onPage = (n: number, size?: number) => (b: B) => b.edit(typed(n, size));
  story("7 typed on the page, then 10", [93, 90], [1116, 1080], onPage(7), onPage(10));
  story("9 typed on the page", [91], [1092], onPage(9));
  story("12 typed on the page", [88], [1056], onPage(12));
  story("1 typed on the page, then canceled", [99, 100], [1188, 1200], onPage(1), cancel);
  story("7 and 4 loose typed on the page", [12], [1112], (b) =>
    b.edit({ qty: 88, boxes: 7, pieces: 4 }),
  );
  story(
    "12 becomes 24, 7 typed on the page",
    [90, 93],
    [1080, 1116],
    (b) => b.setSize(24),
    onPage(7, 24),
  );
  story(
    "7 typed on a page from before the size was removed",
    [90, 93],
    [1080, 1116],
    (b) => b.setSize(null),
    onPage(7),
  );
  story(
    "all 10 delivered, 7 typed on the page: saved, nothing comes back",
    [90, 90],
    [1080, 1080],
    (b) => db.orderItem.updateMany({ ...b.where(), data: { deliveredQty: 10 } }),
    onPage(7),
  );
  story("only the price changed", [90], [1080], (b) => b.edit({ qty: 10, unitPrice: 9 }));
  story(
    "put back to draft, placed again",
    [100, 90],
    [1200, 1080],
    (b) => b.to("DRAFT"),
    (b) => b.to("PENDING"),
  );
  story(
    "2 of the 10 delivered, cut to 7",
    [90, 93],
    [1080, 1116],
    (b) => db.orderItem.updateMany({ ...b.where(), data: { deliveredQty: 2 } }),
    cutTo7,
  );
  story("12 becomes 24, cut to 7", [90, 93], [1080, 1116], (b) => b.setSize(24), cutTo7);
  story("the size is removed, cut to 7", [90, 93], [1080, 1116], (b) => b.setSize(null), cutTo7);
  // the limits: the order's own rows don't prove the size, so today's size stays, as before
  story(
    "no stock rows for the order, canceled",
    [90, 210],
    [1080, 1200],
    (b) => db.stockMovement.deleteMany({ where: { productId: b.productId, type: "SALE" } }),
    cancel,
  );
  story(
    "already cut by the old rule, canceled",
    [126, 210],
    [1116, 1200],
    async (b) => {
      const at = { where: { id: b.productId } };
      await db.orderItem.updateMany({ ...b.where(), data: { qty: 7 } });
      await db.product.update({ ...at, data: { currentStock: { increment: 36 } } });
      const first = await db.stockMovement.findFirstOrThrow({
        where: { productId: b.productId, type: "SALE" },
      });
      const row = { tenantId: b.tenantId, productId: b.productId, type: "SALE", quantity: 36 };
      await db.stockMovement.create({ data: { ...row, reference: first.reference } });
    },
    cancel,
  );

  describe.each(["piece", "box"] as const)("answered %s", (reading) => {
    const right = (pieces: number[], boxes: number[]) => (reading === "piece" ? pieces : boxes);

    it.each(stories)(
      "10 sold, then the size: %s",
      async (_name, pieces, boxes, steps) => {
        const b = await business();
        await b.order();
        await b.answer(reading);
        expect(await b.stock()).toBe(right([90], [1080])[0]);
        expect(await walk(b, steps)).toEqual(right(pieces, boxes));
      },
      90_000,
    );

    it("canceled before the answer, reopened after", async () => {
      const b = await business();
      await b.order();
      await cancel(b);
      await b.answer(reading);
      await b.reopen();
      expect(await b.stock()).toBe(right([90], [1080])[0]);
    }, 90_000);

    it("two old lines of one product: one taken off, then canceled", async () => {
      const b = await business();
      await b.order([{ qty: 10 }, { qty: 5, unitPrice: 9 }]);
      await b.answer(reading);
      await b.edit({ action: "CANCEL" });
      expect(await b.stock()).toBe(right([95], [1140])[0]);
      await cancel(b);
      expect(await b.stock()).toBe(right([100], [1200])[0]);
    }, 90_000);

    it("two old lines of one product: one cut to 7, then canceled", async () => {
      const b = await business();
      await b.order([{ qty: 10 }, { qty: 5, unitPrice: 9 }]);
      await b.answer(reading);
      await cutTo7(b);
      expect(await b.stock()).toBe(right([88], [1056])[0]);
      await cancel(b);
      expect(await b.stock()).toBe(right([100], [1200])[0]);
    }, 90_000);

    it("a draft from before, placed after: today's size, as before", async () => {
      const b = await business();
      await b.order([{ qty: 10 }], { status: "DRAFT" });
      await b.answer(reading);
      await b.to("PENDING");
      expect(await b.stock()).toBe(right([-20], [1080])[0]);
      await cancel(b);
      expect(await b.stock()).toBe(right([100], [1200])[0]);
    }, 90_000);

    it("switch on: the invoice raised to 12 takes 2 more, setting the order back takes none", async () => {
      const b = await business({ on: true });
      const invoiceId = await b.deliveredSale();
      await b.answer(reading);
      await b.billAt(invoiceId, 12);
      expect(await b.stock()).toBe(right([88], [1056])[0]);
      await b.to("CONFIRMED");
      expect(await b.stock()).toBe(right([88], [1056])[0]);
    }, 90_000);

    it("7 typed on the page: $70 on the order, and the line counts 7", async () => {
      const b = await business();
      await b.order();
      await b.answer(reading);
      await b.edit(typed(7));
      const [line] = await b.linesNow();
      expect([Number(line.subtotal), Number(line.qty), line.boxes]).toEqual(
        reading === "piece" ? [70, 7, null] : [70, 84, 7],
      );
    }, 90_000);

    it.each([
      ["7", { qty: 7 }],
      ["7 typed on the page", typed(7)],
    ])(
      "an office correction, 10 to %s: the audit row says what the stock moved",
      async (_n, to7) => {
        const b = await business();
        await b.deliveredSale();
        await b.answer(reading);
        await b.to("CONFIRMED");
        await b.edit({ ...to7, correctDelivered: true, deliveredReason: "counted again" });
        expect(await b.stock()).toBe(right([93], [1116])[0]);
        const audits = await db.auditLog.findMany({
          where: { tenantId: b.tenantId, action: "order.line-corrected" },
        });
        expect(JSON.stringify(audits.map((a: any) => a.meta))).toContain(
          `"stockDeltaPieces":${right([3], [36])[0]}`,
        );
      },
      90_000,
    );
  });

  describe("a size the product had before: 10 took 120, size removed, set to 12 again", () => {
    it.each([
      ["canceled", [1200], [cancel]],
      ["cut to 7", [1116], [cutTo7]],
      ["raised to 12", [1056], [(b: B) => b.edit({ qty: 12 })]],
      ["canceled, reopened", [1200, 1080], [cancel, (b: B) => b.reopen()]],
      ["one more plain line, canceled", [1068, 1200], [(b: B) => b.add({ qty: 1 }), cancel]],
      [
        "its size filled in by an invoice save, canceled",
        [1080, 1200],
        [(b: B) => db.orderItem.updateMany({ ...b.where(), data: { unitsPerBox: 12 } }), cancel],
      ],
    ] as [string, number[], Step[]][])(
      "Pieces: %s",
      async (_name, right, steps) => {
        const b = await business({ had: true });
        await b.order();
        await b.setSize(null);
        await b.answer("piece");
        expect(await b.stock()).toBe(1080);
        expect(await walk(b, steps)).toEqual(right);
      },
      90_000,
    );

    it("as before when it comes back as 6, or singles were sold in between", async () => {
      const six = await business({ had: true });
      await six.order();
      await six.setSize(null);
      await six.answer("piece", 6);
      await cancel(six);
      expect(await six.stock()).toBe(1140);
      const mixed = await business({ had: true });
      await mixed.order();
      await mixed.setSize(null);
      await mixed.add({ qty: 5, unitPrice: 9 });
      expect(await mixed.stock()).toBe(1075);
      await mixed.answer("piece");
      await cancel(mixed);
      expect(await mixed.stock()).toBe(1255);
    }, 90_000);
  });

  it.each([
    ["the size removed", null, 20, "saved", -4],
    ["the size now 6", 6, 20, "saved", -4],
    ["the size removed, short at 2 as well", null, 1, "INSUFFICIENT_STOCK", 1],
  ])(
    "the driver raises 10 to 12 at the stop, %s",
    async (_n, size, onHand, answer, left) => {
      const b = await business();
      await b.order();
      await b.answer("box");
      await b.setSize(size);
      expect(await b.atTheStop(12, onHand)).toBe(answer);
      expect(await b.stock()).toBe(left);
    },
    90_000,
  );

  // read as boxes, as master reads them, the same requests save: counting them refuses none of those
  it.each(
    [false, true].flatMap((on) =>
      [false, true].flatMap((paid) =>
        ["DELIVERED", "CONFIRMED"].flatMap((status) =>
          [undefined, true].map((correct) => ({ on, paid, status, correct })),
        ),
      ),
    ),
  )(
    "no new refusal for what the page sends: %o",
    async ({ on, paid, status, correct }) => {
      const answerOf = async (n: number) => {
        const b = await business({ on });
        const invoiceId = await b.deliveredSale();
        if (paid) await b.pay(invoiceId, 100);
        await b.answer("piece");
        if (status !== "DELIVERED") await b.to(status);
        const more = correct ? { correctDelivered: true, deliveredReason: "counted again" } : {};
        return b.edit({ ...typed(n), ...more }).then(
          () => "saved",
          (e: any) => e.response?.code ?? String(e),
        );
      };
      for (const n of [7, 12]) {
        const spy = jest.spyOn(editedLine, "linesTypedAsCounts").mockResolvedValue(new Set());
        // eslint-disable-next-line no-await-in-loop
        const asBoxes = await answerOf(n);
        spy.mockRestore();
        // eslint-disable-next-line no-await-in-loop
        const asCount = await answerOf(n);
        if (asBoxes === "saved") expect([n, asCount]).toEqual([n, "saved"]);
      }
    },
    180_000,
  );

  it("sold after the answer, or at a size from the start: 2 taken and given back at 12", async () => {
    const after = await business();
    await after.answer("piece");
    await after.order([{ qty: 2 }]);
    expect(await after.stock()).toBe(76);
    await cancel(after);
    expect(await after.stock()).toBe(100);
    const always = await business({ had: true });
    await always.order([{ qty: 2 }]);
    await always.edit({ qty: 1 });
    expect(await always.stock()).toBe(1188);
  }, 90_000);

  it("a size from an import leaves no answer: today's size, as before", async () => {
    const b = await business();
    await b.order();
    await b.setSize(12);
    await cancel(b);
    expect(await b.stock()).toBe(210);
  }, 90_000);
});
