/**
 * W-3068 (real Postgres, throwaway `qa-w3068-*` tenants): the invoice doors of ../orders/tax-sold-size.db.spec.ts. The tax on an
 * invoice and the pieces in the state report follow the pack the line was SOLD in. A number in brackets is master's.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({ NotificationsService: jest.fn() }));

import { describeDb } from "../common/testing/db-spec";
import {
  A,
  A_BOXES,
  B,
  buildSoldPackWorlds,
  type Sold,
  type SoldPackWorld,
} from "../orders/testing/sold-pack-world.db.spec";

type World = SoldPackWorld;
const cents = (n: number) => Math.round(n * 100) / 100;

describeDb("W-3068: the invoice doors", () => {
  let worlds: Awaited<ReturnType<typeof buildSoldPackWorlds>>;
  beforeAll(async () => {
    worlds = await buildSoldPackWorlds("tax-sold-size-invoice.db.spec.ts");
  }, 120_000);
  afterAll(() => worlds?.cleanup(), 120_000);

  const right = (s: Sold, qty: number, price = s.price) => {
    const pieces = qty * (s.from ?? 1);
    const tax = cents(pieces * 0.1);
    return { invTax: tax, invTotal: cents(qty * price + tax), pieces, reported: tax };
  };
  /** Two more saves with nothing changed: no figure and no state report row moves. */
  async function settled(w: World, want: Record<string, unknown>, save = () => w.plainSave()) {
    expect(await w.figures()).toMatchObject(want);
    const before = [await w.figures(), await w.ledgerRows()];
    await save();
    await save();
    expect([await w.figures(), await w.ledgerRows()]).toEqual(before);
  }

  describe.each<[string, Sold]>([
    ["A: a single, now a pack of 24", A],
    ["A counted as boxes", A_BOXES],
    ["B: a standing order's pack of 24, now a single", B],
  ])("%s", (_n, sold) => {
    const up = sold.price + 1;

    it("bulk price [A 8.40, B 37.10]", async () => {
      const w = await worlds.world(sold);
      await w.sent();
      await w.repack();
      await w.bulkPrice(up);
      await settled(w, right(sold, 1, up));
    });

    it("voided and billed again [pieces: A 24, B 1]", async () => {
      const w = await worlds.world(sold);
      await w.sent();
      await w.repack();
      await w.voidAndBillAgain();
      await settled(w, right(sold, 1));
    });

    it("price changed, then voided and billed again", async () => {
      const w = await worlds.world(sold);
      await w.sent();
      await w.repack();
      await w.edit({ unitPrice: up, overrideReason: "x" });
      await w.voidAndBillAgain();
      await settled(w, right(sold, 1, up));
    });

    it.each<[string, any, number]>([
      ["price + 1", { unitPrice: up }, 1],
      ["quantity 2", { qty: 2 }, 2],
    ])("on the invoice, stock switch on: %s", async (_c, change, qty) => {
      const w = await worlds.world(sold, true);
      await w.sent();
      await w.repack();
      await w.editInvoice(change);
      await settled(w, right(sold, qty, change.unitPrice));
    });

    it("on the invoice, paid in full, price + 1: owes 1.00, no payment cut, no credit", async () => {
      const w = await worlds.world(sold, true);
      await w.sent();
      await w.pay();
      await w.repack();
      await w.editInvoice({ unitPrice: up });
      await settled(w, { ...right(sold, 1, up), state: "PARTIAL" });
      const where = { tenantId: w.tenantId };
      const paid = (await w.p.invoicePayment.findMany({ where })).map((x) => Number(x.amount));
      expect(paid).toEqual([right(sold, 1).invTotal]);
      expect(await w.p.advancePayment.count({ where })).toBe(0);
    });

    it("billed in two parts, one before and one after the change", async () => {
      const w = await worlds.world(sold);
      await w.pending(cents(right(sold, 1).invTax * 2), 2);
      await w.billPart(1);
      await w.repack();
      await w.billPart(1);
      const taxes = (await w.invoices()).map((i) => Number(i.items[0].categoryTaxAmount));
      expect(taxes).toEqual([right(sold, 1).invTax, right(sold, 1).invTax]);
    });

    it("Update from order, then sent [pieces: A 48, B 2]", async () => {
      const w = await worlds.world(sold);
      await w.pending(right(sold, 1).invTax);
      await w.bill();
      await w.repack();
      await w.edit({ qty: 2 });
      await w.updateFromOrder();
      await w.deliver();
      await w.send();
      await settled(w, right(sold, 2));
    });

    describe.each([["draft"], ["sent"]])("an invoice with no order, %s", (state) => {
      const saved = (w: World) => () => w.editInvoice({});
      it.each<[string, (w: World) => Promise<unknown>, number, number]>([
        ["price + 1 [B 37.10]", (w) => w.editInvoice({ unitPrice: up }), 1, up],
        ["quantity 2 [B 72.20]", (w) => w.editInvoice({ qty: 2 }), 2, sold.price],
        ["bulk price [A 8.40, B 37.10]", (w) => w.bulkPrice(up), 1, up],
      ])("%s", async (_c, act, qty, price) => {
        const w = await worlds.world(sold);
        await w.invoiceAlone();
        if (state === "sent") await w.send();
        await w.repack();
        await act(w);
        const { invTax, invTotal } = right(sold, qty, price);
        await settled(
          w,
          state === "sent" ? right(sold, qty, price) : { invTax, invTotal },
          saved(w),
        );
      });
    });

    it.each<[string, any, number]>([
      ["price + 1 [A 8.40]", { unitPrice: up }, 1],
      ["quantity 2 [A 14.80]", { qty: 2 }, 2],
    ])("the open new invoice form saved again: %s", async (_c, change, qty) => {
      const w = await worlds.world(sold);
      await w.invoiceAlone();
      await w.repack();
      await w.editInvoice(change, false);
      const { invTax, invTotal } = right(sold, qty, change.unitPrice);
      await settled(w, { invTax, invTotal }, () => w.editInvoice({}, false));
      await w.editInvoice({ qty: 3 }, false);
      expect(await w.figures()).toMatchObject({ invTax: right(sold, 3).invTax });
    });

    it("the same form over an order's draft bill, price + 1 [A 8.40, B 37.10]", async () => {
      const w = await worlds.world(sold);
      await (sold.from ? w.generate() : w.createSale());
      await w.deliver();
      await w.repack();
      await w.editInvoice({ unitPrice: up }, false);
      expect(await w.figures()).toMatchObject(right(sold, 1, up));
      await w.plainSave(); // links the form's row to the order again: one new report row, on master too
      await settled(w, right(sold, 1, up));
    });
  });

  it("an old invoice line with no pack of its own, credited, still saves its order", async () => {
    const w = await worlds.world(B);
    await w.sent();
    const { id } = await w.invoice();
    await w.p.invoiceItem.updateMany({ where: { invoiceId: id }, data: { unitsPerBox: null } });
    await w.memo(3);
    await w.repack();
    await w.plainSave();
    await settled(w, right(B, 1));
  });

  it("percentage: a bulk price and an invoice edit keep master's money", async () => {
    const w = await worlds.world({ ...A, tax: { taxType: "PERCENT_OF_SALE", rate: 0.1 } });
    await w.invoiceAlone();
    await w.send();
    await w.repack();
    await w.bulkPrice(6);
    expect(await w.figures()).toMatchObject({ invTax: 0.6, invTotal: 6.6 });
    await w.editInvoice({ qty: 2 });
    expect(await w.figures()).toMatchObject({ invTax: 1.2, invTotal: 13.2, pieces: 2 });
  });
});
