/**
 * W-3008 (real Postgres, throwaway `qa-*` tenant): a plain line keeps the size it was sold in when its product's pack changes.
 * The pack is changed through the real product form. The number in brackets is the shelf master left on the same steps.
 */
import { Logger } from "@nestjs/common";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { releaseLiveOrderStockInTx } from "../customers/customer-delete-stock";
import { withImportPackReading } from "../import/import-pack-reading";
import { VariantResolutionService } from "../import/variant-resolution.service";
import { isBelowReorderPoint } from "../inventory/low-stock-digest-rules";
import { expectLedgerConsistent } from "../inventory/testing/ledger-consistency";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { recomputeOrderFromInvoices } from "../invoices/order-backsync";
import { lowStockProductIds } from "../products/low-stock-ids";
import { ProductFamiliesService } from "../products/product-families.service";
import { recordPackChange } from "../products/pack-history";
import { ProductsService } from "../products/products.service";

describeDb("W-3008: a plain line keeps the size it was sold in", () => {
  let w: OrderStockWorld;
  let products: any;
  let families: any;
  let variants: any;
  let driver: { runDriverId: string; jwt: any };
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    w = await buildOrderStockWorld("packhist", "pack-history-orders.db.spec.ts");
    const quiet: any = new Proxy(
      {},
      {
        get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : async () => undefined),
      },
    );
    const off = { getEffectiveMode: async () => "off" };
    const noFlag = { hasFlag: async () => false };
    products = Object.assign(new (ProductsService as any)(...Array(20).fill(quiet)), {
      prisma: w.prisma,
      featureConfig: off,
      entitlements: noFlag,
      logger: new Logger("w3008-products"),
      storage: { presignedUrls: async () => [] },
      gateway: quiet,
    });
    families = new (ProductFamiliesService as any)(w.prisma, quiet, quiet, off, noFlag);
    variants = new (VariantResolutionService as any)(w.prisma, products, quiet);
    const user = await w.prisma.user.create({
      data: {
        email: `d-${w.slug}@example.invalid`,
        username: `d-${w.slug}`,
        role: "DRIVER",
        tenantId: w.tenantId,
      },
    });
    const d = await w.prisma.driver.create({ data: { userId: user.id, tenantId: w.tenantId } });
    driver = {
      runDriverId: d.id,
      jwt: { ...w.jwt, sub: user.id, username: user.username, role: "DRIVER" },
    };
  }, 120_000);

  afterAll(async () => {
    await w?.cleanup();
  }, 120_000);

  async function product(pack: number | null = null, stock = 100) {
    const id = await w.product(`ph-${++seq}`, stock);
    await w.prisma.product.update({ where: { id }, data: { unitsPerBox: pack } });
    return id;
  }
  /** The product form, as the screen sends it. */
  const setPack = async (id: string, to: number | null, packReading: "box" | "piece" = "piece") => {
    const now = await w.prisma.product.findUniqueOrThrow({ where: { id } });
    return w.inTenant(() =>
      products.update(
        id,
        { unitsPerBox: to, expectedUnitsPerBox: now.unitsPerBox, packReading },
        { packPrecondition: "client", actorId: w.jwt.sub },
      ),
    );
  };
  const draftIn = (db: Pick<typeof w.prisma, "order">, productId: string, qty: number) =>
    db.order.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        orderNumber: `ORD-PH-${w.slug}-${++seq}`,
        status: "DRAFT",
        subtotal: qty * 5,
        tax: 0,
        total: qty * 5,
        lineItems: {
          create: [{ tenantId: w.tenantId, productId, qty, unitPrice: 5, subtotal: qty * 5 }],
        },
      },
      include: { lineItems: true },
    });
  const draft = (productId: string, qty: number) => draftIn(w.prisma, productId, qty);
  type Order = Awaited<ReturnType<typeof draft>>;
  const status = (o: { id: string }, to: string) =>
    w.inTenant(() => w.orders.changeStatus(o.id, { status: to, reason: "w3008" }, w.jwt));
  const cancel = (o: { id: string }) => status(o, "CANCELLED");
  const sell = async (productId: string, qty: number) => {
    const o = await draft(productId, qty);
    await status(o, "PENDING");
    return o;
  };
  const remove = (o: { id: string }) => w.inTenant(() => w.orders.deleteOrder(o.id, w.jwt));
  const reopen = (o: { id: string }) => w.inTenant(() => w.orders.reopenOrder(o.id, w.jwt));
  const edit = (o: Order, dto: Record<string, unknown>) =>
    w.inTenant(() => w.orders.updateOrderItems(o.id, dto, w.jwt));
  const editLine = (o: Order, entry: Record<string, unknown>) =>
    edit(o, { items: [{ id: o.lineItems[0].id, ...entry }] });
  const lines = (o: { id: string }) =>
    w.prisma.orderItem.findMany({ where: { orderId: o.id, status: { not: "CANCELLED" } } });
  const money = async (o: { id: string }) => {
    const { subtotal, total } = await w.prisma.order.findUniqueOrThrow({ where: { id: o.id } });
    return [Number(subtotal), Number(total)];
  };
  const delivered = (o: Order, deliveredQty: number) =>
    w.prisma.orderItem.update({ where: { id: o.lineItems[0].id }, data: { deliveredQty } });
  /** The void of a sale with handed-over goods: what came back, or what the customer kept. */
  const voidWith = (o: Order, answer: "cameBackLines" | "keptLines", pieces: number) =>
    w.inTenant(() =>
      w.prisma.tenantTransaction((tx: any) =>
        w.orders.cancelOrderInTx(tx, o, {
          fromStatuses: ["PENDING"],
          statusUpdateData: { status: "CANCELLED" },
          carrier: null,
          user: w.jwt,
          notes: "CANCEL",
          keepDeliveredUnits: true,
          [answer]: new Map([[o.lineItems[0].id, pieces]]),
        }),
      ),
    );
  /** A change the driver approves at the door. */
  async function atDoor(o: Order, type: string, payload: Record<string, unknown>) {
    const t = { tenantId: w.tenantId };
    const route = await w.prisma.route.create({ data: { name: `r${++seq}`, ...t } });
    const stop = await w.prisma.routeStop.create({
      data: { ...t, routeId: route.id, stopNumber: 1, customerId: w.customerId },
    });
    const run = await w.prisma.routeRun.create({
      data: {
        ...t,
        routeId: route.id,
        scheduledDate: new Date(),
        status: "IN_PROGRESS",
        driverId: driver.runDriverId,
      },
    });
    const runStop = await w.prisma.routeRunStop.create({
      data: { ...t, routeRunId: run.id, routeStopId: stop.id, stopNumber: 1, status: "PENDING" },
    });
    await w.prisma.order.update({
      where: { id: o.id },
      data: { routeRunId: run.id, routeRunStopId: runStop.id },
    });
    const { id: orderItemId, productId } = o.lineItems[0];
    const adds = type === "ADD_ITEM";
    const change = await w.prisma.changeRequest.create({
      data: {
        ...t,
        orderId: o.id,
        productId,
        orderItemId: adds ? null : orderItemId,
        routeRunStopId: runStop.id,
        type,
        requestedByRole: "DRIVER",
        payload: adds ? { productId, ...payload } : { orderItemId, ...payload },
      } as any,
    });
    return w.inTenant(() => w.orders.approveChangeRequestAtStop(change.id, driver.jwt));
  }
  /** Runs the steps and returns the shelf after each. */
  async function shelfAfter(productId: string, ...steps: Array<() => Promise<unknown>>) {
    const shelf: number[] = [];
    for (const step of steps) {
      await step();
      shelf.push(await w.stockOf(productId));
    }
    return shelf;
  }

  describe("W-3157: a sale from before the date counts as on master, in an edit and in its tax", () => {
    // the jest setup dates the edge at 2000
    const age = (o: { id: string }) =>
      w.prisma.orderItem.updateMany({
        where: { orderId: o.id },
        data: { createdAt: new Date("1999-01-01") },
      });

    it.each([
      ["before the date: today's pack, as on master", true, 100],
      ["after it: the size it was sold in", false, 88],
    ])("2 packs of 12, now 24, cut to 1, %s", async (_name, old, shelf) => {
      const p = await product(12);
      const o = await sell(p, 2);
      await setPack(p, 24);
      if (old) await age(o);
      await editLine(o, { qty: 1 });
      expect(await w.stockOf(p)).toBe(shelf);
    });

    it.each([
      ["before the date: taxed on today's pack, as on master", true, 7.2],
      ["after it: taxed on the pieces sold", false, 0.3],
    ])("4 singles, now a pack of 24, cut to 3, %s", async (_name, old, tax) => {
      const cat = await w.prisma.trackedCategory.create({
        data: {
          tenantId: w.tenantId,
          name: `Deposit ${++seq}`,
          taxType: "EXCISE_PER_UNIT",
          rate: 0.1,
        } as any,
      });
      const p = await product(null);
      await w.prisma.product.update({ where: { id: p }, data: { trackedCategoryId: cat.id } });
      const o = await sell(p, 4);
      await w.prisma.orderItem.updateMany({
        where: { orderId: o.id },
        data: {
          trackedCategoryId: cat.id,
          categoryTaxType: "EXCISE_PER_UNIT",
          categoryTaxRate: 0.1,
          categoryPriceIncludesTax: false,
          categoryTaxAmount: 0.4,
        } as any,
      });
      await setPack(p, 24);
      if (old) await age(o);
      await editLine(o, { qty: 3 });
      expect(Number((await lines(o))[0].categoryTaxAmount)).toBe(tax);
      await w.prisma.orderItem.updateMany({
        where: { productId: p },
        data: { trackedCategoryId: null },
      });
      await w.prisma.product.update({ where: { id: p }, data: { trackedCategoryId: null } });
      await w.prisma.trackedCategory.delete({ where: { id: cat.id } });
    });
  });

  describe("the pack changed after the sale, then the order is cancelled", () => {
    it.each([
      ["4 singles, now a pack of 24 [192]", null, 4, [24], 100],
      ["2 packs of 24, pack cleared [54]", 24, 2, [null], 100],
      ["2 packs of 12, now 24 [124]", 12, 2, [24], 100],
      ["there and back: 12, 24, 12 [100]", 12, 2, [24, 12], 100],
      ["twice: 6, cleared, 10 [116]", 6, 4, [null, 10], 100],
    ])(
      "%s",
      async (_name, pack, qty, changes, want) => {
        const p = await product(pack);
        const o = await sell(p, qty);
        for (const to of changes) await setPack(p, to);
        await cancel(o);
        expect(await w.stockOf(p)).toBe(want);
        await expectLedgerConsistent(w.tenantId, [p]);
      },
      60_000,
    );

    it.each([
      ["4, the Boxes answer at 24: everything counts in new pieces [2400]", null, 4, [24], 2400],
      ["4 of 6, cleared, Boxes at 10 [800]", 6, 4, [null, 10], 1000],
      ["4, Boxes at 24, later 12 [2352]", null, 4, [24, 12], 2400],
    ])(
      "%s",
      async (_name, pack, qty, changes, want) => {
        const p = await product(pack);
        const o = await sell(p, qty);
        for (const to of changes) await setPack(p, to, "box");
        await cancel(o);
        expect(await w.stockOf(p)).toBe(want);
      },
      60_000,
    );
  });

  describe("a count-only line of 2 packs of 24, saved through the API: 48 leave and 48 come back", () => {
    const ways: Record<string, (o: { id: string }, lineId: string) => Promise<unknown>> = {
      cancel: (o) => cancel(o),
      delete: (o) => remove(o),
      "line removal": (o, id) => edit(o as Order, { items: [{ action: "CANCEL", id }] }),
      "left off a full save": async (o, id) => {
        const items = (await lines(o))
          .filter((l) => l.id !== id)
          .map((l) => ({
            id: l.id,
            productId: l.productId!,
            qty: Number(l.qty),
            unitPrice: String(l.unitPrice),
          }));
        await edit(o as Order, { replaceAll: true, items });
      },
      "a count of 1": (o, id) => edit(o as Order, { items: [{ id, qty: 1 }] }),
    };
    // a full save beside a box line of the old pack asks for that line's pack first, on master too
    const besides = (way: string) => (way === "left off a full save" ? [false] : [false, true]);
    it.each(
      Object.keys(ways).flatMap((way) =>
        [12, 48, 1, null].flatMap((to) => besides(way).map((box) => [way, to, box] as const)),
      ),
    )(
      "%s, the pack now %s, beside a box line: %s",
      async (way, to, besideBox) => {
        const p = await product(24, 1000);
        const other = { productId: await product(null, 1000), qty: 1, unitPrice: 5 };
        const box = { productId: p, boxes: 1, pieces: 0, unitPrice: 60 };
        const items = [{ productId: p, qty: 2, unitPrice: 60 }, other, ...(besideBox ? [box] : [])];
        const made: any = await w.inTenant(() =>
          w.orders.create({ customerId: w.customerId, items } as any, w.jwt),
        );
        const saved = await lines(made);
        const plain = saved.find((l) => l.productId === p && l.boxes == null)!;
        expect([Number(plain.qty), plain.unitsPerBox]).toEqual([2, null]);
        const boxPcs = besideBox ? 24 : 0;
        expect(await w.stockOf(p)).toBe(1000 - 48 - boxPcs);
        await setPack(p, to);
        await ways[way](made, plain.id);
        const whole = way === "cancel" || way === "delete";
        const still = whole ? 0 : boxPcs + (way === "a count of 1" ? 24 : 0);
        expect(await w.stockOf(p)).toBe(1000 - still); // master with 12, cancel: 976
        await expectLedgerConsistent(w.tenantId, [p]);
      },
      60_000,
    );
  });

  it("every door that changes a pack leaves the line its size: import, setup, family grid", async () => {
    const parent = await w.prisma.product.create({
      data: {
        tenantId: w.tenantId,
        name: `fam ${w.slug}`,
        unit: "each",
        pricePerUnit: 5,
        kind: "FAMILY",
      },
    });
    w.productIds.push(parent.id);
    const doors: Array<(id: string) => Promise<unknown>> = [
      (id) =>
        products.update(id, withImportPackReading({ unitsPerBox: 24 } as any), {
          packPrecondition: "internal",
          reparentVia: "import",
          actorId: w.jwt.sub,
          costVia: "IMPORT",
        }),
      (id) => variants.completeSetup(id, { unitsPerBox: 24 }),
      (id) => families.updateVariants(parent.id, { update: [{ id, unitsPerBox: 24 }] }, w.jwt.sub),
    ];
    for (const door of doors) {
      const p = await product(12);
      await w.prisma.product.update({
        where: { id: p },
        data: { parentProductId: parent.id, kind: "VARIANT", variantName: `v${seq}` },
      });
      const o = await sell(p, 2);
      expect(
        await shelfAfter(
          p,
          () => w.inTenant(() => door(p)),
          () => cancel(o),
        ),
      ).toEqual([76, 100]);
      await w.prisma.product.update({ where: { id: p }, data: { parentProductId: null } });
    }
  }, 120_000);

  describe("every other step reads the same size", () => {
    const singles = async (qty = 4) => {
      const p = await product();
      const o = await sell(p, qty);
      await setPack(p, 24);
      return { p, o };
    };

    it("delete; cancel then delete; demote, promote, cancel; cancel, reopen, cancel", async () => {
      let { p, o } = await singles();
      expect(await shelfAfter(p, () => remove(o))).toEqual([100]);
      ({ p, o } = await singles());
      expect(
        await shelfAfter(
          p,
          () => cancel(o),
          () => remove(o),
        ),
      ).toEqual([100, 100]);
      ({ p, o } = await singles());
      expect(
        await shelfAfter(
          p,
          () => status(o, "DRAFT"),
          () => status(o, "PENDING"),
          () => cancel(o),
        ),
      ).toEqual([100, 96, 100]);
      ({ p, o } = await singles());
      expect(
        await shelfAfter(
          p,
          () => cancel(o),
          () => reopen(o),
          () => cancel(o),
        ),
      ).toEqual([100, 96, 100]);
    }, 120_000);

    it("a draft written before the change books what it holds when it is promoted", async () => {
      const p = await product();
      const o = await draft(p, 4);
      await setPack(p, 24);
      expect(
        await shelfAfter(
          p,
          () => status(o, "PENDING"),
          () => cancel(o),
        ),
      ).toEqual([96, 100]);
    }, 60_000);

    it("deleting the customer gives back 4, not 96", async () => {
      const { p, o } = await singles();
      await w.inTenant(() =>
        w.prisma.tenantTransaction((tx: any) =>
          releaseLiveOrderStockInTx(tx, w.tenantId, new Logger("w3008"), [w.customerId]),
        ),
      );
      expect(await w.stockOf(p)).toBe(100);
      await w.prisma.order.update({ where: { id: o.id }, data: { status: "CANCELLED" } });
    }, 60_000);

    it("a void after 8 of 10 left: 2 kept, or 1 of 4 back (W-3057)", async () => {
      let { p, o } = await singles();
      expect(await shelfAfter(p, () => voidWith(o, "keptLines", 1))).toEqual([99]);
      p = await product();
      o = await sell(p, 4);
      await delivered(o, 1);
      await setPack(p, 24);
      expect(await shelfAfter(p, () => voidWith(o, "cameBackLines", 1))).toEqual([100]);
    }, 60_000);

    it.each([
      ["1 single, then a pack of 24 [975]", null, 24, 999, 998],
      ["1 pack of 24, then singles [975]", 24, null, 976, 952],
    ])("the quantity goes from 1 to 2: %s", async (_name, from, to, sold, raised) => {
      const p = await product(from, 1000);
      const o = await sell(p, 1);
      await setPack(p, to);
      expect(
        await shelfAfter(
          p,
          async () => undefined,
          () => editLine(o, { qty: 2 }),
        ),
      ).toEqual([sold, raised]);
    });
    it("a cut, a raise and a staff replace-all move the shelf by the pieces typed (W-3036)", async () => {
      let { p, o } = await singles(10);
      expect(
        await shelfAfter(
          p,
          () => editLine(o, { qty: 6 }),
          () => cancel(o),
        ),
      ).toEqual([94, 100]);
      ({ p, o } = await singles());
      expect(
        await shelfAfter(
          p,
          () => editLine(o, { qty: 6 }),
          () => cancel(o),
        ),
      ).toEqual([94, 100]);
      ({ p, o } = await singles());
      expect(
        await shelfAfter(
          p,
          () => editLine(o, { qty: 3 }),
          () => cancel(o),
        ),
      ).toEqual([97, 100]);
      ({ p, o } = await singles(10));
      const { id } = o.lineItems[0];
      const items = [{ id, productId: p, qty: 6, unitPrice: "5.00" }];
      expect(
        await shelfAfter(
          p,
          () => edit(o, { replaceAll: true, items }),
          () => cancel(o),
        ),
      ).toEqual([94, 100]);
      p = await product(24, 200);
      o = await sell(p, 4);
      await setPack(p, null);
      expect(
        await shelfAfter(
          p,
          () => editLine(o, { qty: 3 }),
          () => cancel(o),
        ),
      ).toEqual([128, 200]);
    }, 120_000);

    it.each([
      ["singles, now 24", null, 24],
      ["packs of 24, cleared", 24, null],
      ["packs of 12, now 24", 12, 24],
    ])(
      "a price-only edit moves the shelf by 0 (%s)",
      async (_name, pack, to) => {
        const p = await product(pack, 1000);
        const o = await sell(p, 4);
        await setPack(p, to);
        const before = await w.stockOf(p);
        expect(
          await shelfAfter(
            p,
            () => editLine(o, { unitPrice: 6 }),
            () => editLine(o, { unitPrice: 7, qty: 4 }),
          ),
        ).toEqual([before, before]);
        expect(await money(o)).toEqual([28, 28]);
        expect(await shelfAfter(p, () => cancel(o))).toEqual([1000]);
      },
      60_000,
    );

    it("the web's old '5 cases' on 4 singles saves 5 singles at 25.00, not 120", async () => {
      const { p, o } = await singles();
      expect(
        await shelfAfter(
          p,
          () => editLine(o, { qty: 120, boxes: 5, pieces: 0 }),
          () => cancel(o),
        ),
      ).toEqual([95, 100]);
      expect(await money(o)).toEqual([25, 25]);
    }, 60_000);

    it("a swap sizes the line at the new product's pack of today, and frees the old goods at theirs", async () => {
      const { p, o } = await singles();
      const other = await product();
      await setPack(other, 24);
      const swap = () => editLine(o, { substituteProductId: other, qty: 1 });
      expect(await shelfAfter(other, swap, () => cancel(o))).toEqual([76, 100]);
      expect(await w.stockOf(p)).toBe(100);
    }, 60_000);

    it("at the door: a new quantity, a removal, and an add that opens its own line", async () => {
      let { p, o } = await singles();
      const changeQty = () => atDoor(o, "CHANGE_QTY", { newQty: 6 });
      expect(await shelfAfter(p, changeQty, () => cancel(o))).toEqual([94, 100]);
      ({ p, o } = await singles());
      expect(await shelfAfter(p, () => atDoor(o, "REMOVE_ITEM", {}))).toEqual([100]);
      ({ p, o } = await singles());
      expect(await shelfAfter(p, () => atDoor(o, "ADD_ITEM", { qty: 2 }))).toEqual([48]);
      expect((await lines(o)).map((l) => Number(l.qty)).sort((a, b) => a - b)).toEqual([4, 48]);
      expect(await shelfAfter(p, () => cancel(o))).toEqual([100]);
    }, 120_000);

    it("at the door: beside a box line that can't take it, the add still saves on its own line", async () => {
      const p = await product();
      await setPack(p, 24);
      const o = await sell(p, 2);
      const { id: _id, ...plain } = o.lineItems[0];
      await w.prisma.orderItem.create({
        data: { ...plain, qty: 24, boxes: 1, pieces: 0, unitsPerBox: 24, subtotal: 5, position: 1 },
      } as any);
      await setPack(p, null);
      expect(await shelfAfter(p, () => atDoor(o, "ADD_ITEM", { qty: 3 }))).toEqual([49]);
      expect((await lines(o)).map((l) => Number(l.qty)).sort((a, b) => a - b)).toEqual([2, 3, 24]);
    }, 60_000);

    it("the office adds the product again: its own line, at today's pack", async () => {
      const { p, o } = await singles();
      const again = () =>
        edit(o, { items: [{ action: "ADD", productId: p, qty: 1, unitPrice: 5 }] });
      expect(await shelfAfter(p, again)).toEqual([72]);
      expect((await lines(o)).map((l) => Number(l.qty)).sort((a, b) => a - b)).toEqual([4, 24]);
      expect(await shelfAfter(p, () => cancel(o))).toEqual([100]);
    }, 60_000);

    it("a quantity changed on the draft invoice", async () => {
      const p = await product();
      const o = await sell(p, 4);
      const invoice = await w.prisma.invoice.create({
        data: {
          tenantId: w.tenantId,
          customerId: w.customerId,
          orderId: o.id,
          invoiceNumber: `INV-PH-${w.slug}-${++seq}`,
          status: "DRAFT",
          issueDate: new Date(),
          dueDate: new Date(),
          subtotal: 20,
          total: 20,
          items: {
            create: [
              {
                tenantId: w.tenantId,
                productId: p,
                orderItemId: o.lineItems[0].id,
                description: "x",
                qty: 4,
                unitPrice: 5,
                subtotal: 20,
              },
            ],
          },
        },
        include: { items: true },
      });
      await setPack(p, 24);
      const writeBack = async () => {
        await w.prisma.invoiceItem.update({
          where: { id: invoice.items[0].id },
          data: { qty: 6, subtotal: 30 },
        });
        const deps: any = {
          prisma: w.prisma,
          logger: new Logger("w3008"),
          featureConfig: { getEffectiveMode: async () => "off" },
        };
        await w.inTenant(() =>
          w.prisma.tenantTransaction((tx: any) =>
            recomputeOrderFromInvoices(deps, o.id, tx, w.jwt.sub),
          ),
        );
      };
      expect(await shelfAfter(p, writeBack, () => cancel(o))).toEqual([94, 100]);
    }, 60_000);
  });

  describe("the stock limit refuses nothing new, and what it now lets through stays let through", () => {
    let buyer: any;
    beforeAll(async () => {
      const { userId } = await w.prisma.customer.findUniqueOrThrow({ where: { id: w.customerId } });
      buyer = { ...w.jwt, sub: userId, role: "CUSTOMER" };
    });
    const byBuyer = (o: Order, qty: number, named = true) => {
      const { id, productId } = o.lineItems[0];
      const items = [{ productId, qty, ...(named ? { orderItemId: id } : {}) }];
      return w.inTenant(() =>
        w.orders.updateOrderItems(o.id, { items, ...(named ? { namesLines: true } : {}) }, buyer, {
          buyerLineIds: true,
        }),
      );
    };
    const doors: Record<string, (o: Order, qty: number) => Promise<unknown>> = {
      "the buyer's list, line named": (o, qty) => byBuyer(o, qty),
      "the buyer's list, line not named": (o, qty) => byBuyer(o, qty, false),
      "the driver at the door": (o, qty) => atDoor(o, "CHANGE_QTY", { newQty: qty }),
    };

    it.each([
      ["the buyer's list, line named", 0], // a list recreates its lines, and that writes no marker (B1167)
      ["the buyer's list, line not named", 0],
      ["the driver at the door", 18],
    ])(
      "%s: 2 packs of 24 to 3 with 6 left, pack cleared: saved, 18 short",
      async (door, marked) => {
        const p = await product(24, 54);
        await w.prisma.product.update({ where: { id: p }, data: { reorderPoint: 10 } });
        const o = await sell(p, 2);
        await setPack(p, null);
        expect(await shelfAfter(p, () => doors[door](o, 3))).toEqual([-18]);
        expect((await lines(o)).map((l) => Number(l.backorderedPieces))).toEqual([marked]);
        // The low stock notice and list see it, and nothing later trips over a shelf below zero.
        const row = await w.prisma.product.findUniqueOrThrow({ where: { id: p } });
        expect(isBelowReorderPoint(row)).toBe(true);
        expect(await w.inTenant(() => lowStockProductIds(w.prisma))).toContain(p);
        const [line] = await lines(o);
        await edit(o, { items: [{ id: line.id, notes: "x" }] });
        await w.prisma.order.update({
          where: { id: o.id },
          data: { routeRunId: null, routeRunStopId: null },
        });
        for (const to of ["CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED"]) await status(o, to);
        expect(await w.stockOf(p)).toBe(-18);
        await expectLedgerConsistent(w.tenantId, [p]);
      },
      60_000,
    );

    it.each(Object.keys(doors))(
      "%s: 4 singles to 5 with 6 left, now a pack of 24: saved (master refused it)",
      async (door) => {
        const p = await product(null, 10);
        const o = await sell(p, 4);
        await setPack(p, 24);
        expect(
          await shelfAfter(
            p,
            () => doors[door](o, 5),
            () => cancel(o),
          ),
        ).toEqual([5, 10]);
      },
      60_000,
    );

    it.each(Object.keys(doors))(
      "%s: 2 packs of 24 to 3 with 6 left, after two pack changes: saved",
      async (door) => {
        for (const [between, to, reading, before, after] of [
          [12, null, undefined, 6, -18],
          [null, 24, "box", 144, -432], // the goods were counted again as boxes: a pack of the old line is 24 x 24
        ] as const) {
          const p = await product(24, 54);
          const o = await sell(p, 2);
          await setPack(p, between);
          await setPack(p, to, reading);
          expect(await w.stockOf(p)).toBe(before);
          expect(await shelfAfter(p, () => doors[door](o, 3))).toEqual([after]);
        }
      },
      60_000,
    );

    it("a raise that is too much at both packs is still refused, and writes nothing", async () => {
      const p = await product(24, 54);
      const o = await sell(p, 2);
      await setPack(p, null);
      await expect(byBuyer(o, 9)).rejects.toMatchObject({
        response: { code: "INSUFFICIENT_STOCK" },
      });
      expect(await w.stockOf(p)).toBe(6);
    }, 60_000);
  });

  describe("pack rows from before W-3008: master wrote none when a pack was cleared", () => {
    const clearedOnMaster = (id: string) =>
      w.prisma.product.update({ where: { id }, data: { unitsPerBox: null } });
    const packOnMaster = async (id: string, to: number) => {
      await setPack(id, to);
      const row = await w.prisma.auditLog.findFirstOrThrow({
        where: { entityId: id, action: "product.pack_introduced" },
        orderBy: { createdAt: "desc" },
      });
      const { linesUntil: _none, ...meta } = row.meta as Record<string, unknown>;
      await w.prisma.auditLog.update({ where: { id: row.id }, data: { meta: meta as any } });
    };
    it.each([
      ["24 again, then nothing more", packOnMaster, []],
      ["24 again, then 12 after the deploy", packOnMaster, [12]],
      ["24 again after the deploy", setPack, []],
      ["24 again and 12, both after the deploy", setPack, [12]],
    ])(
      "24, 2 packs sold, cleared, %s: 2 packs of 24 come back",
      async (_name, again, later) => {
        const p = await product();
        await packOnMaster(p, 24);
        const o = await sell(p, 2);
        await clearedOnMaster(p);
        await again(p, 24);
        for (const to of later) await setPack(p, to);
        expect(await shelfAfter(p, () => cancel(o))).toEqual([100]);
      },
      60_000,
    );
    it("4 singles, then a pack of 24: 4 come back [192]", async () => {
      const p = await product();
      const o = await sell(p, 4);
      await packOnMaster(p, 24);
      expect(await shelfAfter(p, () => cancel(o))).toEqual([100]);
    }, 60_000);
  });

  describe("a boxed line that a full save writes again as a plain one holds today's size", () => {
    const T = () => ({ tenantId: w.tenantId });
    /** `boxes` packs and `pieces` loose at 5.00 a pack, as every screen writes them. */
    const boxed = async (pack: number) => {
      const p = await product(pack, 600);
      const o = await draft(p, pack);
      await w.prisma.orderItem.update({
        where: { id: o.lineItems[0].id },
        data: { boxes: 1, pieces: 0, unitsPerBox: pack, subtotal: 5 },
      });
      await status(o, "PENDING");
      return { p, o };
    };
    const buyer = async () => {
      const { userId } = await w.prisma.customer.findUniqueOrThrow({ where: { id: w.customerId } });
      return { ...w.jwt, sub: userId, role: "CUSTOMER" };
    };
    const byCustomer = async (o: Order, add: number) => {
      const jwt = await buyer();
      const items = (await lines(o)).map((l) => ({
        productId: l.productId,
        orderItemId: l.id,
        qty: Number(l.qty) + add,
      }));
      return w.inTenant(() =>
        w.orders.updateOrderItems(o.id, { items, namesLines: true }, jwt, { buyerLineIds: true }),
      );
    };
    const byOffice = async (o: Order, add: number, more: Record<string, unknown>[] = []) =>
      edit(o, {
        replaceAll: true,
        items: [
          ...(await lines(o)).map((l) => ({
            id: l.id,
            productId: l.productId,
            qty: Number(l.qty) + add,
            unitPrice: Number(l.unitPrice),
          })),
          ...more,
        ],
      });

    it.each<[string, number, number | null, (o: Order, p: string) => Promise<unknown>, number]>([
      ["24 cleared, the customer saves it as it is [24]", 24, null, (o) => byCustomer(o, 0), 576],
      ["24 cleared, 25 by the customer [0]", 24, null, (o) => byCustomer(o, 1), 575],
      ["24 cleared, 25 by the office [0]", 24, null, (o) => byOffice(o, 1), 575],
      ["24 to 12, 25 by the office [0]", 24, 12, (o) => byOffice(o, 1), 300],
      ["12 to 24, 13 by the office [444]", 12, 24, (o) => byOffice(o, 1), 288],
      [
        "24 cleared, a Piece beside it [23]",
        24,
        null,
        (o, productId) => byOffice(o, 0, [{ productId, qty: 1, unitLabel: "Piece" }]),
        575,
      ],
    ])(
      "%s",
      async (_name, pack, to, save, shelf) => {
        const { p, o } = await boxed(pack);
        await setPack(p, to);
        await w.prisma.productUnit.create({
          data: { ...T(), productId: p, label: "Piece", factorToBase: 1, price: 0.5 },
        });
        expect(
          await shelfAfter(
            p,
            () => save(o, p),
            () => byOffice(o, 0),
            () => cancel(o),
            () => reopen(o),
            () => cancel(o),
          ),
        ).toEqual([shelf, shelf, 600, shelf, 600]);
      },
      60_000,
    );

    it("two boxed lines written again as plain ones: dated after the change's `linesUntil`, in the same order", async () => {
      const { p, o } = await boxed(24);
      const { id: _id, ...first } = o.lineItems[0];
      const second = await w.prisma.orderItem.create({
        data: {
          ...first,
          qty: 48,
          boxes: 2,
          pieces: 0,
          unitsPerBox: 24,
          subtotal: 10,
          position: 1,
        },
      } as any);
      const was = [o.lineItems[0].id, second.id];
      await setPack(p, null);
      const items = was.map((id, i) => ({ id, productId: p, qty: 24 * (i + 1), unitPrice: 5 }));
      await edit(o, { replaceAll: true, items: [...items].reverse() });
      const row = await w.prisma.auditLog.findFirstOrThrow({
        where: { entityId: p, action: "product.pack_changed" },
      });
      const now = await lines(o);
      for (const l of now)
        expect(l.createdAt.getTime()).toBeGreaterThan(
          new Date((row.meta as { linesUntil: string }).linesUntil).getTime(),
        );
      expect(new Set(now.map((l) => l.createdAt.getTime())).size).toBe(1); // the position orders them, as before
    }, 60_000);

    it("written again as boxes, or with no pack change, it keeps its date", async () => {
      const same = await boxed(24);
      await byOffice(same.o, 0);
      const back = await boxed(24);
      await setPack(back.p, 12);
      await setPack(back.p, 24);
      await edit(back.o, {
        replaceAll: true,
        items: [{ id: back.o.lineItems[0].id, productId: back.p, qty: 24, boxes: 1, pieces: 0 }],
      });
      for (const { o } of [same, back])
        expect((await lines(o))[0].createdAt).toEqual(o.lineItems[0].createdAt);
    }, 60_000);
  });

  describe("a merge keeps each size (W-3012)", () => {
    beforeEach(() =>
      // the merge takes every pending order of the customer, the cases above left some
      w.prisma.order.updateMany({
        where: { customerId: w.customerId, status: "PENDING" },
        data: { status: "CANCELLED" },
      }),
    );
    const NOTHING = undefined;
    it.each([
      ["singles, then 24 after the merge [684]", null, 4, 4, NOTHING, NOTHING, 24, 492, 1],
      ["packs of 24, cleared before the merge [408]", 24, 2, 2, NOTHING, null, null, 404, 1],
      ["singles and packs of 24 [592]", null, 4, 2, 24, NOTHING, 24, 448, 2],
      ["packs of 24 and singles [454]", 24, 2, 4, null, NOTHING, null, 448, 2],
      ["both singles, 12 before the merge [632]", null, 7, 5, NOTHING, 12, 12, 488, 1],
    ])(
      "%s",
      async (_name, pack, q1, q2, between, before, later, shelf, count) => {
        const p = await product(pack, 500);
        const a = await sell(p, q1);
        if (between !== NOTHING) await setPack(p, between);
        const b = await sell(p, q2);
        if (before !== NOTHING) await setPack(p, before);
        await w.inTenant(() => w.orders.mergeAllPendingForCustomer(w.customerId));
        const left = await w.prisma.order.findMany({
          where: { id: { in: [a.id, b.id] } },
          select: { id: true },
        });
        expect(left).toHaveLength(1);
        expect(await lines(left[0])).toHaveLength(count);
        expect(await money(left[0])).toEqual([(q1 + q2) * 5, (q1 + q2) * 5]);
        if (later !== undefined) await setPack(p, later);
        expect(
          await shelfAfter(
            p,
            async () => undefined,
            () => cancel(left[0]),
            () => reopen(left[0]),
            () => cancel(left[0]),
          ),
        ).toEqual([shelf, 500, shelf, 500]);
      },
      120_000,
    );
  });

  it("a sale still being saved: the pack change waits for its line, and 48 come back (W-2949)", async () => {
    const p = await product(24);
    let change: Promise<unknown> | undefined;
    let changed = false;
    const o = await w.prisma.$transaction(
      async (tx: any) => {
        const made = await draftIn(tx, p, 2);
        // a line dated later than the change's own clock: only `linesUntil` can tell it was there first
        const createdAt = new Date(Date.now() + 5_000);
        await tx.orderItem.updateMany({ where: { orderId: made.id }, data: { createdAt } });
        // not through the product form: that takes the strong lock itself, the other doors don't
        change = w
          .inTenant(() =>
            w.prisma.tenantTransaction(async (own: any) => {
              await recordPackChange(own, { tenantId: w.tenantId, productId: p, to: 12 });
              await own.product.update({ where: { id: p }, data: { unitsPerBox: 12 } });
            }),
          )
          .then(() => (changed = true));
        await new Promise((r) => setTimeout(r, 700));
        expect(changed).toBe(false);
        return made;
      },
      { timeout: 20_000 },
    );
    await change;
    await status(o, "PENDING");
    expect(await shelfAfter(p, () => cancel(o))).toEqual([100]);
  }, 60_000);

  it("two servers 50 ms apart: the sale's date is ahead of the pack change's, and it still reads as singles", async () => {
    const p = await product();
    const o = await sell(p, 4);
    await w.prisma.orderItem.updateMany({
      where: { orderId: o.id },
      data: { createdAt: new Date(Date.now() + 50) },
    });
    await setPack(p, 24);
    await cancel(o);
    expect(await w.stockOf(p)).toBe(100);
  }, 60_000);
});
