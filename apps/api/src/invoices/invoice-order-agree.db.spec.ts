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
  /** The order page saved once more with nothing changed, then the invoice page (closed while a driver has the order). */
  const plain = async (w: World) => {
    await w.edit(
      Object.fromEntries((await w.order()).lineItems.map((l: any) => [w.nameOf(l), {}])),
    );
    if (!(await w.order()).routeRunId) await w.save();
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

  /** The order save has committed and its draft isn't rebuilt yet; the prices run to their end, then the order goes on. */
  const between = async (w: World, order: () => Promise<any>, prices: () => Promise<any>) => {
    const service: any = all.h.invoicesService;
    const held = (["reconcileOrderDraftInvoice", "resyncOrderInvoicesForEdit"] as const).map(
      (m) => {
        const real = service[m].bind(service);
        return { m, real, spy: jest.spyOn(service, m) };
      },
    );
    let reached!: () => void;
    const there = new Promise<void>((r) => (reached = r));
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    for (const { m, real, spy } of held)
      spy.mockImplementation(async (...args: any[]) => {
        if (!(m === "reconcileOrderDraftInvoice" ? args[1]?.tx : args[2])) {
          reached();
          await gate;
        }
        return real(...args);
      });
    try {
      const first = order();
      await Promise.race([there, first]);
      const second = (await Promise.allSettled([prices()]))[0];
      go();
      return [(await Promise.allSettled([first]))[0], second];
    } finally {
      go();
      for (const { spy } of held) spy.mockRestore();
    }
  };
  const answers = (done: PromiseSettledResult<any>[]) =>
    done.map((d) => (d.status === "rejected" ? String(d.reason) : "saved"));

  /** Product C, 7.00, on the order by the order page: a new line, or in the place of one. */
  const withC = async (w: World, of?: string) => {
    const { tenantId, lineItems, id } = await w.order();
    const data = { name: "C", unit: "ea", pricePerUnit: 7, currentStock: 500, tenantId };
    const c = await w.p.product.create({ data });
    w.products.push(c);
    const line = lineItems.find((l: any) => w.nameOf(l) === of);
    const item = line
      ? { id: line.id, qty: Number(line.qty), substituteProductId: c.id }
      : { productId: c.id, qty: 2 };
    const dto: any = { items: [item], ackSentRevert: true };
    return () => w.run(() => all.h.orders.updateOrderItems(id, dto, w.users.TENANT_ADMIN));
  };
  const edits = (change: Record<string, any>) => async (w: World) => () => w.edit(change);
  const fourOfB = (who: "TENANT_ADMIN" | "DRIVER" | "CUSTOMER") => async (w: World) => {
    if (who === "DRIVER") await w.onRun();
    return () => w.list({ B: 4 }, who);
  };
  const ON = false;
  const OFF = true;
  type Save = (w: World) => Promise<() => Promise<any>>;
  /** What the order page saves at that moment, and both totals after it: the order first, then the prices first. */
  const MEANWHILE: [State, string, Save, string, string, boolean[]][] = [
    ["UNDELIVERED", "5 of B become 4", edits({ B: { qty: 4 } }), "490 / 0", "490 / 0", [ON, OFF]],
    ["UNDELIVERED", "10 of A become 8", edits({ A: { qty: 8 } }), "410 / 0", "410 / 0", [ON, OFF]],
    ["UNDELIVERED", "A is off", edits({ A: { action: "CANCEL" } }), "50 / 0", "50 / 0", [ON, OFF]],
    [
      "UNDELIVERED",
      "B is off",
      edits({ B: { action: "CANCEL" } }),
      "450 / 0",
      "450 / 0",
      [ON, OFF],
    ],
    [
      "UNDELIVERED",
      "A gets 48.00",
      edits({ A: { unitPrice: 48 } }),
      "500 / 0",
      "530 / 0",
      [ON, OFF],
    ],
    ["UNDELIVERED", "B gets 8.00", edits({ B: { unitPrice: 8 } }), "490 / 0", "490 / 0", [ON, OFF]],
    ["UNDELIVERED", "2 of C are added", (w) => withC(w), "514 / 0", "514 / 0", [ON, OFF]],
    ["UNDELIVERED", "A becomes C", (w) => withC(w, "A"), "120 / 0", "120 / 0", [ON, OFF]],
    ["UNDELIVERED", "B becomes C", (w) => withC(w, "B"), "485 / 0", "485 / 0", [ON, OFF]],
    // with the switches on a full list is refused on such an order, as before; staff send the price they saw
    ["UNDELIVERED", "a list from staff", fourOfB("TENANT_ADMIN"), "490 / 0", "540 / 0", [OFF]],
    ["UNDELIVERED", "a list from the driver", fourOfB("DRIVER"), "490 / 0", "490 / 0", [OFF]],
    ["UNDELIVERED", "a list from the customer", fourOfB("CUSTOMER"), "490 / 0", "490 / 0", [OFF]],
    ["SENT", "B gets 8.00", edits({ B: { unitPrice: 8 } }), "490 / 0", "490 / 0", [ON]], // off: see below
    ["SENT", "A gets 48.00", edits({ A: { unitPrice: 48 } }), "500 / 0", "530 / 0", [ON, OFF]],
  ];
  const ROWS = MEANWHILE.flatMap(([state, name, save, orderFirst, pricesFirst, switches]) =>
    switches.flatMap((off) =>
      (["one invoice", "all invoices"] as const).flatMap((scope) =>
        (["order", "prices", ...(off ? ["between" as const] : [])] as const).map(
          (first) =>
            [
              `switches ${off ? "off" : "on"}, ${state}, ${name}, ${scope}, ${first === "between" ? "the prices before the order's invoice follows" : `the ${first} first`}`,
              {
                state,
                save,
                off,
                scope,
                first,
                want: first === "prices" ? pricesFirst : orderFirst,
              },
            ] as const,
        ),
      ),
    ),
  );
  it.each(ROWS)(
    "%s: A goes from 50.00 to 45.00, both are saved and agree",
    async (_name, { state, save, off, scope, first, want }) => {
      const w = await at(state, { switchesOff: off });
      const order = await save(w);
      const prices = () => w.adjust(45, { bulk: scope === "all invoices" });
      const done =
        first === "between"
          ? await between(w, order, prices)
          : await (first === "order" ? together(w, order, prices) : together(w, prices, order));
      expect([...answers(done), ...(await seen(w))]).toEqual(["saved", "saved", ...both(want)]);
      await plain(w);
      expect(await seen(w)).toEqual(both(want));
    },
    T,
  );

  /** The order page and Adjust prices at the same moment, switches off: both answers and both totals. */
  const atOnce = async (w: World, how: "order" | "prices" | "between", change: any) => {
    const order = () => w.edit(change);
    const prices = () => w.adjust(45);
    const done =
      how === "between"
        ? await between(w, order, prices)
        : await (how === "order" ? together(w, order, prices) : together(w, prices, order));
    return answers(done);
  };
  const WHEN = ["order", "prices", "between"] as const;
  const totals = async (w: World) =>
    (await w.p.invoice.findMany({ where: { tenantId: w.tenantId } }))
      .map((i: any) => Number(i.total))
      .sort((a: number, b: number) => b - a);
  const part = async (w: World, what: Record<string, number>) => {
    const o = await w.order();
    const items = Object.entries(what).map(([name, qty]) => ({
      orderItemId: o.lineItems.find((l: any) => w.nameOf(l) === name).id,
      qty,
    }));
    await w.run(() => all.h.invoicesService.createPartialFromOrder(o.id, { items }));
  };

  it.each(WHEN)(
    "switches off, A on one draft and B on another, %s first: both are saved",
    async (how) => {
      const w = await at("NO_BILL", { switchesOff: true });
      await part(w, { A: 10 });
      await part(w, { B: 5 });
      expect(await atOnce(w, how, { B: { qty: 6 } })).toEqual(["saved", "saved"]);
      expect(await totals(w)).toEqual([450, 60]);
      expect(Number((await w.order()).total)).toBe(510);
    },
    T,
  );

  it.each(WHEN)(
    "switches off, 10 of A on two drafts, B gets 8.00, %s first: the drafts and the order agree",
    async (how) => {
      const w = await at("NO_BILL", { switchesOff: true });
      await part(w, { A: 6 });
      await part(w, { A: 4, B: 5 });
      expect(await atOnce(w, how, { B: { unitPrice: 8 } })).toEqual(["saved", "saved"]);
      const [a, b] = await totals(w);
      expect([a + b, Number((await w.order()).total)]).toEqual([510, 510]); // 6 at 45.00, 4 at 50.00, 5 at 8.00
    },
    T,
  );

  it(
    "switches off, a draft for 6 of 10 and no order save waiting: Adjust prices leaves it at 6",
    async () => {
      const w = await at("NO_BILL", { switchesOff: true });
      await part(w, { A: 6 });
      await w.adjust(45);
      expect(await totals(w)).toEqual([270]);
    },
    T,
  );

  it.each(WHEN)(
    "switches off, delivered and the invoice still a draft, %s first: both are saved",
    async (how) => {
      const w = await at("SENT", { switchesOff: true });
      await w.p.invoice.update({ where: { id: (await w.inv()).id }, data: { status: "DRAFT" } });
      expect(await atOnce(w, how, { B: { unitPrice: 8 } })).toEqual(["saved", "saved"]);
      expect(await seen(w)).toEqual(both("490 / 0"));
    },
    T,
  );

  it.each(WHEN)(
    "switches off, a credit memo on B, B grows, %s first: both are saved",
    async (how) => {
      const w = await at("UNDELIVERED", { switchesOff: true });
      const invoice = await w.inv();
      const b = invoice.items.find((r: any) => w.nameOf(r) === "B");
      const data = { tenantId: w.tenantId, customerId: w.customer.id, invoiceId: invoice.id };
      await w.p.creditNote.create({
        data: {
          ...data,
          creditNoteNumber: `CM-${w.tenantId.slice(0, 8)}`,
          amount: 10,
          status: "ISSUED",
          items: { create: [{ tenantId: w.tenantId, invoiceItemId: b.id, qty: 1, amount: 10 }] },
        },
      });
      expect(await atOnce(w, how, { B: { qty: 6 } })).toEqual(["saved", "saved"]);
      expect(await seen(w)).toEqual(both("510 / 0"));
      const memo = await w.p.creditNoteItem.findFirst({ where: { tenantId: w.tenantId } });
      const now = (await w.inv()).items.find((r: any) => w.nameOf(r) === "B");
      expect(memo.invoiceItemId).toBe(now.id);
    },
    T,
  );

  // As on master, and open with the lead: Adjust prices never brings an issued invoice in step, so a price the order
  // page saved in that moment goes when the order is written back from it.
  it.each<[string, Opt["paid"]]>([
    ["sent", undefined],
    ["sent and partly paid", [100]],
  ])(
    "switches off, %s, B gets 8.00, the order first: the order's 8.00 is lost, 45.00 stays and both agree",
    async (_name, paid) => {
      const w = await at("SENT", { switchesOff: true, paid });
      expect(await atOnce(w, "order", { B: { unitPrice: 8 } })).toEqual(["saved", "saved"]);
      expect(await seen(w)).toEqual(both("500 / 0"));
    },
    T,
  );

  it.each([
    ["on", false],
    ["off", true],
  ])(
    "switches %s, a charge line of the invoice alone, and the order saved at that moment: no refusal, 45.00 and the charge stay",
    async (_name, switchesOff) => {
      const w = await at("UNDELIVERED", { switchesOff });
      const { id: invoiceId, tenantId } = await w.inv();
      const charge = { description: "Pallet", qty: 1, unitPrice: 5, subtotal: 5 };
      await w.p.invoiceItem.create({ data: { tenantId, invoiceId, ...charge } });
      const order = () => w.edit({ B: { qty: 4 } });
      const done = await together(w, order, () => w.adjust(45));
      expect(answers(done)).toEqual(["saved", "saved"]);
      expect(await seen(w)).toEqual(["495 / 0", "490 / 0"]); // an order has product lines only, as before
    },
    T,
  );

  it.each(WHEN)(
    "W-3453: switches off, 480.00 off, B is taken off and A goes to 45.00, %s first: both are saved, 0.00, and it comes back",
    async (how) => {
      const w = await at("UNDELIVERED", { switchesOff: true, off: 480, taxRate: "8.25" });
      expect(await atOnce(w, how, { B: { action: "CANCEL" } })).toEqual(["saved", "saved"]);
      const names = async () =>
        [(await w.inv()).items, (await w.order()).lineItems].map((rows: any[]) =>
          rows.map(w.nameOf).join(),
        );
      for (const again of [async () => undefined, () => plain(w)]) {
        await again();
        expect(await seen(w)).toEqual(["0 / 450", "0 / 480"]);
        expect(await names()).toEqual(["A", "A"]);
      }
      await w.adjust(50);
      expect(await seen(w)).toEqual(both("21.65 / 480"));
      await plain(w);
      expect(await seen(w)).toEqual(both("21.65 / 480"));
    },
    T,
  );

  it.each(WHEN)(
    "W-3453: switches off, 8.25 %, an older draft shows 5.00 of the order's 20.00, 4 of B, %s first: the tax is right",
    async (how) => {
      const w = await at("UNDELIVERED", { switchesOff: true, off: 20, taxRate: "8.25" });
      const { id } = await w.inv();
      const data = { discount: 5, taxAmount: 44.96, total: 589.96 };
      await w.p.invoice.update({ where: { id }, data });
      expect(await atOnce(w, how, { B: { qty: 4 } })).toEqual(["saved", "saved"]);
      // after the prices the order's tax is read back from it as a rate, cents off, as before
      expect((await seen(w))[0]).toBe(how === "prices" ? "525.02 / 5" : "525.01 / 5");
      // and a plain save moves 525.01 by that cent, once, as before (525.01, then 525.02, without this change too)
      for (let n = 0; n < 2; n++) {
        await plain(w);
        expect((await seen(w))[0]).toBe("525.02 / 5");
      }
      await w.adjust(50); // read back as a rate too, cents off
      const [now, order] = (await seen(w)).map((s) => s.split(" / "));
      expect(now[0]).toBe(order[0]);
      expect(Math.abs(Number(now[0]) - 579.14)).toBeLessThan(0.015);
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
    "A 50.00 to %d.00 is labelled and timed as a price typed on the invoice is, on both, and 50.00 again is the list price",
    async (price, priceType, originalPrice) => {
      const w = await at("UNDELIVERED");
      const labels = async () =>
        [(await w.inv()).items, (await w.order()).lineItems].map((rows: any[]) => {
          const a = rows.find((r) => w.nameOf(r) === "A");
          return [Number(a.unitPrice), a.priceType, Number(a.originalPrice ?? 0), !!a.overriddenBy];
        });
      /** W-3965: when the price of A was chosen, on the invoice and on the order. */
      const times = async () =>
        [(await w.inv()).items, (await w.order()).lineItems].map((rows: any[]) =>
          Number(rows.find((r) => w.nameOf(r) === "A").pricedAt),
        );
      const before = Date.now();
      await w.adjust(price);
      const typed = [price, priceType, originalPrice, true];
      expect(await labels()).toEqual([typed, typed]);
      const chosen = await times();
      expect(chosen[0]).toBeGreaterThanOrEqual(before);
      expect(chosen[1]).toBe(chosen[0]);
      await plain(w);
      expect(await labels()).toEqual([typed, typed]);
      expect(await times()).toEqual(chosen);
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
