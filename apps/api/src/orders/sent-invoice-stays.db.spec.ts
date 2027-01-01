/* eslint-disable @typescript-eslint/no-explicit-any -- a DB spec over the real services */
/**
 * W-3887: a save that changes only notes leaves a sent invoice sent. The real sale: a business that bills when a
 * carrier order ships marks it shipped, sends the invoice, then unmarks the shipment. The order is Confirmed again with
 * its invoice sent. Every row: that sale, one invoice state, one or two saves through the order route.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/i.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { describeDb } from "../common/testing/db-spec";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { EmailService } from "../email/email.service";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "../invoices/correction/testing/invoice-led-db-harness";
import { lineDiscountWorlds, type World } from "../../test/line-discount-worlds";
import { OrdersController } from "./orders.controller";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Who = "TENANT_ADMIN" | "OPERATOR" | "CUSTOMER";
type Entry = (line: any) => object;
/** One save: what the route is sent, given the order's live lines and the spare product. */
type Save = (lines: any[], spare: string) => Record<string, unknown>;
const items =
  (...entries: Entry[]): Save =>
  (lines) => ({
    items: entries.map((e, i) => ({ id: lines[i].id, action: "UPDATE", ...e(lines[i]) })),
  });

const lineNote = items(() => ({ notes: "ring the bell" }));
const wholeLine = items((l) => ({
  notes: "ring the bell",
  unitPrice: Number(l.unitPrice),
  ...(l.boxes == null ? { qty: Number(l.qty) } : { boxes: l.boxes, pieces: l.pieces }),
}));
const orderNote: Save = () => ({ items: [], orderNotes: "back door" });
const count = (qty: number) => items(() => ({ qty }));
const price = items(() => ({ unitPrice: 45, overrideReason: "agreed" }));
const buyerCount =
  (qty: number): Save =>
  (lines) => ({
    namesLines: true,
    items: [{ orderItemId: lines[0].id, productId: lines[0].productId, qty }],
  });

type State = "draft" | "sent" | "viewed" | "part" | "paid" | "void" | "two sent" | "sent + draft";
type Row = [
  name: string,
  state: State,
  who: Who,
  saves: Save[],
  /** "status total [sent = same sent date]: line note", one per invoice; and whether the save stopped to ask. */
  want: { asked: boolean; invoices: string[]; order: string },
  opt?: { box?: boolean; taxLater?: boolean },
];
const kept = (note = "ring the bell") => [`SENT 200 sent: ${note}`];

const drafted = (total: number, note = "-") => [`DRAFT ${total} unsent: ${note}`];
const quiet = (invoices: string[]) => ({ asked: false, invoices, order: "CONFIRMED 200" });
const moved = (total: number, asked = true, note = "-") => ({
  asked,
  invoices: drafted(total, note),
  order: `PENDING ${total}`,
});

const ROWS: Row[] = [
  // only notes: the sent invoice stays as it is, nobody is asked
  ["sent, a line note, admin", "sent", "TENANT_ADMIN", [lineNote], quiet(kept())],
  ["sent, a line note, operator", "sent", "OPERATOR", [lineNote], quiet(kept())],
  [
    "sent, a line note beside the line's own count and price",
    "sent",
    "OPERATOR",
    [wholeLine],
    quiet(kept()),
  ],
  [
    "sent, the same on a line of boxes and pieces",
    "sent",
    "OPERATOR",
    [wholeLine],
    quiet(kept()),
    { box: true },
  ],
  ["sent, an order note", "sent", "TENANT_ADMIN", [orderNote], quiet(kept("-"))],
  [
    "sent, a line note, then an order note",
    "sent",
    "OPERATOR",
    [lineNote, orderNote],
    quiet(kept()),
  ],
  [
    "sent, a line note, confirmed for an earlier edit",
    "sent",
    "OPERATOR",
    [(lines, spare) => ({ ...lineNote(lines, spare), ackSentRevert: true })],
    quiet(kept()),
  ],
  [
    "sent, a line note after the tax rate changed",
    "sent",
    "OPERATOR",
    [lineNote],
    quiet(kept()),
    { taxLater: true },
  ],
  [
    "sent and opened, a line note",
    "viewed",
    "OPERATOR",
    [lineNote],
    quiet(["VIEWED 200 sent: ring the bell"]),
  ],
  [
    "two sent that bill one line, its note: on the order only",
    "two sent",
    "OPERATOR",
    [lineNote],
    quiet(["SENT 50 sent: -", "SENT 150 sent: -"]),
  ],
  [
    "one sent and one draft that bill one line, its note: on the order only",
    "sent + draft",
    "OPERATOR",
    [lineNote],
    quiet(["SENT 50 sent: -", "DRAFT 150 unsent: -"]),
  ],
  // as before this change
  ["draft, a line note", "draft", "OPERATOR", [lineNote], quiet(drafted(200, "ring the bell"))],
  ["part-paid, a line note", "part", "OPERATOR", [lineNote], quiet(["PARTIAL 200 sent: -"])],
  ["paid, a line note", "paid", "OPERATOR", [lineNote], quiet(["PAID 200 sent: -"])],
  ["void, a line note", "void", "OPERATOR", [lineNote], quiet(["VOID 200 sent: -"])],
  // goods or amounts moved: as before this change
  ["sent, count 4 to 5", "sent", "OPERATOR", [count(5)], moved(250)],
  ["sent, count 4 to 5 and back", "sent", "OPERATOR", [count(5), count(4)], moved(200)],
  ["sent, a new price", "sent", "TENANT_ADMIN", [price], moved(180)],
  [
    "sent, a note beside a new price",
    "sent",
    "TENANT_ADMIN",
    [items(() => ({ notes: "ring the bell", unitPrice: 45, overrideReason: "agreed" }))],
    moved(180, true, "ring the bell"),
  ],
  [
    "sent, the count as it is",
    "sent",
    "OPERATOR",
    [count(4)],
    { asked: true, invoices: drafted(200), order: "CONFIRMED 200" },
  ],
  [
    "sent, a note, then a new count",
    "sent",
    "OPERATOR",
    [lineNote, count(5)],
    moved(250, true, "ring the bell"),
  ],
  [
    "sent, a line added",
    "sent",
    "OPERATOR",
    [(_l, spare) => ({ items: [{ action: "ADD", productId: spare, qty: 1 }] })],
    { asked: true, invoices: ["DRAFT 250 unsent: -,-"], order: "PENDING 250" },
  ],
  [
    "sent, a shipping fee",
    "sent",
    "OPERATOR",
    [() => ({ items: [], shippingFee: 7 })],
    { asked: true, invoices: drafted(207), order: "CONFIRMED 207" },
  ],
  ["sent, the customer's own count 4 to 5", "sent", "CUSTOMER", [buyerCount(5)], moved(250, false)],
  // the customer's save re-creates the lines, so the invoice still follows as a draft
  [
    "sent, the customer sends the list as it is",
    "sent",
    "CUSTOMER",
    [buyerCount(4)],
    { asked: false, invoices: drafted(200), order: "CONFIRMED 200" },
  ],
];

const run = randomUUID().slice(0, 8);

describeDb("W-3887: a save of notes alone leaves the invoices as they are", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let prisma: any;
  let orders: any;
  let invoices: any;
  const ids: string[] = [];
  const taxed = new Set<string>();

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    prisma = h.prisma;
    orders = h.orders;
    invoices = h.invoicesService;
    const ship = {
      getEffectiveMode: async (_t: string, key: string) =>
        key === "fulfilment_model" ? "ship" : "unset",
    };
    orders.featureConfig = ship;
    invoices.featureConfig = ship;
    orders.getTaxRate = async () => (taxed.has(prisma.getTenantId()) ? 0.1 : 0);
  }, 120_000);

  afterAll(async () => {
    await deleteTestTenants(prisma, ids);
    await prisma?.$disconnect();
  }, 120_000);

  /** The sale of the header comment, its invoice(s) in `state`. */
  async function sale(state: State, box = false) {
    const slug = assertTestTenant(
      `qa-w3887-${run}-${ids.length + 1}`,
      "sent-invoice-stays.db.spec",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    ids.push(tenantId);
    const person = async (role: Who) => {
      const username = `${role.toLowerCase()}-${slug}`;
      const email = `${username}@example.invalid`;
      const u = await prisma.user.create({ data: { email, username, role, tenantId } });
      return { sub: u.id, username, role, status: "ACTIVE", tenantId, tenantSlug: slug } as any;
    };
    const who = {
      TENANT_ADMIN: await person("TENANT_ADMIN"),
      OPERATOR: await person("OPERATOR"),
      CUSTOMER: await person("CUSTOMER"),
    };
    const customer = await prisma.customer.create({
      data: { userId: who.CUSTOMER.sub, businessName: "Acme Shop", contactName: "T", tenantId },
    });
    const product = (name: string, more = {}) =>
      prisma.product.create({
        data: { name, unit: "Each", tenantId, pricePerUnit: 50, currentStock: 1000, ...more },
      });
    const soda = await product("Acme Soda", box ? { unitsPerBox: 12, pricePerUnit: 80 } : {});
    const spare = await product("Acme Water");
    const inTenant = (fn: () => any): Promise<any> => h.tenantCtx.run(tenantId, async () => fn());
    const door: any = Object.assign(Object.create(OrdersController.prototype), {
      ordersService: orders,
    });
    const sold = box ? { boxes: 2, pieces: 6 } : { qty: 4 };
    const order = await inTenant(() =>
      orders.create(
        { customerId: customer.id, items: [{ productId: soda.id, ...sold }], fulfillPath: "SHIP" },
        who.TENANT_ADMIN,
        {},
      ),
    );
    const orderId: string = order.id;
    const status = (to: string) =>
      inTenant(() => door.changeStatus(orderId, { status: to, reason: "test" }, who.TENANT_ADMIN));
    const all = () =>
      prisma.invoice.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
    const lines = () =>
      prisma.orderItem.findMany({ where: { orderId }, orderBy: { position: "asc" } });
    await status("CONFIRMED");
    if (state.startsWith("two") || state.includes("+")) {
      const [line] = await lines();
      const part = { items: [{ orderItemId: line.id, qty: 1 }] };
      await inTenant(() => invoices.createPartialFromOrder(orderId, part));
      await inTenant(() =>
        invoices.createPartialFromOrder(orderId, { items: [{ orderItemId: line.id, qty: 3 }] }),
      );
    }
    await status("OUT_FOR_DELIVERY");
    const drafts = (await all()).slice(0, state === "sent + draft" ? 1 : undefined);
    if (state !== "draft") for (const i of drafts) await inTenant(() => invoices.send(i.id));
    await status("CONFIRMED");
    const [first] = await all();
    if (state === "part" || state === "paid")
      await inTenant(() =>
        invoices.recordPayment(
          first.id,
          { amount: state === "part" ? 60 : 200, method: "CASH" },
          { by: TEST_RECORDER },
        ),
      );
    if (state === "void") await inTenant(() => invoices.voidInvoice(first.id, who.TENANT_ADMIN));
    if (state === "viewed")
      await prisma.invoice.update({ where: { id: first.id }, data: { status: "VIEWED" } });
    return { tenantId, who, orderId, spare: spare.id, inTenant, door, all, lines };
  }

  it.each(ROWS)(
    "%s",
    async (_name, state, who, saves, want, opt = {}) => {
      const s = await sale(state, opt.box);
      const before = new Map<string, any>((await s.all()).map((i: any) => [i.id, i]));
      if (opt.taxLater) taxed.add(s.tenantId);
      const mail = h.module.get(EmailService).sendInvoice as unknown as jest.Mock;
      mail.mockClear();
      let asked = false;
      for (const save of saves) {
        const dto = save(await s.lines(), s.spare);
        const go = (more = {}) =>
          s.inTenant(() =>
            s.door.updateOrderItems(s.orderId, structuredClone({ ...dto, ...more }), s.who[who]),
          );
        await go().catch((e: any) => {
          if (e?.response?.code !== "ORDER_EDIT_REVERTS_SENT_INVOICE") throw e;
          asked = true;
          return go({ ackSentRevert: true });
        });
      }
      const after = await s.all();
      const itemsOf = async (invoiceId: string) =>
        (await prisma.invoiceItem.findMany({ where: { invoiceId } })).map(
          (i: any) => i.notes ?? "-",
        );
      const sentAs = (i: any) =>
        !i.sentAt ? "unsent" : +i.sentAt === +before.get(i.id)?.sentAt ? "sent" : "resent";
      const got: string[] = [];
      for (const i of after)
        got.push(`${i.status} ${Number(i.total)} ${sentAs(i)}: ${(await itemsOf(i.id)).join(",")}`);
      const o = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
      if (saves.includes(lineNote)) expect((await s.lines())[0].notes).toBe("ring the bell");
      expect({ asked, invoices: got, order: `${o.status} ${Number(o.total)}` }).toEqual(want);
      expect(mail).not.toHaveBeenCalled();
    },
    90_000,
  );
});

/** W-3647 beside W-3887: the line has a discount of its own, and the business's tax went from 8% to 10% since the sale. */
describeDb("W-3887: a note alone on a line with its own discount", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 120_000);

  const cases = { boxes: 2, pieces: 0, unitsPerBox: 12, unitLabel: "Case" };
  const invoiceOf = async (w: World) => {
    const i = await w.inv();
    const [l] = i.items;
    const money = `${i.status} ${Number(i.total)}, tax ${Number(i.taxAmount)}`;
    return [`${money}, line less ${Number(l.discount)}`, i.sentAt, i.paidAt];
  };

  it.each([
    [
      "a deposit invoice paid in full, two Cases, the note beside the line's count and price",
      { qty: 24, price: 60, less: 20, line: cases, product: { unitsPerBox: 12 } },
      { status: "PAID", depositPercent: 50, paidAt: new Date("2026-12-01T00:00:00Z") },
      { unitLabel: "Case", qty: 2, unitPrice: 60 },
      "PAID 108, tax 8, line less 20",
    ],
    [
      "a sent invoice, confirmed for an earlier edit",
      { qty: 6, price: 20, less: 20 },
      { status: "SENT" },
      {},
      "SENT 108, tax 8, line less 20",
    ],
  ])(
    "%s: money, state and dates stay",
    async (_name, line, invoice: any, beside, want) => {
      const w = await all.world("UNDELIVERED", { lines: [line], taxRate: "8" });
      const where = { tenantId: w.tenantId };
      if ("unitLabel" in beside) {
        const unit = { label: "Case", factorToBase: 12, price: "60.00" };
        await w.p.productUnit.create({ data: { ...where, productId: w.products[0].id, ...unit } });
      }
      const sentAt = new Date("2026-11-30T00:00:00Z");
      await w.p.invoice.updateMany({ where, data: { ...invoice, sentAt } });
      if (invoice.status === "PAID") await w.pay(108);
      await all.taxNow(w.tenantId, "10");
      const before = await invoiceOf(w);
      expect(before[0]).toBe(want);

      const { id, lineItems } = await w.order();
      const door: any = Object.assign(Object.create(OrdersController.prototype), {
        ordersService: all.h.orders,
      });
      const items = [{ id: lineItems[0].id, action: "UPDATE", notes: "ring the bell", ...beside }];
      await w.run(() =>
        door.updateOrderItems(id, { items, ackSentRevert: true }, w.users.TENANT_ADMIN),
      );

      expect(await invoiceOf(w)).toEqual(before);
      const order = await w.order();
      expect([Number(order.total), order.lineItems[0].notes]).toEqual([108, "ring the bell"]);
    },
    120_000,
  );
});
