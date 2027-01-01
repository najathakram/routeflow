/** W-3195, W-2909: an invoice and its order say the same after Adjust prices, real Postgres. */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { prismaQueryable, waitUntilBlocked } from "../common/testing/blocked-wait";
import { describeDb } from "../common/testing/db-spec";
import {
  lineDiscountWorlds,
  type Line,
  type Opt,
  type State,
  type World,
} from "../../test/line-discount-worlds";

const T = 90_000;
/** 10 x 50.00 and 5 x 10.00. */
const LINES: Line[] = [
  { qty: 10, price: 50, less: 0 },
  { qty: 5, price: 10, less: 0 },
];

describeDb("the invoice and its order agree after Adjust prices, real Postgres", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  afterAll(async () => all?.close(), T);

  const at = (state: State, o: Opt = {}) => all.world(state, { lines: LINES, ...o });
  /** Total and discount of the invoice, then of the order. */
  const seen = async (w: World) => {
    const [i, o] = [await w.inv(), await w.order()];
    return [
      `${Number(i.total)} / ${Number(i.discount)}`,
      `${Number(o.total)} / ${Number(o.discountAmount)}`,
    ];
  };
  const both = (figure: string) => [figure, figure];
  /** The order page saved once more with nothing changed, then the invoice page. */
  const plain = async (w: World) => {
    await w.edit(
      Object.fromEntries((await w.order()).lineItems.map((l: any) => [w.nameOf(l), {}])),
    );
    await w.save();
  };
  /** Both saves reach the order's row while it is held, the first one first, and then run on. */
  const together = async (w: World, first: () => Promise<any>, second: () => Promise<any>) => {
    const { id } = await w.order();
    let runs: Promise<any>[] = [];
    await w.p.$transaction(
      async (tx: any) => {
        await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`;
        runs = [first()];
        expect(await waitUntilBlocked(prismaQueryable(w.p))).toHaveLength(1);
        runs.push(second());
        expect(await waitUntilBlocked(prismaQueryable(w.p), { atLeast: 2 })).toHaveLength(2);
      },
      { timeout: 20_000 },
    );
    return Promise.allSettled(runs);
  };

  /** What the order page saves at that moment, and both totals after it: the order first, then the prices first. */
  const MEANWHILE: [State, string, Record<string, any>, string, string][] = [
    ["UNDELIVERED", "5 of B become 4", { B: { qty: 4 } }, "490 / 0", "490 / 0"],
    ["UNDELIVERED", "10 of A become 8", { A: { qty: 8 } }, "410 / 0", "410 / 0"],
    ["UNDELIVERED", "A is taken off", { A: { action: "CANCEL" } }, "50 / 0", "50 / 0"],
    ["UNDELIVERED", "B is taken off", { B: { action: "CANCEL" } }, "450 / 0", "450 / 0"],
    ["UNDELIVERED", "A gets 48.00", { A: { unitPrice: 48 } }, "500 / 0", "530 / 0"],
    ["SENT", "B gets 8.00", { B: { unitPrice: 8 } }, "490 / 0", "490 / 0"],
    ["SENT", "A gets 48.00", { A: { unitPrice: 48 } }, "500 / 0", "530 / 0"],
  ];
  it.each(
    MEANWHILE.flatMap((m) =>
      (["one invoice", "all invoices"] as const).flatMap((scope) =>
        (["order", "prices"] as const).map((first) => [...m, scope, first] as const),
      ),
    ),
  )(
    "%s, %s (%j; %s or %s) while A goes from 50.00 to 45.00 on %s, the %s first: both are saved and agree",
    async (state, _name, change, orderFirst, pricesFirst, scope, first) => {
      const w = await at(state);
      const order = () => w.edit(change);
      const prices = () => w.adjust(45, { bulk: scope === "all invoices" });
      const done = await (first === "order"
        ? together(w, order, prices)
        : together(w, prices, order));
      expect(done.map((d) => (d.status === "rejected" ? String(d.reason) : "saved"))).toEqual([
        "saved",
        "saved",
      ]);
      const want = both(first === "order" ? orderFirst : pricesFirst);
      expect(await seen(w)).toEqual(want);
      await plain(w);
      expect(await seen(w)).toEqual(want);
    },
    T,
  );

  it(
    "a charge line of the invoice alone, and the order saved at that moment: no refusal, 45.00 and the charge stay",
    async () => {
      const w = await at("UNDELIVERED");
      const { id: invoiceId, tenantId } = await w.inv();
      const charge = { description: "Pallet", qty: 1, unitPrice: 5, subtotal: 5 };
      await w.p.invoiceItem.create({ data: { tenantId, invoiceId, ...charge } });
      const order = () => w.edit({ B: { qty: 4 } });
      const done = await together(w, order, () => w.adjust(45));
      expect(done.map((d) => (d.status === "rejected" ? String(d.reason) : "saved"))).toEqual([
        "saved",
        "saved",
      ]);
      expect(await seen(w)).toEqual(["495 / 0", "490 / 0"]); // an order has product lines only, as before
    },
    T,
  );

  it(
    "the order's own 10.00 that an older invoice doesn't show stays on the order",
    async () => {
      const w = await at("SENT", { off: 10 });
      const { id } = await w.inv();
      await w.p.invoice.update({ where: { id }, data: { discount: 0, total: 550 } });
      await w.adjust(45);
      expect((await seen(w))[1]).toMatch(/ \/ 10$/);
    },
    T,
  );

  it.each([
    [45, "DISCOUNTED", 50],
    [55, "MANUAL", 50],
  ])(
    "A 50.00 to %d.00 is labelled as a price typed on the invoice is, on both, and 50.00 again is the list price",
    async (price, priceType, originalPrice) => {
      const w = await at("UNDELIVERED");
      const labels = async () =>
        [(await w.inv()).items, (await w.order()).lineItems].map((rows: any[]) => {
          const a = rows.find((r) => w.nameOf(r) === "A");
          return [Number(a.unitPrice), a.priceType, Number(a.originalPrice ?? 0), !!a.overriddenBy];
        });
      await w.adjust(price);
      const typed = [price, priceType, originalPrice, true];
      expect(await labels()).toEqual([typed, typed]);
      await plain(w);
      expect(await labels()).toEqual([typed, typed]);
      await w.adjust(50);
      expect((await labels()).map((l) => l.slice(0, 2))).toEqual([
        [50, "STANDARD"],
        [50, "STANDARD"],
      ]);
    },
    T,
  );

  it(
    "all invoices, and the second one's order can't be written: the answer says which one was saved, and the next press finishes",
    async () => {
      const w = await at("SENT");
      const source = await w.inv();
      const a = source.items.find((r: any) => w.nameOf(r) === "A");
      const { id: other } = await w.p.invoice.create({
        data: {
          invoiceNumber: `INV-${source.tenantId.slice(0, 8)}`,
          tenantId: source.tenantId,
          customerId: source.customerId,
          status: "SENT",
          subtotal: 100,
          total: 100,
          items: {
            create: [
              {
                tenantId: source.tenantId,
                productId: a.productId,
                description: "A",
                qty: 2,
                unitPrice: 50,
                subtotal: 100,
              },
            ],
          },
        },
      });
      /** Both totals, the order's, and how often each invoice was adjusted. */
      const now = async () => {
        const rows = await w.p.invoice.findMany({
          where: { tenantId: source.tenantId },
          orderBy: { createdAt: "asc" },
        });
        const times = (i: any) => (i.internalNotes ?? "").split("Price adjusted").length - 1;
        return [
          ...rows.map((i: any) => `${Number(i.total)}, ${times(i)}x`),
          `order ${Number((await w.order()).total)}`,
        ];
      };

      const service: any = all.h.invoicesService;
      const write = service.recomputeOrderFromInvoices.bind(service);
      const busy = jest
        .spyOn(service, "recomputeOrderFromInvoices")
        .mockImplementation(async (...args: any[]) => {
          await write(...args);
          throw Object.assign(new Error("Transaction already closed"), { code: "P2028" });
        });
      const err: any = await w.adjust(45, { bulk: true }).catch((e: any) => e);
      busy.mockRestore();
      expect(await now()).toEqual(["550, 0x", "90, 1x", "order 550"]);
      expect(err.getResponse()).toMatchObject({
        code: "PRICE_ADJUSTMENT_PARTIAL",
        applied: [other],
        refused: { invoiceId: source.id, invoiceNumber: source.invoiceNumber },
        skipped: [],
        canRepeat: true,
      });
      expect(JSON.stringify(err.getResponse())).not.toContain("Nothing was saved");

      await w.adjust(45, { bulk: true });
      expect(await now()).toEqual(["500, 1x", "90, 1x", "order 500"]);
    },
    T,
  );
});
