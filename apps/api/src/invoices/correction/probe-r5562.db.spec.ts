/** R-5562: a line that gave way to the order's discount, then that discount is lowered or removed. Real Postgres. */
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
import * as share from "../line-discount-share";
import { A, lineDiscountWorlds, type World } from "../../../test/line-discount-worlds";

describeDb("W-3647: the order's own discount goes down after a line gave way to it", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 600_000);
  const T = 120_000;

  /** 10 x 20.00 less 10.00, 150.00 off the order, delivered, billed whole on a draft: 40.00. */
  const open = async (led: boolean) => {
    const w = await all.world("NO_BILL", { lines: [A], off: 150 });
    if (!led) all.h.switchOn.delete(w.tenantId);
    await w.p.order.updateMany({ where: { tenantId: w.tenantId }, data: { status: "DELIVERED" } });
    await w.part(10);
    expect((await w.show()).total).toBe(40);
    return w;
  };
  /** What the draft's own page sends: each line's discount as its box shows it, in full. */
  const own = async (w: World, change: any) => {
    const [r] = (await w.inv()).items as any[];
    return { A: { discount: Number(r.lineDiscount ?? r.discount), ...change.A } };
  };
  const seen = async (w: World) => {
    const { total, orderTotal, invoice, order } = await w.show();
    return `${total} order ${orderTotal} | ${invoice.join()} | ${order.join()}`;
  };
  const at = (total: number, price: number, less: number, line: number) =>
    `${total} order ${total} | A 10x${price} less ${less} = ${line} | A 10x${price} = ${line}`;
  /** A save of the draft's own page, and what it leaves. */
  const step = async (w: World, typed: any, header: any) => {
    const change = await own(w, typed);
    await w.save(change, header);
    return seen(w);
  };
  /** The header alone, without any line. */
  const header = async (w: World, discount: number) => {
    const { items: _items, ...dto } = await w.body({}, { discount });
    const { id } = await w.inv();
    await w.run(() => all.h.invoicesService.update(id, dto, w.users.TENANT_ADMIN));
    return seen(w);
  };
  describe.each([true, false])("a delivered draft, invoice edits move stock: %s", (led) => {
    it(
      "price 15.00, then the discount 150.00 removed, then a plain save, then set again",
      async () => {
        const w = await open(led);
        const got = [await step(w, { A: { unitPrice: 15 } }, { discount: 150 })];
        got.push(await step(w, {}, { discount: 0 }));
        got.push(await step(w, {}, { discount: 0 }));
        got.push(await step(w, {}, { discount: 150 }));
        expect(got).toEqual([
          at(0, 15, 0, 150),
          at(140, 15, 10, 140),
          at(140, 15, 10, 140),
          at(0, 15, 0, 150),
        ]);
      },
      T,
    );
    it(
      "price 15.00, then the discount 150.00 lowered to 50.00",
      async () => {
        const w = await open(led);
        await step(w, { A: { unitPrice: 15 } }, { discount: 150 });
        expect(await step(w, {}, { discount: 50 })).toBe(at(90, 15, 10, 140));
      },
      T,
    );
    it.each([
      [0, 140],
      [50, 90],
    ])(
      "price 15.00, then the header alone with the discount at %s",
      async (off, total) => {
        const w = await open(led);
        await step(w, { A: { unitPrice: 15 } }, { discount: 150 });
        expect(await header(w, off)).toBe(at(total, 15, 10, 140));
      },
      T,
    );
    it(
      "the header alone, while another save lands after its lines were read: that save stays",
      async () => {
        const w = await open(led);
        await step(w, { A: { unitPrice: 15 } }, { discount: 150 });
        const read = share.gaveWayLines;
        const spy = jest.spyOn(share, "gaveWayLines").mockImplementationOnce(async (...a) => {
          const lines = await read(...a);
          await step(w, { A: { unitPrice: 17 } }, { discount: 150 });
          return lines;
        });
        const {
          items: _items,
          expectedUpdatedAt: _token,
          ...dto
        } = await w.body({}, { discount: 50 });
        const { id } = await w.inv();
        await w.run(() => all.h.invoicesService.update(id, dto, w.users.TENANT_ADMIN));
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
        expect(await seen(w)).toBe(at(110, 17, 10, 160));
      },
      T,
    );
    it(
      "guard: price 15.00 and the discount removed in one save",
      async () => {
        const w = await open(led);
        expect(await step(w, { A: { unitPrice: 15 } }, { discount: 0 })).toBe(at(140, 15, 10, 140));
      },
      T,
    );
  });
});
