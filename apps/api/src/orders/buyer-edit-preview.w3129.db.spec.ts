/**
 * W-3129 (money), real Postgres: the customer's edit page shows what `POST items/preview` answers, so the answer must be
 * what the save stores, asking must change nothing, and it follows the save's own rights.
 * SAFETY: throwaway `qa-w3129-*` tenants (`assertTestTenant` in `buildOrderStockWorld`), wiped after.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { ForbiddenException, Logger } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import { describeDb } from "../common/testing/db-spec";
import { buildOrderStockWorld } from "../inventory/testing/order-stock-world";
import { previewBuyerEdit } from "./buyer-edit-preview";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureConfigStore } from "../billing/feature-config.store";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { PolicyService } from "../policy/policy.service";
import { ProductLabelsService } from "../product-labels/product-labels.service";
import { PromotionsService } from "../promotions/promotions.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PolicyOversellReader } from "./policy-oversell-reader";
import { recordPackChange } from "../products/pack-history";

type Line = Record<string, any>;
const deal = (type: string, value: number, minQty: number | null) => [
  { id: type, type, value, minQty, scope: "ALL", category: null, productIds: [] },
];
const DEALS = [[], deal("BUY_N_GET_M", 1, 2), deal("PERCENT", 25, null), deal("QTY_BREAK", 25, 48)];
const PRICES = [12, 13.33, 7.77, 20, 3.05, 9.99];

describeDb("W-3129: the preview of a customer's edit is what the save stores", () => {
  let w: Awaited<ReturnType<typeof buildOrderStockWorld>>;
  let T: { tenantId: string };
  let buyer: any;
  const state = { promos: [] as any[] };
  const products: string[] = [];

  beforeAll(async () => {
    Logger.overrideLogger(false);
    w = await buildOrderStockWorld("w3129", "buyer-edit-preview.w3129.db.spec.ts");
    T = { tenantId: w.tenantId };
    buyer = { ...w.jwt, role: "CUSTOMER" };
    Object.assign(w.orders, {
      systemConfig: {
        get: async (k: string) => (/tax/i.test(k) ? "8.25" : null),
        getAll: async () => ({}),
      },
      promotionsService: { activeForCatalog: async () => state.promos },
      oversellReader: { read: async () => ({ allowOversell: true }) },
    });
    const cat = await w.prisma.trackedCategory.create({
      data: { ...T, name: "levy", taxType: "PERCENT_OF_SALE", rate: 0.05 },
    });
    // W-3068: a tax per piece, which an untouched line keeps as stored
    const unitLevy = await w.prisma.trackedCategory.create({
      data: { ...T, name: "per piece", taxType: "EXCISE_PER_UNIT", rate: 0.25 },
    });
    for (let i = 0; i < PRICES.length; i++) {
      const id = await w.product(`c${i}`, 1_000_000);
      await w.prisma.product.update({
        where: { id },
        data: {
          unitsPerBox: i < 4 ? 12 : null,
          priceTier2: [11, 12.1, 7, 18.5, 2.9, 9][i],
          ...(i % 3 === 2 ? { trackedCategoryId: cat.id } : {}),
          ...(i === 1 || i === 4 ? { trackedCategoryId: unitLevy.id } : {}),
        },
      });
      products.push(id);
    }
  }, 120_000);
  afterAll(async () => {
    // cleanup() knows no bills
    for (const table of ["creditNoteItem", "creditNote", "invoiceItem", "invoice"] as const)
      await (w?.prisma[table] as any).deleteMany({ where: T }).catch(() => undefined);
    await w?.cleanup();
  }, 120_000);

  const setPrices = (factor: number) =>
    Promise.all(
      products.map((id, i) =>
        w.prisma.product.update({
          where: { id },
          data: { pricePerUnit: roundMoney(PRICES[i] * factor) },
        }),
      ),
    );
  const linesOf = (orderId: string) =>
    w.prisma.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    });
  const shape = (l: Line) =>
    [
      l.productId,
      Number(l.qty),
      l.boxes ?? "-",
      l.pieces ?? "-",
      Number(l.unitPrice),
      Number(l.subtotal),
      l.promoFreeUnits ?? 0,
    ].join(" ");
  const shownAs = (p: any) => ({
    lines: p.lines.map(shape).sort(),
    money: [p.subtotal, p.tax, p.categoryTax, p.shippingFee, p.total],
  });
  async function storedAs(orderId: string) {
    const o = await w.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const lines = await linesOf(orderId);
    const levy = roundMoney(lines.reduce((n, l) => n + Number(l.categoryTaxAmount ?? 0), 0));
    return {
      lines: lines.map(shape).sort(),
      money: [Number(o.subtotal), Number(o.tax), levy, Number(o.shippingFee), Number(o.total)],
    };
  }
  const preview = (orderId: string, items: Line[], user = buyer) =>
    w.inTenant(() => previewBuyerEdit(w.orders, orderId, { items, namesLines: true } as any, user));
  const save = (orderId: string, items: Line[]) =>
    w.inTenant(() =>
      w.orders.updateOrderItems(orderId, { items, namesLines: true } as any, buyer, {
        buyerLineIds: true,
      }),
    );

  let s = 11;
  const rnd = (n: number) => (s = (s * 48271) % 2147483647) % n;
  const qtyOf = (productId: string) =>
    products.indexOf(productId) >= 4 ? 1 + rnd(30) : rnd(4) * 12 + (rnd(3) ? 0 : 1 + rnd(11)) || 12;
  const place = async (picked: string[]): Promise<string> => {
    const items = picked.map((productId) => ({ productId, qty: qtyOf(productId) }));
    const made: any = await w.inTenant(() =>
      w.orders.create({ items, status: "PENDING" } as any, buyer, { skipAutoMerge: true }),
    );
    return made.id;
  };
  const asItems = (lines: any[], more = 0) =>
    lines.map((l) => ({ orderItemId: l.id, productId: l.productId, qty: Number(l.qty) + more }));

  /** A draft bill for one line, `qty` of it credited: the credit floor then judges the save. */
  let bills = 0;
  const billCredited = async (orderId: string, l: Line, qty: number) => {
    const amount = roundMoney(qty * Number(l.unitPrice));
    const bill = await w.prisma.invoice.create({
      data: {
        ...T,
        customerId: w.customerId,
        orderId,
        invoiceNumber: `INV-${w.slug}-${++bills}`,
        status: "DRAFT",
        subtotal: l.subtotal,
        total: l.subtotal,
        items: {
          create: [
            {
              ...T,
              orderItemId: l.id,
              productId: l.productId,
              description: "billed",
              qty: l.qty,
              unitPrice: l.unitPrice,
              subtotal: l.subtotal,
            },
          ],
        } as any,
      },
      include: { items: true },
    });
    await w.prisma.creditNote.create({
      data: {
        ...T,
        customerId: w.customerId,
        invoiceId: bill.id,
        creditNoteNumber: `CN-${w.slug}-${bills}`,
        amount,
        status: "ISSUED",
        items: { create: [{ ...T, invoiceItemId: bill.items[0].id, qty, amount }] },
      },
    });
  };

  it("300 random orders, then things change and the customer edits: 0 different", async () => {
    const different: any[] = [];
    let ran = 0;
    const credited = { n: 0, refused: 0 };
    for (let c = 0; c < 450 && ran < 300; c++) {
      state.promos = DEALS[rnd(4)];
      await setPrices(1);
      await w.prisma.customer.update({
        where: { id: w.customerId },
        data: { pricingTier: 1 + rnd(2), isTaxExempt: rnd(8) === 0, creditLimit: null },
      });
      const picked = products.filter(() => rnd(2));
      if (!picked.length) continue;
      const id = await place(picked);
      // a second line of one product, a price the office agreed, a staff fee
      const first = (await linesOf(id))[0];
      if (rnd(5) === 0) {
        const { id: _i, createdAt: _c, updatedAt: _u, ...copy } = first as any;
        await w.prisma.orderItem.createManyAndReturn({ data: [{ ...copy, position: 50 }] });
      } else if (rnd(5) === 0) {
        await w.prisma.orderItem.update({
          where: { id: first.id },
          data: { unitPrice: 2.5, priceType: "DISCOUNTED", overrideReason: "agreed" },
        });
      }
      if (rnd(6) === 0) await w.prisma.order.update({ where: { id }, data: { shippingFee: 7.5 } });
      // what moved since the order was made; a stored per-piece tax that today's sum would not give
      if (rnd(3) === 0)
        await w.prisma.orderItem.updateMany({
          where: { orderId: id, categoryTaxType: "EXCISE_PER_UNIT" },
          data: { categoryTaxAmount: 1.11 },
        });
      state.promos = DEALS[rnd(4)];
      await setPrices([1, 0.8, 1.25][rnd(3)]);
      const items: Line[] = (await linesOf(id))
        .filter(() => rnd(6) > 0)
        .map((l) => ({
          orderItemId: l.id,
          productId: l.productId!,
          qty: rnd(2) ? Number(l.qty) : qtyOf(l.productId!),
        }));
      const unused = products.filter((p) => !picked.includes(p));
      if (unused.length && rnd(3) === 0) items.push({ productId: unused[0], qty: 2 });
      if (!items.length) continue;
      // a bill with a credit: no figures, and Save takes it or refuses it by its credit floor
      if (rnd(10) === 0) {
        const [line] = await linesOf(id);
        await billCredited(id, line, Math.ceil(Number(line.qty) / 2));
        expect(await preview(id, items)).toEqual({ estimate: true });
        const code = await save(id, items).then(
          () => null,
          (e) => e.response?.code ?? String(e.message),
        );
        if (code && code !== "ORDER_EDIT_BELOW_CREDIT") different.push({ c, code });
        credited.n++;
        if (code) credited.refused++;
        continue;
      }
      const shown = shownAs(await preview(id, items));
      await save(id, items);
      ran++;
      const stored = await storedAs(id);
      if (JSON.stringify(shown) !== JSON.stringify(stored)) different.push({ c, shown, stored });
    }
    process.stdout.write(
      `PREVIEW ran=${ran} different=${different.length} credited=${credited.n} refusedByCredit=${credited.refused}\n`,
    );
    expect(different.slice(0, 3)).toEqual([]);
    expect(ran).toBeGreaterThanOrEqual(300);
    expect(credited.n).toBeGreaterThanOrEqual(10);
  }, 900_000);

  // The guard for the preview's copy of the save's checks: every kind of edit, previewed then saved. Refused by the save
  // means not shown as fine; the ONE exception is the licence check, which the preview leaves to Save.
  it("256 seeded edits of every kind: same figures, and no refused save shown as fine", async () => {
    const seed = Number(process.env.W3129_SEED ?? 4242);
    s = seed;
    const KINDS = (
      "added removed recounted notes promo ownPrice priceMoved staffShipping " +
      "creditLimit stock licence restriction unsellable closed staleRevision carrier"
    ).split(" ");
    const REFUSED = "creditLimit stock licence restriction unsellable closed staleRevision".split(
      " ",
    );
    const { authGuard } = w.orders as any;
    const stubs = Object.fromEntries(
      Object.keys(coldServices()).map((k) => [k, (w.orders as any)[k]]),
    );
    Object.assign(w.orders, coldServices());
    await w.prisma.tenantFeatureConfig.create({
      data: { ...T, featureKey: "fulfilment_model", mode: "ship", reason: "test" },
    });
    const banned = await w.product("banned", 100);
    await w.prisma.sellingRestriction.create({
      data: { ...T, productId: banned, jurisdiction: "FEDERAL", surface: "ALL", reason: "test" },
    });
    const ran: Record<string, number> = {};
    const refused: Record<string, number> = {};
    const wrong: any[] = [];
    const hidden = await w.product("hidden", 100);
    await w.prisma.product.update({ where: { id: hidden }, data: { portalVisible: false } });
    const outcome = (p: Promise<any>) =>
      p.then(
        (value) => ({ value, status: 0 }),
        (e) => ({ value: null, status: (e.status ?? -1) as number }),
      );
    try {
      for (let c = 0; c < 256; c++) {
        const kind = KINDS[c % KINDS.length];
        state.promos = DEALS[rnd(4)];
        await setPrices(1);
        await w.prisma.customerPrice.deleteMany({ where: T });
        await w.prisma.customer.update({
          where: { id: w.customerId },
          data: { pricingTier: 1 + rnd(2), isTaxExempt: rnd(8) === 0, creditLimit: null },
        });
        const picked = products.slice(0, 1 + rnd(products.length - 1));
        const id = await place(picked);
        if (kind === "staffShipping" || rnd(8) === 0)
          await w.prisma.order.update({ where: { id }, data: { shippingFee: 7.5 } });
        state.promos = kind === "promo" ? DEALS[1 + rnd(3)] : DEALS[rnd(4)];
        await setPrices([1, 0.8, 1.25][rnd(3)]);
        if (kind === "ownPrice")
          await w.prisma.customerPrice.create({
            data: { ...T, customerId: w.customerId, productId: picked[0], pricingTier: 2 },
          });
        const items: Line[] = (await linesOf(id)).map((l) => ({
          orderItemId: l.id,
          productId: l.productId!,
          qty: rnd(3) ? Number(l.qty) : qtyOf(l.productId!),
        }));
        const dto: Line = { namesLines: true, items };
        if (kind === "added") items.push({ productId: products[picked.length], qty: 2 });
        if (kind === "removed" && items.length > 1) items.splice(rnd(items.length), 1);
        if (kind === "recounted") items[0].qty += 12;
        if (kind === "notes") {
          dto.orderNotes = "ring the bell";
          items[0].notes = "cold";
        }
        if (kind === "creditLimit" || kind === "stock") items[0].qty += 24;
        if (kind === "creditLimit")
          await w.prisma.customer.update({ where: { id: w.customerId }, data: { creditLimit: 1 } });
        if (kind === "stock")
          await w.prisma.product.update({ where: { id: picked[0] }, data: { currentStock: 0 } });
        if (kind === "restriction") items.push({ productId: banned, qty: 1 });
        if (kind === "carrier") {
          items[0].qty += 12;
          await w.prisma.order.update({ where: { id }, data: { fulfillPath: "SHIP" } });
        }
        if (kind === "unsellable") items.push({ productId: hidden, qty: 1 });
        if (kind === "closed")
          await w.prisma.order.update({ where: { id }, data: { status: "OUT_FOR_DELIVERY" } });
        if (kind === "staleRevision") dto.expectedRevisionNumber = 999;
        const deny = async () => {
          throw new ForbiddenException(kind);
        };
        if (kind === "licence") (w.orders as any).authGuard = { assertAuthorizedOrThrow: deny };

        const ask = () =>
          outcome(
            w.inTenant(() => previewBuyerEdit(w.orders, id, structuredClone(dto) as any, buyer)),
          );
        const before = await hashes();
        let shown = await ask();
        if (JSON.stringify(await hashes()) !== JSON.stringify(before))
          wrong.push({ c, kind, wrote: true });
        if (kind === "priceMoved") {
          // a price changes between the preview and Save: a new preview must equal the save
          await setPrices(1.1);
          const moved = await hashes();
          shown = await ask();
          if (JSON.stringify(await hashes()) !== JSON.stringify(moved))
            wrong.push({ c, kind, wrote: true });
        }
        const saved = await outcome(
          w.inTenant(() =>
            w.orders.updateOrderItems(id, structuredClone(dto) as any, buyer, {
              buyerLineIds: true,
            }),
          ),
        );
        Object.assign(w.orders, { authGuard });
        await w.prisma.product.update({
          where: { id: picked[0] },
          data: { currentStock: 1_000_000 },
        });

        ran[kind] = (ran[kind] ?? 0) + 1;
        if (saved.status) refused[kind] = (refused[kind] ?? 0) + 1;
        if (kind === "licence") {
          // the named exception: Save refuses, the preview only shows figures
          if (saved.status !== 403 || shown.status) wrong.push({ c, kind, shown, saved });
        } else if (saved.status !== shown.status) {
          wrong.push({ c, kind, shown: shown.status, saved: saved.status });
        } else if (!saved.status) {
          const want = await storedAs(id);
          const got = shownAs(shown.value);
          if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push({ c, kind, got, want });
        }
      }
    } finally {
      Object.assign(w.orders, { authGuard }, stubs);
      await w.prisma.tenantFeatureConfig.deleteMany({ where: T });
      await w.prisma.sellingRestriction.deleteMany({ where: T });
      await w.prisma.customerPrice.deleteMany({ where: T });
    }
    process.stdout.write(
      `GUARD seed=${seed} ran=${JSON.stringify(ran)} refused=${JSON.stringify(refused)} wrong=${wrong.length}\n`,
    );
    expect({ seed, wrong: wrong.slice(0, 3) }).toEqual({ seed, wrong: [] });
    for (const k of KINDS) expect([k, ran[k] >= 10]).toEqual([k, true]);
    for (const k of REFUSED) expect([k, refused[k] >= 10]).toEqual([k, true]);
  }, 900_000);

  it("a Case line: kept, and re-counted with its loose pieces", async () => {
    state.promos = [];
    await setPrices(1);
    const p = await w.product("case", 100_000);
    await w.prisma.productUnit.create({
      data: { ...T, productId: p, label: "Case", factorToBase: 12, price: "100.00" },
    });
    for (const count of [3, 4]) {
      const id = await place([products[5]]);
      const [line] = await w.prisma.orderItem.createManyAndReturn({
        data: [
          {
            ...T,
            orderId: id,
            position: 9,
            productId: p,
            unitLabel: "Case",
            unitsPerBox: 12,
            qty: 41,
            boxes: 3,
            pieces: 5,
            unitPrice: 100,
            subtotal: 341.67,
            priceType: "STANDARD",
          } as any,
        ],
      });
      const items = (await linesOf(id)).map((l) => ({
        orderItemId: l.id,
        productId: l.productId!,
        qty: l.id === line.id ? count * 12 + 5 : Number(l.qty),
      }));
      const shown = shownAs(await preview(id, items));
      await save(id, items);
      expect(shown).toEqual(await storedAs(id));
    }
  });

  // W-3183 (the line's price under today's list, as a bulk price on the invoice leaves it), an agreed price above
  // list, and two lines of one product: whatever the save gives, the page was told the same.
  it.each([
    ["under list, saved unchanged (W-3183)", { unitPrice: 35 }, false],
    [
      "agreed above list",
      { unitPrice: 40, priceType: "DISCOUNTED", overrideReason: "agreed" },
      false,
    ],
    ["two lines of one product", {}, true],
  ])("%s: shown = saved", async (_name, data, twice) => {
    state.promos = [];
    await setPrices(3);
    const id = await place([products[4]]);
    const [first] = await linesOf(id);
    await w.prisma.orderItem.update({ where: { id: first.id }, data: data as any });
    if (twice) {
      const { id: _i, createdAt: _c, updatedAt: _u, ...copy } = first as any;
      await w.prisma.orderItem.createManyAndReturn({ data: [{ ...copy, position: 50 }] });
    }
    const items = asItems(await linesOf(id));
    const shown = shownAs(await preview(id, items));
    await save(id, items);
    expect(shown).toEqual(await storedAs(id));
  });

  // W-3068 keeps a per-piece tax by the line's product and DATE, W-3008 sizes a plain line by it: the preview's line must
  // carry the date Save writes. The stored tax is one today's sum would not give, so a wrong date shows.
  const levied = () =>
    w.prisma.orderItem.updateMany({
      where: { ...T, categoryTaxType: "EXCISE_PER_UNIT" },
      data: { categoryTaxAmount: 9.99 },
    });
  const same = async (id: string, items: Line[]) => {
    const shown = shownAs(await preview(id, items));
    await save(id, items);
    expect(shown).toEqual(await storedAs(id));
    return shown;
  };

  it("a held line keeps its stored per-piece tax, shown = saved", async () => {
    state.promos = [];
    await setPrices(1);
    const id = await place([products[1], products[0]]);
    await levied();
    const shown = await same(id, asItems(await linesOf(id)));
    expect(shown.money[2]).toBe(9.99);
  });

  it("a swapped line is a new sale: it does not take the other line's tax, shown = saved", async () => {
    state.promos = [];
    await setPrices(1);
    const id = await place([products[1], products[0]]);
    await levied();
    // a customer swaps by taking a row out and adding another: a row never changes its product
    const items: Line[] = asItems(await linesOf(id)).filter((i) => i.productId !== products[0]);
    items.push({ productId: products[4], qty: 3 });
    const shown = await same(id, items);
    expect(shown.money[2]).toBeGreaterThan(9.99);
  });

  it("singles sold before the product became a pack of 24 stay singles, shown = saved", async () => {
    state.promos = [];
    await setPrices(1);
    const p = await w.product("repack", 100_000);
    const { trackedCategoryId } = await w.prisma.product.findUniqueOrThrow({
      where: { id: products[1] },
    });
    await w.prisma.product.update({ where: { id: p }, data: { trackedCategoryId } });
    const made: any = await w.inTenant(() =>
      w.orders.create({ items: [{ productId: p, qty: 4 }], status: "PENDING" } as any, buyer, {
        skipAutoMerge: true,
      }),
    );
    await w.prisma.$transaction(async (tx) => {
      await recordPackChange(tx, { ...T, productId: p, to: 24 });
      await tx.product.update({ where: { id: p }, data: { unitsPerBox: 24 } });
    });
    await same(made.id, asItems(await linesOf(made.id)));
    await same(made.id, asItems(await linesOf(made.id), 1));
  });

  // only the save's line carry says the old line's 2 are singles: without it 2 + 2 count as 4 packs, one of them free
  it("a line sold before a new pack size earns no deal with packs added beside it", async () => {
    state.promos = [];
    const p = await w.product("carry", 100_000);
    const made: any = await w.inTenant(() =>
      w.orders.create({ items: [{ productId: p, qty: 2 }], status: "PENDING" } as any, buyer, {
        skipAutoMerge: true,
      }),
    );
    await w.prisma.$transaction(async (tx) => {
      await recordPackChange(tx, { ...T, productId: p, to: 24 });
      await tx.product.update({ where: { id: p }, data: { unitsPerBox: 24 } });
    });
    state.promos = DEALS[1]; // buy 2, get 1
    const shown = await same(made.id, [
      ...asItems(await linesOf(made.id)),
      { productId: p, qty: 2 },
    ]);
    expect([shown.money[0], (await linesOf(made.id)).map((l) => l.promoFreeUnits ?? 0)]).toEqual([
      20,
      [0, 0],
    ]);
  });

  // a product the buyer already has passes the visibility check, so only the sellable-line check can refuse it
  it("a held product turned into a family: the preview refuses it as Save does", async () => {
    state.promos = [];
    await setPrices(1);
    const family = await w.product("family", 100);
    await w.prisma.product.update({ where: { id: family }, data: { pricePerUnit: 5 } });
    const id = await place([family]);
    await w.prisma.product.update({ where: { id: family }, data: { kind: "FAMILY" } });
    const items = asItems(await linesOf(id), 1);
    await expect(preview(id, items)).rejects.toThrow(/product family/);
    await expect(save(id, items)).rejects.toThrow(/product family/);
  });

  it("a credited bill: Save alone answers, the preview never shows a refused cut as fine", async () => {
    state.promos = [];
    await setPrices(1);
    const { id }: any = await w.inTenant(() =>
      w.orders.create(
        { items: [{ productId: products[4], qty: 10 }], status: "PENDING" } as any,
        buyer,
        { skipAutoMerge: true },
      ),
    );
    const [l] = await linesOf(id);
    await billCredited(id, l, 6);
    const items = [{ orderItemId: l.id, productId: l.productId!, qty: 10 }];
    // 6 of 10 are credited: a cut to 5 is below that, a cut to 8 is not
    const cut = (qty: number) => [{ ...items[0], qty }];
    expect(await preview(id, cut(5))).toEqual({ estimate: true });
    await expect(save(id, cut(5))).rejects.toMatchObject({
      response: { code: "ORDER_EDIT_BELOW_CREDIT" },
    });
    expect(await preview(id, cut(8))).toEqual({ estimate: true });
    await save(id, cut(8));
    expect((await linesOf(id)).map((x) => Number(x.qty))).toEqual([8]);
  });

  it("a staff shipping fee: the preview's total is the saved one, the fee its own figure", async () => {
    state.promos = [];
    await setPrices(1);
    const id = await place([products[0]]);
    await w.prisma.order.update({ where: { id }, data: { shippingFee: 7.5 } });
    const items = asItems(await linesOf(id), 12);
    const shown: any = await preview(id, items);
    await save(id, items);
    const o = await w.prisma.order.findUniqueOrThrow({ where: { id } });
    expect([shown.shippingFee, shown.total]).toEqual([7.5, Number(o.total)]);
    expect(Number(o.shippingFee)).toBe(7.5);
  });

  // every table of the database: one checksum of its rows (the DB lane is serial, so only this spec writes)
  const hashes = async () => {
    const tables: any[] = await w.prisma.$queryRawUnsafe(
      `select table_name as t from information_schema.tables
        where table_schema = current_schema() and table_type = 'BASE TABLE' order by 1`,
    );
    const rows: any[] = await w.prisma.$queryRawUnsafe(
      tables
        .map(
          ({ t }) =>
            `select '${t}' as t, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from "${t}" x`,
        )
        .join(" union all ") + " order by 1", // an unordered union moves the keys about
    );
    return Object.fromEntries(rows.map((r) => [r.t, r.h]));
  };

  it("the preview cannot write: Postgres refuses a write or a row lock inside its transaction", async () => {
    state.promos = DEALS[1];
    await setPrices(1);
    const id = await place([products[0], products[2]]);
    const items = asItems(await linesOf(id), 12);
    const orders = w.orders as any;
    const before = await hashes();
    try {
      for (const attempt of [
        (tx: any) => tx.order.update({ where: { id }, data: { notes: "written" } }),
        (tx: any) => tx.$queryRaw`select id from "Order" where id = ${id} for update`,
      ]) {
        orders.settleStockForEdit = (tx: any) => attempt(tx);
        await expect(preview(id, items)).rejects.toThrow(/read-only transaction/);
      }
    } finally {
      delete orders.settleStockForEdit;
    }
    expect(await hashes()).toEqual(before);
  });

  it("quantity added at a new tax rate is split by the save: both parts name the row, and add up", async () => {
    state.promos = [];
    await setPrices(1);
    const id = await place([products[2]]);
    const items = asItems(await linesOf(id), 12);
    await w.prisma.trackedCategory.updateMany({
      where: { ...T, name: "levy" },
      data: { rate: 0.07 },
    });
    try {
      const shown: any = await preview(id, items);
      expect(shown.lines.map((l: Line) => l.orderItemId)).toEqual(
        shown.lines.map(() => items[0].orderItemId),
      );
      expect(shown.lines.length).toBe(2);
      await save(id, items);
      expect(shownAs(shown)).toEqual(await storedAs(id));
    } finally {
      await w.prisma.trackedCategory.updateMany({
        where: { ...T, name: "levy" },
        data: { rate: 0.05 },
      });
    }
  });

  it("answers exactly these keys: no cost, price layer, reason or anyone else's deal", async () => {
    const id = await place([products[0]]);
    const out: any = await preview(id, asItems(await linesOf(id), 12));
    expect(Object.keys(out).sort()).toEqual(
      "categoryTax discountAmount estimate lines shippingFee subtotal tax total".split(" "),
    );
    expect(out.lines.map((l: Line) => l.orderItemId)).toEqual((await linesOf(id)).map((l) => l.id)); // the page finds its row by it
    expect(Object.keys(out.lines[0]).sort()).toEqual(
      "boxes orderItemId pieces productId promoFreeUnits qty subtotal unitPrice".split(" "),
    );
  });

  it("who may not save gets no preview: another customer, another business, a closed order", async () => {
    const id = await place([products[0]]);
    const items = asItems(await linesOf(id), 12);
    const user = await w.prisma.user.create({
      data: {
        email: `o-${w.slug}@example.invalid`,
        username: `o-${w.slug}`,
        role: "CUSTOMER",
        ...T,
      },
    });
    await w.prisma.customer.create({
      data: { userId: user.id, businessName: "Other Acme", contactName: "o", ...T },
    });
    await expect(preview(id, items, { ...buyer, sub: user.id })).rejects.toMatchObject({
      status: 403,
    });
    const elsewhere = await buildOrderStockWorld("w3129", "buyer-edit-preview.w3129.db.spec.ts");
    try {
      await expect(
        elsewhere.inTenant(() =>
          previewBuyerEdit(elsewhere.orders, id, { items } as any, {
            ...elsewhere.jwt,
            role: "CUSTOMER" as any,
          }),
        ),
      ).rejects.toMatchObject({ status: 404 });
    } finally {
      await elsewhere.cleanup();
    }
    await w.prisma.order.update({ where: { id }, data: { status: "OUT_FOR_DELIVERY" } });
    await expect(preview(id, items)).rejects.toMatchObject({ status: 403 });
    await w.prisma.order.update({ where: { id }, data: { status: "CANCELLED" } });
    // Save refuses these two in its own words; the preview answers that it has no figures
    await expect(preview(id, items)).resolves.toEqual({ estimate: true });
    await expect(save(id, items)).rejects.toMatchObject({ status: 400 });
    await w.prisma.order.update({ where: { id }, data: { status: "PENDING" } });
    const unknown = [...items, { productId: "00000000-0000-4000-8000-000000000000", qty: 1 }];
    await expect(preview(id, unknown)).resolves.toEqual({ estimate: true });
    await expect(save(id, unknown)).rejects.toThrow(/not found/);
  });
  // the real services, new each call so every cache is cold
  const coldServices = () => {
    const p = w.prisma as any;
    const policies = new PolicyService(p);
    const overrides = new FeatureOverrideService(p);
    const entitlements = new EntitlementsService(p, new PlanCatalogService(p), overrides);
    const featureConfig = new FeatureConfigService(
      p,
      new FeatureConfigStore(p),
      {} as any,
      {} as any,
      entitlements,
      overrides,
    );
    return {
      policies,
      entitlements,
      featureConfig,
      oversellReader: new PolicyOversellReader(policies),
      systemConfig: new SystemConfigService(p, {} as any),
      promotionsService: new PromotionsService(p, featureConfig),
      sellingRestrictions: new SellingRestrictionsService(p, new ProductLabelsService(p)),
    };
  };
  const withReal = async (run: () => Promise<void>) => {
    const stubs = Object.fromEntries(
      Object.keys(coldServices()).map((k) => [k, (w.orders as any)[k]]),
    );
    try {
      await run();
    } finally {
      Object.assign(w.orders, stubs);
    }
  };
  const orderFor = async () => {
    const id = await place([products[0], products[5]]);
    return { id, items: asItems(await linesOf(id), 12) };
  };
  it("a preview needs one connection: it answers with every other one taken, caches cold", async () => {
    state.promos = [];
    await setPrices(1);
    const one = await orderFor();
    const pool = (w.prisma as any).pgPool;
    await withReal(async () => {
      Object.assign(w.orders, coldServices());
      const held = await Promise.all(
        Array.from({ length: (pool.options.max as number) - 1 }, () => pool.connect()),
      );
      try {
        await expect(preview(one.id, one.items)).resolves.toMatchObject({ estimate: false });
      } finally {
        held.forEach((c: any) => c.release());
      }
    });
  }, 60_000);

  // The load measurement (same as master) is evidence, not a test: timing turns red by chance. These never move.
  it("a preview is one READ ONLY transaction, its last statement the commit, 102 at most", async () => {
    state.promos = [];
    await setPrices(1);
    const one = await orderFor();
    const sql = jest.spyOn(require("pg").Client.prototype, "query");
    try {
      await withReal(async () => {
        Object.assign(w.orders, coldServices());
        await preview(one.id, one.items);
      });
      const sent: string[] = sql.mock.calls.map((c: any[]) => c[0]?.text ?? c[0]);
      const readOnly = sent.flatMap((t, i) => (/SET TRANSACTION READ ONLY/.test(t) ? [i] : []));
      process.stdout.write(`STATEMENTS preview=${sent.length}\n`);
      expect(readOnly).toHaveLength(1);
      const ends = sent.slice(readOnly[0]).filter((t) => /^\s*(COMMIT|ROLLBACK)/i.test(t));
      expect(ends).toHaveLength(1);
      expect(sent[sent.length - 1]).toMatch(/^\s*COMMIT/i);
      expect(sent.length).toBeLessThanOrEqual(102); // what one save of this order sends
    } finally {
      sql.mockRestore();
    }
  }, 60_000);
});
