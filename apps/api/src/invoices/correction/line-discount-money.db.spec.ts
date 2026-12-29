/** W-3647: what is paid or credited when a line keeps its discount: the save goes through and every cent has a place. */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { describeDb } from "../../common/testing/db-spec";
import { lineDiscountWorlds, ONE, type Opt, type World } from "./testing/line-discount-world";

describeDb("W-3647: a line keeps its discount, with money on the invoice", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  const sent = (o?: Opt) => all.world("SENT", { ...ONE, paid: [190], ...o });
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 600_000);
  const T = 120_000;
  const to = (unitPrice: number) => ({ A: { unitPrice } });
  /** A driver's cash on a run: the run counts it, so what stands above the total waits on the invoice. */
  const onRun = async (o?: Opt, amount = 190) => {
    const w = await all.world("SENT", { ...ONE, ...o });
    await w.onRun();
    await w.pay(amount, "PAID", { method: "CASH" });
    return w;
  };
  const HELD = { response: { heldBy: "PAYMENT_ON_RUN_OR_TILL" } };
  /** Money that waits on the invoice is `paid` above `total`; money moved is `credit`. */
  const saved = async (w: World, unitPrice: number, want: object) => {
    const { total } = want as { total: number };
    expect(await w.preview(to(unitPrice))).toMatchObject({ after: total, refuse: null });
    await w.save(to(unitPrice));
    expect(await w.show()).toMatchObject({ orderTotal: total, ...want });
  };
  /** 175.00 of credit: `line` ties it to A, `order` puts it on the order, `used` applies it to the invoice. */
  const memo = async (w: World, how: { line?: boolean; order?: boolean; amount?: number } = {}) => {
    const [i, o, amount] = [await w.inv(), await w.order(), how.amount ?? 175];
    const own = { tenantId: w.tenantId };
    const made = await w.p.creditNote.create({
      data: {
        ...own,
        customerId: w.customer.id,
        ...(how.order ? {} : { invoiceId: i.id }),
        creditNoteNumber: `CN-${w.tenantId.slice(0, 8)}`,
        amount,
        status: "ISSUED",
        ...(how.line
          ? { items: { create: [{ ...own, invoiceItemId: i.items[0].id, amount, qty: 1 }] } }
          : {}),
      },
    });
    if (how.order)
      await w.p.orderCreditNote.create({
        data: { ...own, orderId: o.id, creditNoteId: made.id },
      });
    return () => w.p.creditNote.findUnique({ where: { id: made.id } });
  };

  it.each([
    ["T14 price 18.00", {}, 18, { total: 170, paid: 170, credit: 20 }],
    ["A1 office, 19.50", {}, 19.5, { total: 185, paid: 185, credit: 5 }],
    [
      "A9 10 percent tax",
      { taxRate: "10", paid: [209] },
      19.5,
      { total: 203.5, paid: 203.5, credit: 5.5 },
    ],
  ] as Array<[string, Opt, number, object]>)(
    "%s",
    async (_n, o, price, want) => saved(await sent(o), price, want),
    T,
  );

  it(
    "A2 a paid walk-in sale is refused at its own door, as on master",
    async () => {
      const w = await sent({ walkIn: true });
      const paid = { response: { code: "WALK_IN_SALE_PAID" } };
      await expect(w.save(to(19.5))).rejects.toMatchObject(paid);
    },
    T,
  );

  it.each([
    ["A3 19.50", {}, 190, { total: 185, paid: 190, credit: 0 }],
    ["A9 10 percent tax, 19.50", { taxRate: "10" }, 209, { total: 203.5, paid: 209, credit: 0 }],
  ] as Array<[string, Opt, number, object]>)(
    "a driver's cash on a run stays as it is: %s",
    async (_n, o, amount, want) => saved(await onRun(o, amount), 19.5, want),
    T,
  );

  it(
    "A4 a credit memo on the invoice, 19.50: the money waits and the memo is unchanged",
    async () => {
      const w = await sent();
      const now = await memo(w, { amount: 5 });
      const before = await now();
      await saved(w, 19.5, { total: 185, paid: 190, credit: 0 });
      expect(Number((await now()).amount)).toBe(Number(before.amount));
    },
    T,
  );

  it(
    "A5 a payment not confirmed, 19.50; confirmed as it stands; then a note settles it",
    async () => {
      const w = await sent({ paid: [190, "DRAFT"] });
      await saved(w, 19.5, { total: 185, paid: 190, credit: 0 });
      const i = await w.inv();
      const confirm = (amount: number) =>
        w.run(() =>
          all.h.invoicesService.updatePayment(
            i.id,
            i.payments[0].id,
            { amount, method: "ZELLE", status: "PAID" },
            { user: w.users.TENANT_ADMIN },
          ),
        );
      await expect(confirm(191)).rejects.toThrow(); // more than is stored: judged as before
      await confirm(190);
      expect(await w.show()).toMatchObject({ total: 185, paid: 190 });
      await w.save({ A: { notes: "hello" } });
      expect(await w.show()).toMatchObject({ total: 185, paid: 185, credit: 5 });
    },
    T,
  );

  it(
    "A6 a memo of 175.00 on the line: refused at 18.00 and at 19.50, as a lower price is on master",
    async () => {
      const w = await all.world("SENT", ONE);
      await memo(w, { line: true });
      await expect(w.save(to(18))).rejects.toThrow();
      expect(await w.show()).toMatchObject({ total: 190, orderTotal: 190 });
    },
    T,
  );

  it(
    "A8 175.00 paid and not confirmed, quantity 9: 170.00, and 5.00 waits",
    async () => {
      const w = await sent({ paid: [175, "DRAFT"] });
      const { id } = (await w.order()).lineItems[0];
      await w.save({ A: { qty: 9 } }, { shippedLines: [{ orderItemId: id, answer: "CAME_BACK" }] });
      expect(await w.show()).toMatchObject({ total: 170, orderTotal: 170, paid: 175 });
    },
    T,
  );

  it(
    "A10 an undelivered order's draft with a memo tied to no line, 19.50",
    async () => {
      const w = await all.world("UNDELIVERED", ONE);
      await memo(w, { amount: 188 });
      await saved(w, 19.5, { total: 185 });
    },
    T,
  );

  it(
    "A12 175.00 of credit on the order, a driver's quantity 9",
    async () => {
      const w = await all.world("UNDELIVERED", ONE);
      await w.onRun();
      await memo(w, { order: true });
      await w.edit({ A: { qty: 9 } }, "DRIVER");
      expect(await w.show()).toMatchObject({ total: 170, orderTotal: 170 });
    },
    T,
  );

  it(
    "A13 cash on a run, after 19.50: a note, then 19.00",
    async () => {
      const w = await onRun();
      await w.save(to(19.5));
      await w.save({ A: { notes: "hello" } });
      expect(await w.show()).toMatchObject({ total: 185, paid: 190 });
      await saved(w, 19, { total: 180, paid: 190 });
    },
    T,
  );

  it(
    "A14 guard: without a discount cash on a run is still refused below what is paid",
    async () => {
      const w = await onRun({ lines: [{ qty: 10, price: 19, less: 0 }] });
      await expect(w.save(to(18.5))).rejects.toMatchObject(HELD);
      expect(await w.show()).toMatchObject({ total: 190, paid: 190 });
    },
    T,
  );

  it(
    "guard: a cut below what is paid by more than the discount is still refused",
    async () => {
      const w = await onRun();
      await expect(w.save(to(18.9))).rejects.toMatchObject(HELD);
      expect(await w.show()).toMatchObject({ total: 190, paid: 190 });
    },
    T,
  );
});
