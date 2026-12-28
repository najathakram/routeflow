/**
 * W-3343, real Postgres: 40 pieces leave, the bill is cut to 6, and a return started from that sale brings back more than the
 * bill holds. When what the customer keeps is no more than the bill, the never-billed pieces are certainly in the return, so
 * they come first at 0.00. Before the fix 34 back credited 12.00 and the customer owed 0.00 for goods they kept.
 *
 * Each row: the sale, the steps, and per step `credit/shelf/owes`. R = Record return, C = Create Return through its refund,
 * U = undo the last recorded return, P = the same return asked for as a cash refund (`credit` then reads the cash paid).
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3343-<run>-<n>` tenants approved by `assertTestTenant`.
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

import { roundMoney } from "@routeflow/pricing";
import { randomUUID } from "crypto";
import { EncryptionService } from "../common/encryption.service";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";
import { ReturnsService } from "./returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

interface Sale {
  /** units that left and units left on the bill (boxes when `pack` is set) */
  out?: number;
  cut?: number;
  price?: number;
  tax?: number;
  discount?: number;
  pack?: number;
  /** packs typed as a bare count, so the order line carries no pack of its own */
  bareCount?: boolean;
  /** single pieces ordered beside the packs */
  singles?: number;
  paid?: boolean;
  walkIn?: boolean;
  /** the return is pinned to the sale (Credit memo > For invoice), or names no sale at all */
  names?: "prefer" | "pin" | "none";
  creditPrice?: number;
  /** the refund amount an older screen still shows */
  asked?: number;
  /** units added to the invoice as a second row */
  added?: number;
  offAndBack?: boolean;
  secondBill?: boolean;
  deadBill?: boolean;
  rowNamesNoLine?: boolean;
  writtenOff?: boolean;
  delivered?: number;
  booked?: number;
}

type Row = [title: string, sale: Sale, steps: string];

const RIGHT: Row[] = [
  ["1: 34 back", {}, "R34=0/34/12"],
  ["1, pinned to its invoice", { names: "pin" }, "R34=0/34/12"],
  ["1, already paid", { paid: true }, "R34=0/34/12"],
  ["2: 35 back", {}, "R35=2/35/10"],
  ["2: 37 back", {}, "R37=6/37/6"],
  ["2: 39 back", {}, "R39=10/39/2"],
  ["3: 35 back, 10% tax", { tax: 0.1 }, "R35=2.2/35/11"],
  ["4: 35 back, 3.00 off the line", { discount: 3 }, "R35=1.5/35/7.5"],
  ["5: 35 back at 0.33, 8.25% tax", { price: 0.33, tax: 0.0825 }, "R35=0.36/35/1.78"],
  ["6: bill cut to 30, 31 back", { cut: 30 }, "R31=42/31/18"],
  ["7: packs, 36 back", { pack: 12, out: 5, cut: 2, price: 24 }, "R36=0/36/48"],
  ["7: packs, 37 back", { pack: 12, out: 5, cut: 2, price: 24 }, "R37=2/37/46"],
  ["7: packs, 48 back", { pack: 12, out: 5, cut: 2, price: 24 }, "R48=24/48/24"],
  ["8: 34 back, then 6", {}, "R34=0/34/12 R6=12/6/0"],
  ["9: 34 back, then Create Return for 6", {}, "R34=0/34/12 C6=12/6/0"],
  ["10: 34 back, undo, 34 back", {}, "R34=0/34/12 U0=0/-34/12 R34=0/34/12"],
];

const AS_BEFORE: Row[] = [
  ["1 back", {}, "R1=2/1/10"],
  ["6 back", {}, "R6=12/6/0"],
  ["7 back", {}, "R7=12/7/0"],
  ["33 back", {}, "R33=12/33/0"],
  ["40 back", {}, "R40=12/40/0"],
  ["41 back", {}, "R41=14/41/-2"],
  ["20 then 14", {}, "R20=12/20/0 R14=0/14/0"],
  ["14 then 20", {}, "R14=12/14/0 R20=0/20/0"],
  ["6 then 28", {}, "R6=12/6/0 R28=0/28/0"],
  ["33 then 1", {}, "R33=12/33/0 R1=0/1/0"],
  ["Create Return for 6, then 34", {}, "C6=12/6/0 R34=0/34/0"],
  ["Create Return for 1, then 34", {}, "C1=2/1/10 R34=10/34/0"],
  ["walk-in, 34 for cash", { walkIn: true, paid: true, names: "pin" }, "P34=12/34/0"],
  ["walk-in, 35 for cash", { walkIn: true, paid: true, names: "pin" }, "P35=12/35/0"],
  ["walk-in, 40 for cash", { walkIn: true, paid: true, names: "pin" }, "P40=12/40/0"],
  ["an older screen's refund of 12.00", { paid: true, asked: 12 }, "P34=12/34/0"],
  ["a typed credit price", { creditPrice: 1 }, "R34=6/34/6"],
  ["no sale named", { names: "none" }, "R34=12/34/0"],
  ["bill cut to 20, 20 back", { cut: 20 }, "R20=40/20/0"],
  ["bill cut to 30, 10 back", { cut: 30 }, "R10=20/10/40"],
  ["bill cut to 30, 30 back", { cut: 30 }, "R30=60/30/0"],
  ["a row added to the bill later", { added: 2 }, "R34=16/34/0"],
  ["two bills", { secondBill: true }, "R34=12/34/0"],
  ["the line taken off and put back", { offAndBack: true }, "R34=12/34/0"],
  ["a dead bill beside the live one", { deadBill: true }, "R34=12/34/0"],
  ["the bill row names no line", { rowNamesNoLine: true }, "R34=12/34/0"],
  ["a written-off bill", { writtenOff: true }, "R34=68/34/-56"],
  ["the delivered figure lowered", { delivered: 6 }, "R34=12/34/0"],
  ["stock booked out 39", { booked: 39 }, "R34=12/34/0"],
  ["packs, 35 back", { pack: 12, out: 5, cut: 2, price: 24 }, "R35=48/35/0"],
  [
    "packs with no pack on the order line",
    { pack: 12, bareCount: true, out: 5, cut: 2, price: 24 },
    "R36=72/36/-24",
  ],
  [
    "packs and singles on one sale",
    { pack: 12, bareCount: true, out: 5, cut: 2, price: 24, singles: 24 },
    "R36=72/36/24",
  ],
];

describeDb("W-3343: never-billed goods first when they are certainly in the return", () => {
  let h: any;
  let returns: any;
  let inline: any;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const gateway: any = new Proxy(
      {},
      { get: (_t, key) => (key === "then" ? undefined : () => undefined) },
    );
    const ledger = h.module.get(RegulatedLedgerService);
    const creditNotes = new CreditNotesService(
      h.prisma,
      gateway,
      ledger,
      h.module.get(CommissionEngineService),
      h.module.get(NumberingService),
    );
    returns = h.module.get(ReturnsService);
    returns.creditNotes = creditNotes;
    h.invoicesService.creditNotes = creditNotes;
    const config = new SystemConfigService(
      h.prisma,
      new EncryptionService({ get: () => "" } as any),
    );
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma: h.prisma,
      gateway,
      ledger,
      creditNotes,
      numbering: { reserveNext: async () => `N-W3343-${randomUUID()}` },
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(h.prisma, config),
      idempotency: new IdempotencyService(),
    });
  }, 120_000);

  afterAll(async () => {
    const p = h?.prisma;
    for (const tenantId of tenants) {
      for (const table of [
        p.regulatedSalesLedger,
        p.auditLog,
        p.stockMovement,
        p.invoicePayment,
        p.creditNoteItem,
        p.creditNote,
        p.returnItem,
        p.return,
        p.invoiceItem,
        p.invoice,
        p.orderRevision,
        p.orderItem,
        p.order,
        p.customer,
        p.product,
        p.user,
      ])
        await table.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await p?.$disconnect();
  }, 120_000);

  /** A real sale through the order engine, delivered in full, its invoice then cut to `cut`. */
  async function seed(m: Sale) {
    const p = h.prisma;
    const slug = assertTestTenant(
      `qa-w3343-${RUN}-${tenants.length + 1}`,
      "never-billed-first-w3343.db.spec.ts",
    );
    const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    const as = (fn: () => any) => h.tenantCtx.run(tenantId, fn);
    const user = async (tag: string, role: string) =>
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
        isWalkIn: !!m.walkIn,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
      },
    });
    const admin: any = {
      sub: await user("a", "TENANT_ADMIN"),
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    const { out = 40, cut = 6, price = 2, pack } = m;
    const boxed = !!pack && !m.bareCount;
    const count = (n: number) => (boxed ? { qty: n * pack, boxes: n, pieces: 0 } : { qty: n });
    const product = await p.product.create({
      data: {
        name: `P ${slug}`,
        unit: "ea",
        pricePerUnit: price,
        unitsPerBox: pack ?? null,
        currentStock: 1000,
        tenantId,
      },
    });
    const other = await p.product.create({
      data: { name: `O ${slug}`, unit: "ea", pricePerUnit: 2, currentStock: 1000, tenantId },
    });
    await as(() =>
      h.orders.createSale(
        {
          customerId: customer.id,
          items: [
            { productId: product.id, ...count(out) },
            ...(m.singles
              ? [{ productId: product.id, qty: m.singles, boxes: m.singles / pack!, pieces: 0 }]
              : []),
            { productId: other.id, qty: 5 },
          ],
          deliveredNow: false,
        },
        admin,
      ),
    );
    const order = await p.order.findFirstOrThrow({ where: { tenantId } });
    // an order line sold as a bare count, as older sales stored it: no pack of its own
    const dropLinePack = () =>
      boxed
        ? undefined
        : p.orderItem.updateMany({
            where: { tenantId, productId: product.id, boxes: null },
            data: { unitsPerBox: null },
          });
    await dropLinePack();
    for (const status of ["CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED"])
      await as(() => h.orders.changeStatus(order.id, { status }, admin));

    const bill = () =>
      p.invoice.findFirstOrThrow({ where: { orderId: order.id }, include: { items: true } });
    const mine = (r: any) => r.productId === product.id;
    const put = async (change: (rows: any[]) => any[]) => {
      const inv = await bill();
      const rows = inv.items.map((it: any) => ({
        id: it.id,
        productId: it.productId,
        description: it.description,
        qty: Number(it.qty),
        ...(it.boxes == null ? {} : { boxes: it.boxes, pieces: it.pieces ?? 0 }),
        unitPrice: Number(it.unitPrice),
        taxRate: m.tax ?? 0,
      }));
      await as(() =>
        h.invoicesService.update(
          inv.id,
          { expectedUpdatedAt: inv.updatedAt.toISOString(), items: change(rows) },
          admin,
        ),
      );
    };
    const fresh = (n: number) => ({
      productId: product.id,
      description: "P",
      unitPrice: price,
      taxRate: m.tax ?? 0,
      ...count(n),
    });
    if (m.offAndBack) {
      await put((rows) => rows.filter((r) => !mine(r)));
      await put((rows) => [...rows, fresh(cut)]);
    } else
      await put((rows) => [
        ...rows.map((r) =>
          mine(r) && !(m.singles && r.boxes != null)
            ? { ...r, ...count(cut), ...(m.discount ? { discount: m.discount } : {}) }
            : r,
        ),
        ...(m.added ? [fresh(m.added)] : []),
      ]);

    const inv = await bill();
    const row = inv.items.find(mine);
    const copyOfBill = (qty: number, status: string) => {
      const { id: _id, invoiceId: _invoiceId, ...rest } = row;
      const subtotal = qty * price;
      return p.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `${status}-${slug}`,
          status,
          subtotal,
          total: subtotal,
          items: { create: [{ ...rest, qty, subtotal }] },
        },
      });
    };
    await dropLinePack();
    await p.invoice.update({
      where: { id: inv.id },
      data: { status: m.writtenOff ? "WRITTEN_OFF" : "SENT" },
    });
    if (m.secondBill) {
      const half = { qty: cut / 2, subtotal: (cut / 2) * price };
      await p.invoiceItem.update({ where: { id: row.id }, data: half });
      await p.invoice.update({
        where: { id: inv.id },
        data: {
          subtotal: Number(inv.subtotal) - half.subtotal,
          total: Number(inv.total) - half.subtotal,
        },
      });
      await copyOfBill(half.qty, "SENT");
    }
    if (m.deadBill) await copyOfBill(out, "VOID");
    const lineWhere = { where: { tenantId, productId: product.id } };
    if (m.rowNamesNoLine)
      await p.invoiceItem.updateMany({ ...lineWhere, data: { orderItemId: null } });
    if (m.delivered !== undefined)
      await p.orderItem.updateMany({ ...lineWhere, data: { deliveredQty: m.delivered } });
    if (m.booked !== undefined)
      await p.stockMovement.updateMany({
        where: { ...lineWhere.where, type: "SALE" },
        data: { quantity: -m.booked },
      });
    if (m.paid) {
      const { total } = await bill();
      await p.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: inv.id,
          amount: total,
          method: "CASH",
          status: "PAID",
          paidAt: new Date(),
        },
      });
      await p.invoice.update({ where: { id: inv.id }, data: { status: "PAID" } });
    }
    const line = await p.orderItem.findFirstOrThrow({
      where: { ...lineWhere.where, status: { not: "CANCELLED" } },
      orderBy: { position: "asc" },
    });
    return { tenantId, as, order, product, line, admin, customer };
  }

  async function walk(m: Sale, steps: string): Promise<string> {
    const p = h.prisma;
    const s = await seed(m);
    const { tenantId, as, order, product, admin } = s;
    let cash = 0;
    let last: any;
    const credits = async () =>
      (await p.creditNote.findMany({ where: { tenantId, status: { not: "VOID" } } })).reduce(
        (sum: number, c: any) => sum + Number(c.amount),
        cash,
      );
    const shelf = async () =>
      Number((await p.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock);
    const billed = async () =>
      (
        await p.invoiceItem.findMany({
          where: { tenantId, productId: product.id, invoice: { status: { not: "VOID" } } },
        })
      ).reduce((sum: number, it: any) => sum + Number(it.subtotal), 0) *
      (1 + (m.tax ?? 0));
    const names = m.names ?? "prefer";
    const sale =
      names === "none"
        ? {}
        : names === "pin"
          ? { sourceOrderId: order.id }
          : { preferOrderId: order.id };
    const got: string[] = [];
    for (const step of steps.split(" ").map((x) => x.split("=")[0])) {
      const before = [await credits(), await shelf()];
      const qty = Number(step.slice(1));
      const ask = {
        customerId: s.customer.id,
        items: [
          {
            productId: product.id,
            qty,
            boxes: 0,
            pieces: qty,
            ...(m.creditPrice ? { creditUnitPrice: m.creditPrice, overrideReason: "agreed" } : {}),
          },
        ],
        ...sale,
      };
      const record = (resolution: string) =>
        as(() =>
          inline.capture(
            {
              ...ask,
              orderId: order.id,
              returnKey: randomUUID(),
              resolution,
              reason: "EXCESS_ORDER",
            },
            admin,
          ),
        );
      if (step[0] === "R") {
        // the figure on the screen is the figure that is saved
        const quoted = roundMoney((await as(() => inline.quote(ask, admin))).total);
        last = await record("STORE_CREDIT");
        expect(roundMoney((await credits()) - before[0])).toBe(quoted);
      } else if (step[0] === "P") {
        const expectedAmount = m.asked ?? (await as(() => inline.quote(ask, admin))).total;
        last = await record("REFUND");
        const paid = await as(() =>
          inline.refund(last.id, { tender: "CASH", expectedAmount }, admin),
        );
        cash += Number(paid.refundAmount);
      } else if (step[0] === "U") {
        await as(() => inline.cancel(last.id, admin));
      } else {
        const items = [{ productId: product.id, orderItemId: s.line.id, qty, restock: true }];
        const made = await as(() =>
          returns.create(
            { orderId: order.id, reason: "EXCESS_ORDER", items },
            admin.sub,
            admin.role,
          ),
        );
        await as(() => returns.approve(made.id));
        await as(() => returns.receive(made.id, admin.sub, { restock: true }));
        await as(() => returns.processRefund(made.id, undefined, admin));
      }
      const now = await credits();
      got.push(
        `${step}=${roundMoney(now - before[0])}/${(await shelf()) - before[1]}/${roundMoney((await billed()) - now)}`,
      );
    }
    return got.join(" ");
  }

  it.each(RIGHT)("%s", async (_title, sale, steps) => {
    expect(await walk(sale, steps)).toBe(steps);
  });

  it.each(AS_BEFORE)("as before: %s", async (_title, sale, steps) => {
    expect(await walk(sale, steps)).toBe(steps);
  });
});
