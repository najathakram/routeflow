/**
 * W-3342 (P1, money and stock), real Postgres: a box added on a draft bill counts as ONE box on the order's plain line.
 *
 * A plain order line counts packs; an added box row's `qty` is pieces. The back-sync summed the two raw (6 packs + 24
 * pieces = 30 packs), so the shelf lost 576 pieces more instead of 24 and 30 was stamped as delivered.
 *
 * Sale: shelf 1000, 6 packs of 24 at 24.00, delivered, bill still a draft: shelf 856. Every step runs the real services.
 * `line` below is "qty/delivered" of the product's live order lines.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3342-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("./invoice-pdf.service", () => ({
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
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { ReturnsService } from "../returns/returns.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { buildInvoiceLedHarness } from "./correction/testing/invoice-led-db-harness";
import { preflightOrderSiblings } from "./order-backsync-preflight";
import { UpdateFromOrderService } from "./update-from-order";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-3342: a box added on a draft bill, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const gateway: any = new Proxy(
      {},
      { get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : () => undefined) },
    );
    // the refund and the void write real credit memos
    const credits = new CreditNotesService(
      h.prisma,
      gateway,
      h.module.get(RegulatedLedgerService),
      h.module.get(CommissionEngineService),
      h.module.get(NumberingService),
    );
    (h.module.get(ReturnsService) as any).creditNotes = credits;
    (h.invoicesService as any).creditNotes = credits;
  }, 120_000);

  afterAll(async () => {
    const p = h.prisma as any;
    for (const tenantId of tenants) {
      for (const t of [
        "regulatedSalesLedger",
        "auditLog",
        "stockMovement",
        "creditNoteItem",
        "creditNoteApplication",
        "creditNote",
        "returnItem",
        "return",
        "deliveryMutation",
        "invoicePayment",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "customer",
        "product",
        "user",
      ])
        // eslint-disable-next-line no-await-in-loop
        await p[t]?.deleteMany({ where: { tenantId } }).catch(() => undefined);
      // eslint-disable-next-line no-await-in-loop
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  type Row = Record<string, unknown> & { id?: string; productId?: string | null; qty: number };

  /** The delivered sale with its draft bill. `boxed`: sold as 6 boxes; `second`: 2 boxes more on their own line. */
  async function sale(
    o: { boxed?: boolean; second?: boolean; packAtDelivery?: number; oldLine?: boolean } = {},
  ) {
    const p = h.prisma;
    seq += 1;
    const slug = assertTestTenant(`qa-w3342-${RUN}-${seq}`, "backsync-added-box.db.spec.ts");
    const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    const user = async (tag: string, role: "CUSTOMER" | "TENANT_ADMIN") =>
      (
        await p.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role,
            tenantId,
          },
        })
      ).id;
    const customer = await p.customer.create({
      data: {
        userId: await user("c", "CUSTOMER"),
        businessName: "Acme Retail",
        contactName: "T",
        tenantId,
      },
    });
    const admin = {
      sub: await user("a", "TENANT_ADMIN"),
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as unknown as JwtPayload;
    const product = await p.product.create({
      data: {
        name: `Widget ${slug}`,
        unit: "ea",
        pricePerUnit: 24,
        unitsPerBox: 24,
        currentStock: 1000,
        tenantId,
      },
    });
    const as = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    const boxes = (n: number) => ({ productId: product.id, qty: n * 24, boxes: n, pieces: 0 });
    await as(() =>
      h.orders.createSale(
        {
          customerId: customer.id,
          items: [
            o.boxed ? boxes(6) : { productId: product.id, qty: 6 },
            ...(o.second ? [boxes(2)] : []),
          ],
          deliveredNow: false,
        },
        admin,
      ),
    );
    const order = await p.order.findFirstOrThrow({ where: { tenantId } });
    if (o.oldLine)
      await p.orderItem.updateMany({ where: { tenantId }, data: { unitsPerBox: null } }); // as an older sale stored it
    if (o.packAtDelivery)
      await p.product.update({
        where: { id: product.id },
        data: { unitsPerBox: o.packAtDelivery },
      });
    for (const status of ["CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED"])
      // eslint-disable-next-line no-await-in-loop
      await as(() => h.orders.changeStatus(order.id, { status }, admin));

    const bill = () =>
      p.invoice.findFirstOrThrow({ where: { orderId: order.id }, include: { items: true } });
    const line = await p.orderItem.findFirstOrThrow({
      where: { orderId: order.id, ...(o.second ? { boxes: null } : {}) },
    });
    /** One save of the bill's Edit page: the stored rows as the page sends them, changed by `change`. */
    const save = async (change: (rows: Row[]) => Row[] = (rows) => rows) => {
      const inv = await bill();
      const rows = inv.items.map((it) => ({
        id: it.id,
        productId: it.productId,
        description: it.description,
        qty: Number(it.qty),
        ...(it.boxes == null ? {} : { boxes: it.boxes, pieces: it.pieces ?? 0 }),
        unitPrice: Number(it.unitPrice),
      }));
      await as(() =>
        h.invoicesService.update(
          inv.id,
          { expectedUpdatedAt: inv.updatedAt.toISOString(), items: change(rows) } as any,
          admin,
        ),
      );
    };
    /** An added row: `n` boxes of `pack` and `loose` pieces. */
    const box = (n: number, loose = 0, pack = 24, extra: object = {}): Row => ({
      productId: product.id,
      description: "Widget",
      qty: n * pack + loose,
      boxes: n,
      pieces: loose,
      unitPrice: 24,
      ...extra,
    });
    const plain = (n: number): Row => ({
      productId: product.id,
      description: "Widget",
      qty: n,
      unitPrice: 24,
    });
    const add =
      (...more: Row[]) =>
      (rows: Row[]) => [...rows, ...more];
    const cutTo = (n: number) => (rows: Row[]) =>
      rows.map((r) => (r.boxes == null ? { ...r, qty: n } : r));
    const look = async () => {
      const lines = await p.orderItem.findMany({
        where: { orderId: order.id, status: { not: "CANCELLED" } },
        orderBy: { position: "asc" },
      });
      const inv = await p.invoice.findFirst({ where: { orderId: order.id } });
      return {
        shelf: Number(
          (await p.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock,
        ),
        line: lines.map((l) => `${Number(l.qty)}/${Number(l.deliveredQty)}`).join(" + "),
        total: inv ? Number(inv.total) : null,
      };
    };
    return { tenantId, as, admin, product, order, line, bill, save, box, plain, add, cutTo, look };
  }
  type Sale = Awaited<ReturnType<typeof sale>>;

  /** "ok", or the refusal's status and code (else its message). */
  const answer = (run: Promise<unknown>): Promise<string> =>
    run.then(
      () => "ok",
      (e: any) => {
        const r = e?.getResponse?.() ?? {};
        return `${e?.getStatus?.() ?? "?"} ${r.code ?? r.message ?? e?.message}`;
      },
    );

  it("the sale: 6 packs of 24 left the shelf", async () => {
    const s = await sale();
    expect(await s.look()).toEqual({ shelf: 856, line: "6/6", total: 144 });
  });

  describe("an added box counts as a box", () => {
    it("REG-W3342 1 box takes 24 pieces, and a second save moves nothing", async () => {
      const s = await sale();
      await s.save(s.add(s.box(1)));
      const once = { shelf: 832, line: "7/7", total: 168 };
      expect(await s.look()).toEqual(once); // was shelf 280, line 30
      await s.save();
      expect(await s.look()).toEqual(once);
    });

    it("REG-W3342 1 box, on an older sale whose line holds no pack", async () => {
      const s = await sale({ oldLine: true });
      await s.save(s.add(s.box(1)));
      expect(await s.look()).toEqual({ shelf: 832, line: "7/7", total: 168 });
    });

    it("REG-W3342 2 boxes take 48 pieces", async () => {
      const s = await sale();
      await s.save(s.add(s.box(2)));
      expect(await s.look()).toEqual({ shelf: 808, line: "8/8", total: 192 }); // was -296, line 54
    });

    it("REG-W3342 1 box and 3 pieces take 27 pieces", async () => {
      const s = await sale();
      await s.save(s.add(s.box(1, 3)));
      expect(await s.look()).toEqual({ shelf: 829, line: "7.125/7.125", total: 171 }); // was 208, line 33
    });

    it("REG-W3342 a line cut to 3, then 1 box: the shelf reads as for a plain 1", async () => {
      const [a, b] = [await sale(), await sale()];
      await a.save(a.cutTo(3));
      await a.save(a.add(a.box(1)));
      await b.save(b.cutTo(3));
      await b.save(b.add(b.plain(1)));
      const seen = await a.look();
      expect(seen).toEqual({ shelf: 856, line: "4/6", total: 96 }); // was 352
      expect(seen).toEqual(await b.look());
    });

    it("REG-W3342 the pack made 12 before delivery, cut to 3, then 1 box of 12: the shelf reads as for a plain 1", async () => {
      const [a, b] = [await sale({ packAtDelivery: 12 }), await sale({ packAtDelivery: 12 })];
      await a.save((rows) => a.add(a.box(1, 0, 12))(a.cutTo(3)(rows)));
      await b.save((rows) => b.add(b.plain(1))(b.cutTo(3)(rows)));
      expect((await a.look()).shelf).toBe(856); // was 748
      expect((await b.look()).shelf).toBe(856);
    });
  });

  describe("as before: these bills read the same with and without the fix", () => {
    it("a plain 1 added", async () => {
      const s = await sale();
      await s.save(s.add(s.plain(1)));
      expect(await s.look()).toEqual({ shelf: 832, line: "7/7", total: 168 });
    });

    it("no row added", async () => {
      const s = await sale();
      await s.save();
      expect(await s.look()).toEqual({ shelf: 856, line: "6/6", total: 144 });
    });

    it("a boxed line with a box row added", async () => {
      const s = await sale({ boxed: true });
      await s.save(s.add(s.box(1)));
      expect(await s.look()).toEqual({ shelf: 832, line: "168/168", total: 168 });
    });

    it("a box row LINKED to the line (a changed count would refuse a send that works today)", async () => {
      const s = await sale();
      await s.save(s.add(s.box(1, 0, 24, { orderItemId: s.line.id })));
      expect(await s.look()).toEqual({ shelf: 280, line: "30/30", total: 168 });
      expect(await answer(s.as(async () => h.invoicesService.send((await s.bill()).id)))).toBe(
        "ok",
      );
    });

    it("two order lines of the product", async () => {
      const s = await sale({ second: true });
      await s.save(s.add(s.box(1)));
      expect(await s.look()).toEqual({ shelf: 784, line: "6/6 + 48/48 + 24/24", total: 216 });
    });

    /** A box row written beside the bill's own row, then the back-sync alone. */
    const addRowAndSync = async (s: Sale) => {
      const inv = await s.bill();
      await h.prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: inv.id,
          productId: s.product.id,
          description: "Widget",
          qty: 24,
          boxes: 1,
          pieces: 0,
          unitsPerBox: 24,
          unitPrice: 24,
          subtotal: 24,
        },
      });
      await s.as(() => h.invoicesService.recomputeOrderFromInvoices(s.order.id));
    };

    it("a unit-label line counts its own unit", async () => {
      const s = await sale();
      await h.prisma.orderItem.update({
        where: { id: s.line.id },
        data: { unitLabel: "Each", unitsPerBox: 1 },
      });
      await h.prisma.invoiceItem.updateMany({
        where: { tenantId: s.tenantId },
        data: { unitLabel: "Each", unitsPerBox: 1 },
      });
      await addRowAndSync(s);
      expect((await s.look()).line).toBe("30/30");
    });

    it.each(["DRAFT", "CANCELLED"] as const)("a %s order moves no stock", async (status) => {
      const s = await sale();
      await h.prisma.order.update({ where: { id: s.order.id }, data: { status } });
      await addRowAndSync(s);
      expect((await s.look()).shelf).toBe(856);
    });

    it("the draft guard and the preflight answer as before", async () => {
      const s = await sale();
      await h.prisma.deliveryMutation.deleteMany({ where: { orderId: s.order.id } });
      await h.prisma.deliveryMutation.create({
        data: {
          tenantId: s.tenantId,
          orderId: s.order.id,
          orderItemId: s.line.id,
          productId: s.product.id,
          type: "DELIVERED",
          quantityDelivered: 6,
        },
      });
      expect(await answer(s.save(s.cutTo(3)))).toBe("409 LINE_ALREADY_DELIVERED");
      expect(await answer(s.save((rows) => s.add(s.plain(1))(s.cutTo(3)(rows))))).toBe(
        "409 LINE_ALREADY_DELIVERED",
      );
      // the guard still sums the raw figures (3 + 24), so this save is taken, as it is today
      expect(await answer(s.save((rows) => s.add(s.box(1))(s.cutTo(3)(rows))))).toBe("ok");
      expect((await s.look()).shelf).toBe(856);
      expect(
        await answer(s.as(() => preflightOrderSiblings(h.prisma.forTenant(), s.order.id, null))),
      ).toBe("ok");
    });
  });

  describe("after 1 box was added, nothing is newly refused", () => {
    const giveBack = (named: boolean) => async (s: Sale) => {
      const returns: any = h.module.get(ReturnsService);
      const by = s.admin.sub;
      const item = { productId: s.product.id, qty: 1, restock: true };
      const r: any = await returns.create(
        {
          orderId: s.order.id,
          reason: "EXCESS_ORDER",
          items: [named ? { ...item, orderItemId: s.line.id } : item],
        },
        by,
        "TENANT_ADMIN",
      );
      await returns.approve(r.id);
      await returns.receive(r.id, by, { restock: true });
      await returns.processRefund(r.id, undefined, s.admin);
    };
    const MIXED = "409 RETURN_MIXED_UNIT_PRODUCT"; // today's answer too: the bill holds packs and pieces of one product
    // [step, how, answer, shelf after]: every answer is the one the same step gave before the fix
    const STEPS: Array<[string, (s: Sale) => Promise<unknown>, string, number]> = [
      ["return 1 pack, naming the line", giveBack(true), MIXED, 832],
      ["return 1 pack, naming only the product", giveBack(false), MIXED, 832],
      ["cut the plain line to 5", (s) => s.save(s.cutTo(5)), "ok", 832],
      [
        "cancel the order",
        (s) =>
          h.orders.changeStatus(s.order.id, { status: "CANCELLED", reason: "wrong sale" }, s.admin),
        "400 Cannot transition from DELIVERED to CANCELLED",
        832,
      ],
      [
        "void the bill",
        async (s) => h.invoicesService.voidInvoice((await s.bill()).id, s.admin as any),
        "ok",
        832,
      ],
      [
        "delete the draft",
        async (s) => h.invoicesService.deleteInvoice((await s.bill()).id, s.admin),
        "ok",
        832,
      ],
      [
        "send the bill (update it from the order first)",
        async (s) => h.invoicesService.send((await s.bill()).id),
        "409 ORDER_INVOICES_NEED_REVIEW",
        832,
      ],
    ];

    it.each(STEPS)("%s", async (_name, step, want, shelf) => {
      const s = await sale();
      await s.save(s.add(s.box(1)));
      const said = await answer(s.as(() => step(s)));
      expect({ said, shelf: (await s.look()).shelf }).toEqual({ said: want, shelf });
    });

    it("Update from order bills 7 packs, 168.00", async () => {
      const s = await sale();
      await s.save(s.add(s.box(1)));
      const door = new UpdateFromOrderService(h.prisma, h.invoicesService);
      const inv = await s.bill();
      const first = await s.as(() => door.preview(inv.id));
      const choices = Object.fromEntries(first.rows.map((r: any) => [r.key, "USE_ORDER"])) as any;
      const p = await s.as(() => door.preview(inv.id, choices));
      const said = await answer(
        s.as(() =>
          door.apply(
            inv.id,
            {
              choices,
              expectedUpdatedAt: inv.updatedAt.toISOString(),
              expectedNewTotal: p.newInvoiceTotal!,
              expectedOrderTotal: p.orderTotalAfter!,
            },
            s.admin.sub,
          ),
        ),
      );
      const billed = (await s.bill()).items.map((it) => Number(it.qty));
      expect({ said, billed, ...(await s.look()) }).toEqual({
        said: "ok",
        billed: [7],
        shelf: 832,
        line: "7/7",
        total: 168,
      });
    });
  });
});
