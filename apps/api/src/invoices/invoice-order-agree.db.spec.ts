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
import { roundMoney } from "@routeflow/pricing";
import { latestEditRevisionNumber } from "../orders/order-revisions";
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

  /** 8.25 % tax; "SD" is delivered with its invoice still a draft. */
  const taxed = async (state: State | "SD", off: number, switchesOff = true, o: Opt = {}) => {
    const opt = { off, switchesOff, taxRate: "8.25", ...o };
    const w = await at(state === "SD" ? "SENT" : state, opt);
    if (state === "SD")
      await w.p.invoice.update({ where: { id: (await w.inv()).id }, data: { status: "DRAFT" } });
    return w;
  };
  /** What the invoices ask together, then what the order says. */
  const sums = async (w: World) => [
    roundMoney((await totals(w)).reduce((a: number, b: number) => a + b, 0)),
    Number((await w.order()).total),
  ];
  const offB = { B: { action: "CANCEL" } };
  /** The order page saved once more; the page of a draft is closed until the order is delivered. */
  const orderAgain = async (w: World) => {
    const same = (l: any) =>
      l.unitLabel ? { qty: l.boxes, unitLabel: l.unitLabel, productId: l.productId } : {};
    await w.edit(
      Object.fromEntries((await w.order()).lineItems.map((l: any) => [w.nameOf(l), same(l)])),
    );
  };
  const typeDiscount = async (w: World, discount: number) => {
    const { id, updatedAt } = await w.inv();
    const dto = { expectedUpdatedAt: updatedAt.toISOString(), discount };
    return w.run(() => all.h.invoicesService.update(id, dto, w.users.TENANT_ADMIN));
  };

  it.each(["order", "between"] as const)(
    "switches off, 480.00 off, B is taken off while A goes to 45.00, %s first: both are saved, no refusal",
    async (how) => {
      const w = await taxed("UNDELIVERED", 480);
      expect(await atOnce(w, how, offB)).toEqual(["saved", "saved"]);
      expect(await sums(w)).toEqual([21.65, 21.65]); // as on live, B is back
      await plain(w);
      await plain(w);
      await w.adjust(45);
      expect(await sums(w)).toEqual([21.65, 21.65]);
      await w.adjust(60);
      await plain(w);
      expect(await sums(w)).toEqual([184.03, 184.03]);
      await w.adjust(50);
      expect(await sums(w)).toEqual([75.78, 75.78]);
    },
    T,
  );

  it.each(["order", "between"] as const)(
    "switches off, 480.00 off, A and B on two drafts, B is taken off while A goes to 45.00, %s first: both are saved",
    async (how) => {
      const w = await taxed("NO_BILL", 480);
      await part(w, { A: 10 });
      await part(w, { B: 5 });
      expect(await atOnce(w, how, offB)).toEqual(["saved", "saved"]);
      expect(await sums(w)).toEqual([21.66, 21.66]);
      for (let i = 0; i < 2; i++) {
        await orderAgain(w);
        expect(await sums(w)).toEqual([21.65, 21.65]);
      }
    },
    T,
  );

  it.each([
    [300, 530.43],
    [480, 530.46],
  ])(
    "delivered draft, %d.00 off, 10.00 typed on the invoice, then A goes to 45.00: %d on both",
    async (off, total) => {
      const w = await taxed("SD", off);
      await typeDiscount(w, 10);
      await w.adjust(45);
      expect(await sums(w)).toEqual([total, total]);
    },
    T,
  );

  it(
    "delivered draft, 300.00 off, 10.00 typed on the invoice while A goes to 45.00: both are saved and agree",
    async () => {
      const w = await taxed("SD", 300);
      const done = await together(
        w,
        () => typeDiscount(w, 10),
        () => w.adjust(45),
      );
      expect(answers(done)).toEqual(["saved", "saved"]);
      expect(await sums(w)).toEqual([530.43, 530.43]);
    },
    T,
  );

  it.each([
    ["one invoice", false],
    ["all invoices", true],
  ])(
    "switches on, 480.00 off, B is taken off first and A goes to 45.00 on %s: nothing is refused, the answer says A kept its price",
    async (_name, bulk) => {
      const w = await taxed("UNDELIVERED", 480, false);
      const { invoiceNumber } = await w.inv();
      const done = await together(
        w,
        () => w.edit(offB),
        () => w.adjust(45, { bulk }),
      );
      expect(answers(done)).toEqual(["saved", "saved"]);
      expect((done[1] as PromiseFulfilledResult<any>).value.notice).toBe(
        `${invoiceNumber} was changed at the same moment, so its prices stayed the same. Invoice discount ($480.00) cannot exceed subtotal ($450.00).`,
      );
      expect(await sums(w)).toEqual([21.65, 21.65]);
      await orderAgain(w);
      expect(await sums(w)).toEqual([21.65, 21.65]);
      // nobody saved in between: refused, as on live
      await expect(w.adjust(45)).rejects.toThrow("cannot exceed subtotal");
    },
    T,
  );

  it.each(["the order page", "Adjust prices, then a plain order save"])(
    "20.00 off, A on two drafts at 5.00 from %s, then 55.00 on all: the tax is that of the goods, not of the cents before",
    async (door) => {
      const w = await taxed("NO_BILL", 20);
      await part(w, { A: 6 });
      await part(w, { A: 4 });
      await w.edit(offB);
      if (door === "the order page") await w.edit({ A: { unitPrice: 5 } });
      else {
        await w.adjust(5);
        await orderAgain(w);
      }
      await w.adjust(55, { bulk: true });
      const after = await sums(w);
      expect(after[0]).toBe(after[1]);
      // 530.00 at 8.25 %; a cent less where the drafts were at 50.00 again in between
      expect([573.72, 573.73]).toContain(after[0]);
      await orderAgain(w);
      expect(await sums(w)).toEqual(after);
    },
    T,
  );

  /** A draft's rate is read back from cents (5.78 on 70.00): the business's own 8.25 % comes first. */
  it.each<[number, number[], number, number, number, string]>([
    [300, [50, 10], 49, 55, 324.75, "8.25"],
    [480, [50, 10], 49, 55, 129.9, "8.25"],
    [480, [50, 10], 49, 200, 1699.53, "8.25"],
    [0, [1, 0.1], 1.1, 10, 108.79, "8.25"],
    // the business's rate moves before the order page's save: live refuses the first, the second said 27.37 and 27.40
    [300, [50, 10], 49, 55, 328.5, "9.5"],
    [535, [50, 10], 49, 51, 27.38, "9.5"],
  ])(
    "%d.00 off, A on two drafts, goods at %j, A to %d on the order page, then %d on each draft: %d on both, the business then at %s %%",
    async (off, [a, b], first, then, total, newRate) => {
      const lines = [
        { ...LINES[0], price: a },
        { ...LINES[1], price: b },
      ];
      const w = await taxed("NO_BILL", off, true, { lines });
      await part(w, { A: 6 });
      await part(w, { A: 4, B: 5 });
      await all.taxNow(w.tenantId, newRate);
      await w.edit({ A: { unitPrice: first } });
      await w.adjust(then);
      await w.adjust(then, { index: 1 });
      expect(await sums(w)).toEqual([total, total]);
    },
    T,
  );

  /** The order's cents are settled after its drafts took the new price, not before. Live and right: the PR's table. */
  type Bill = Record<string, number>;
  const P37: Bill[] = [{ A: 3 }, { A: 7, B: 5 }];
  const P64: Bill[] = [{ A: 6 }, { A: 4, B: 5 }];
  const P3: Bill[] = [{ A: 3 }, { A: 3, B: 2 }, { A: 4, B: 3 }];
  const noteOnly = async (w: World) => {
    const o = await w.order();
    const dto: any = { items: [{ id: o.lineItems[0].id, notes: "x" }], ackSentRevert: true };
    await w.run(() => all.h.orders.updateOrderItems(o.id, dto, w.users.TENANT_ADMIN));
  };
  const driverSaves = async (w: World) => {
    await w.onRun();
    await w.edit({ A: {} }, "DRIVER");
  };
  const onEach = (line: string, price: number) => async (w: World) => {
    const bills = await w.p.invoice.findMany({
      where: { tenantId: w.tenantId },
      orderBy: { createdAt: "asc" },
      include: { items: true },
    });
    for (const [index, i] of bills.entries())
      if (i.items.some((r: any) => w.nameOf(r) === line)) await w.adjust(price, { index, line });
  };
  it.each<[string, number[], number, string, Bill[], number, (w: World) => Promise<any>, number]>([
    ["B to 300.00", [20, 30], 0, "8.25", P37, 19.98, onEach("B", 300), 1840.04],
    ["B to 100.00", [50, 10], 480, "8.25", P64, 49.99, onEach("B", 100), 562.79],
    ["B to 24.30", [1.37, 2.43], 0, "9.5", P3, 1.36, onEach("B", 24.3), 147.93],
    ["B to 25.80", [0.89, 2.15], 2.55, "7.375", P64, 0.92, onEach("B", 25.8), 145.66],
    ["a staff note", [50, 10], 480, "8.25", P64, 49.99, noteOnly, 75.66],
    ["a driver's unchanged save", [50, 10], 480, "8.25", P64, 49.99, driverSaves, 75.66],
    ["B to 200.00", [50, 10], 480, "8.25", P64, 49.99, onEach("B", 200), 1104.04],
    ["A to 4.00", [1, 1.35], 13.4, "7", P37, 1.02, onEach("A", 4), 35.68],
  ])(
    "a cent or two on the order page, then %s: goods at %j, %d off, %s %%, drafts %j, A to %d",
    async (_then, [a, b], off, taxRate, drafts, first, then, total) => {
      const lines = [
        { ...LINES[0], price: a },
        { ...LINES[1], price: b },
      ];
      const w = await taxed("NO_BILL", off, true, { lines, taxRate });
      for (const d of drafts) await part(w, d);
      await w.edit({ A: { unitPrice: first } });
      await then(w);
      expect(await sums(w)).toEqual([total, total]);
    },
    T,
  );

  /** One rate for the whole order: an open draft without the changed line follows too. */
  const pageB = (price: number) => (w: World) => w.edit({ B: { unitPrice: price } });
  const rateNow = (rate: string) => (w: World) => all.taxNow(w.tenantId, rate);
  type Step = (w: World) => Promise<any>;
  it.each<[string, number[], number, string, Bill[], Step[], number]>([
    ["9.99, A 200.00", [50, 10], 480, "8.25", P64, [pageB(9.99), onEach("A", 200)], 1699.47],
    ["10.01, A 200.00", [50, 10], 480, "8.25", P64, [pageB(10.01), onEach("A", 200)], 1699.58],
    [
      "3.18 after Adjust prices, A 93.24",
      [7.77, 3.19],
      33.33,
      "6.625",
      P64,
      [onEach("A", 31.08), pageB(3.18), onEach("A", 93.24)],
      975.58,
    ],
    [
      "3.18 after the rate moves to 9.5 %, A 77.70",
      [7.77, 3.19],
      33.33,
      "6.625",
      P3,
      [rateNow("9.5"), pageB(3.18), onEach("A", 77.7)],
      831.74,
    ],
  ])(
    "B on the order page, A on every draft: B %s: goods at %j, %d off, %s %%, drafts %j",
    async (_what, [a, b], off, taxRate, drafts, steps, total) => {
      const lines = [
        { ...LINES[0], price: a },
        { ...LINES[1], price: b },
      ];
      const w = await taxed("NO_BILL", off, true, { lines, taxRate });
      for (const d of drafts) await part(w, d);
      for (const step of steps) await step(w);
      expect(await sums(w)).toEqual([total, total]);
    },
    T,
  );

  /**
   * A draft the price change doesn't touch never stops the save for the money on it: at a lower rate it stays as it is.
   * One that was sent before the save never goes up.
   */
  const SHORT: Bill[] = [{ B: 5 }, { A: 6 }]; // 4 A not billed yet
  it.each<
    ["credit memo" | "uncleared check" | "sent invoice", string, Bill[], string, number, number[]]
  >([
    ["credit memo", "7", P64, "B", 9, [324.75, 262.15]],
    ["uncleared check", "7", SHORT, "A", 49, [54.13, 314.58]],
    ["credit memo", "9.5", P64, "B", 9, [328.5, 268.28]],
    ["uncleared check", "9.5", SHORT, "A", 49, [54.75, 321.93]],
    ["sent invoice", "7", P64, "B", 9, [321, 262.15]],
    ["sent invoice", "8.25", P64, "B", 9, [324.75, 265.21]],
    ["sent invoice", "9.5", P64, "B", 9, [324.75, 268.28]],
  ])(
    "a %s for all of the first draft, the business then at %s %%, drafts %j, %s to %d: %j",
    async (held, rate, drafts, line, unitPrice, totals) => {
      const w = await taxed("NO_BILL", 0, true, { taxRate: "8.25" });
      for (const d of drafts) await part(w, d);
      const bills = () =>
        w.p.invoice.findMany({
          where: { tenantId: w.tenantId },
          orderBy: { createdAt: "asc" },
          include: { items: true },
        });
      const [{ id: invoiceId, total: amount, items }] = await bills();
      const on = { tenantId: w.tenantId, invoiceId, amount };
      if (held === "credit memo") {
        const [{ id: invoiceItemId, qty, subtotal }] = items;
        const item = { tenantId: w.tenantId, invoiceItemId, qty, amount: subtotal };
        const memo = { customerId: w.customer.id, creditNoteNumber: "CM-ALL", status: "ISSUED" };
        await w.p.creditNote.create({ data: { ...on, ...memo, items: { create: [item] } } });
      } else if (held === "sent invoice") {
        const data = { status: "SENT", sentAt: new Date() };
        await w.p.invoice.update({ where: { id: invoiceId }, data });
      } else {
        const { id, lineItems } = await w.order();
        const data = { status: "DELIVERED", deliveredAt: new Date() };
        await w.p.order.update({ where: { id }, data });
        for (const l of lineItems)
          await w.p.orderItem.update({
            where: { id: l.id },
            data: { status: "DELIVERED", deliveredQty: l.qty },
          });
        await w.p.invoicePayment.create({ data: { ...on, method: "CHECK", status: "PENDING" } });
      }
      await rateNow(rate)(w);
      for (const save of [{ [line]: { unitPrice } }, { A: {}, B: {} }]) {
        await w.edit(save); // then once more with nothing changed
        expect((await bills()).map((i: any) => Number(i.total))).toEqual(totals);
      }
    },
    T,
  );

  const pack = { line: { pieces: 0, unitsPerBox: 12 }, product: { unitsPerBox: 12 } };
  const UNITS: Record<string, (n: number, price: number) => Line> = {
    loose: (n, price) => ({ qty: n, price, less: 0 }),
    boxed: (n, price) => ({
      qty: 12 * n,
      price,
      less: 0,
      ...pack,
      line: { ...pack.line, boxes: n },
    }),
    case: (n, price) => ({
      ...{ qty: 12 * n, price, less: 0, ...pack },
      line: { ...pack.line, boxes: n, unitLabel: "Case" },
    }),
  };
  const PAGE = Object.keys(UNITS).flatMap((unit) =>
    (["CONFIRMED", "DELIVERED"] as const).flatMap((status) =>
      [ON, OFF].flatMap((off) =>
        (["order", "prices"] as const).map(
          (first) =>
            [
              `${unit}, ${status}, switches ${off ? "off" : "on"}, ${first} first`,
              unit,
              status,
              off,
              first,
            ] as const,
        ),
      ),
    ),
  );
  /** The bodies of the two pages (`buildItemUpdates`, `AdjustPricesPanel`): B gets 8.00 while A goes to 45.00. */
  it.each(PAGE)(
    "what the pages send, %s: the invoice and the order agree",
    async (_name, unit, status, switchesOff, first) => {
      const lines = [UNITS[unit](10, 50), UNITS[unit](5, 10)];
      const state = status === "DELIVERED" ? "SENT" : "UNDELIVERED";
      const w = await at(state, { lines, switchesOff });
      const { tenantId } = w;
      if (state === "SENT")
        await w.p.invoice.updateMany({ where: { tenantId }, data: { status: "DRAFT" } });
      if (unit === "case") {
        const held = { where: { tenantId }, data: { unitLabel: "Case" } };
        await w.p.orderItem.updateMany(held);
        await w.p.invoiceItem.updateMany(held);
        for (const [i, price] of [50, 10].entries())
          await w.p.productUnit.create({
            data: { tenantId, productId: w.products[i].id, label: "Case", factorToBase: 12, price },
          });
      }
      await w.p.order.updateMany({ where: { tenantId }, data: { status } });
      const { id } = await w.order();
      const o = await w.run(() => all.h.orders.findOne(id, w.users.TENANT_ADMIN));
      const b = o.lineItems.find((l: any) => w.nameOf(l) === "B");
      const count = {
        loose: { qty: 5 },
        boxed: { qty: 60, boxes: 5, pieces: 0 },
        case: { qty: 5 },
      }[unit];
      const item = {
        ...{ id: b.id, action: "UPDATE" },
        ...(b.lineEditMode === "CORRECT" ? {} : count), // a line it may correct: a new price names no quantity
        ...(b.unitLabel ? { unitLabel: b.unitLabel, productId: b.productId } : {}),
        unitPrice: 8,
      };
      const opened = async (): Promise<any> => ({
        ...{ items: [item], replaceAll: false },
        expectedRevisionNumber: await latestEditRevisionNumber(w.p, o.id),
      });
      const dto = await opened();
      const order = (body = dto) =>
        w.run(() => all.h.orders.updateOrderItems(o.id, body, w.users.TENANT_ADMIN));
      const prices = () => w.adjust(45);
      if (first === "order")
        expect(answers(await together(w, order, prices))).toEqual(["saved", "saved"]);
      else {
        // the page was open before the prices moved: it asks for a reload, as on live
        const [adjusted, late] = answers(await together(w, prices, order));
        expect([adjusted, ...(await sums(w))]).toEqual(["saved", 500, 500]);
        expect(late).toContain("This order changed since you opened it");
        await order(await opened());
      }
      expect(await sums(w)).toEqual([490, 490]);
      await orderAgain(w);
      expect(await sums(w)).toEqual([490, 490]);
    },
    T,
  );

  /** W-3353: the order save moves a delivered sale's invoice itself. */
  it.each<[string, Opt["paid"], any]>([
    ["sent, B gets 8.00", undefined, { unitPrice: 8 }],
    ["sent and partly paid, B gets 8.00", [100], { unitPrice: 8 }],
    ["sent, 4 of B instead of 5", undefined, { qty: 4, correctDelivered: true }],
  ])(
    "switches off, delivered, %s, the order first: both are kept and both agree",
    async (_name, paid, B) => {
      const w = await at("SENT", { switchesOff: true, paid });
      expect(await atOnce(w, "order", { B })).toEqual(["saved", "saved"]);
      expect(await seen(w)).toEqual(both("490 / 0"));
    },
    T,
  );

  it.each([
    ["490 / 0", "B gets 8.00", { B: { unitPrice: 8 } }],
    ["185 / 0", "3 of A instead of 10", { A: { qty: 3 } }],
  ])(
    "switches off, %s on both: the invoice of an undelivered order is sent, %s, the order first",
    async (figure, _name, change) => {
      const w = await at("UNDELIVERED", { switchesOff: true });
      const data = { status: "SENT" };
      await w.p.invoice.update({ where: { id: (await w.inv()).id }, data });
      expect(await atOnce(w, "order", change)).toEqual(["saved", "saved"]);
      expect(await seen(w)).toEqual(both(figure));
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
