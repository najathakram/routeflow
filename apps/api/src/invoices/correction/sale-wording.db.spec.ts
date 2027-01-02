/** W-3164: the text of a line on a sent sale's invoice, real Postgres. */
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
import { latestEditRevisionNumber } from "../../orders/order-revisions";
import {
  lineDiscountWorlds,
  type Line,
  type Opt,
  type World,
} from "../../../test/line-discount-worlds";

const T = 90_000;
const TEXT = "Acme crate, blue label";
const LINES: Line[] = [
  { qty: 5, price: 10, less: 0 },
  { qty: 5, price: 10, less: 0 },
];
const n = (v: unknown) => Number(v ?? 0);

describeDb("W-3164: the wording of a line on a sent sale, real Postgres", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  afterAll(async () => all?.close(), T);

  /** 50.00 + 50.00 at 8 %, paid 108.00; afterwards the business charges 10 %. */
  const sold = async (o: Opt = {}, now = "10") => {
    const w = await all.world("SENT", { lines: LINES, taxRate: "8", ...o });
    await all.taxNow(w.tenantId, now);
    return w;
  };
  const paidUp = async (w: World) => {
    const { id, total } = await w.inv();
    await w.pay(n(total));
    const paid = { status: "PAID", paidAt: new Date("2026-12-01T10:00:00Z") };
    await w.p.invoice.update({ where: { id }, data: paid });
  };
  const textOf = async (w: World, name = "A") =>
    (await w.inv()).items.find((r: any) => w.nameOf(r) === name).description;
  /** Everything a change of words must leave alone. */
  const rest = async (w: World) => {
    const where = { tenantId: w.tenantId };
    const [i, o] = [await w.inv(), await w.order()];
    return {
      invoice: [n(i.total), n(i.taxAmount), i.status, i.paidAt],
      rows: i.items.map((r: any) => [r.id, n(r.qty), n(r.subtotal), n(r.taxRate)]).sort(),
      order: [n(o.total), n(o.tax), o.status],
      lines: o.lineItems.map((l: any) => [l.id, n(l.qty), n(l.subtotal), l.name]).sort(),
      stock: await w.p.stockMovement.count({ where }),
      ledger: await w.p.regulatedSalesLedger.findMany({ where, orderBy: { id: "asc" } }),
      credit: await w.p.advancePayment.count({ where }),
    };
  };
  const history = async (w: World) =>
    w.p.auditLog.findMany({
      where: { entityId: (await w.inv()).id, action: "invoice.revised" },
      orderBy: { createdAt: "desc" },
    });
  const revision = async (w: World) => latestEditRevisionNumber(w.p, (await w.order()).id);
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => "saved",
      (e: any) => `${e.status} ${e.response?.code}`,
    );
  const words = (description = TEXT) => ({ A: { description } });
  /** A charge of 10.00 added on the invoice. */
  const withCharge = async (w: World) => {
    const { items } = (await w.body()) as any;
    const charge = { description: "Delivery", qty: 1, unitPrice: 10 };
    await w.save({}, { items: [...items, charge] });
  };
  const chargeNames = async (w: World) => [
    (await w.inv()).items.find((r: any) => !r.productId)?.description,
    (await w.order()).lineItems.find((l: any) => !l.productId)?.name,
  ];

  it(
    "text alone on a paid 108.00, the business now at 10 %: only the text changes; the same save again writes nothing",
    async () => {
      const w = await sold();
      await paidUp(w);
      const [was, held, past] = [await rest(w), await revision(w), (await history(w)).length];
      expect(was.invoice.slice(0, 3)).toEqual([108, 8, "PAID"]);
      expect(await w.preview(words())).toEqual({ after: 108, refuse: null });
      expect(await textOf(w)).toBe("A");
      await w.save(words());
      expect(await textOf(w)).toBe(TEXT);
      expect(await textOf(w, "B")).toBe("B");
      expect(await rest(w)).toEqual(was);
      expect(await revision(w)).toBe(held);
      const rows = await history(w);
      expect(rows).toHaveLength(past + 1);
      expect(JSON.stringify(rows[0].meta)).toContain(TEXT);
      const { updatedAt } = await w.inv();
      await w.save(words());
      expect((await w.inv()).updatedAt).toEqual(updatedAt);
      expect(await history(w)).toHaveLength(past + 1);
    },
    T,
  );

  it(
    "text and a due date: both saved, 108.00",
    async () => {
      const w = await sold();
      await w.save(words(), { dueDate: "2027-05-01" });
      const i = await w.inv();
      expect([await textOf(w), i.dueDate.toISOString().slice(0, 10), n(i.total)]).toEqual([
        TEXT,
        "2027-05-01",
        108,
      ]);
    },
    T,
  );

  it(
    "text beside a price: 118.80 and the text, as previewed; a later count on the order page keeps it",
    async () => {
      const w = await sold({}, "8");
      const change = { A: { description: TEXT, unitPrice: 12 } };
      expect(await w.preview(change)).toEqual({ after: 118.8, refuse: null });
      expect(await textOf(w)).toBe("A");
      await w.save(change);
      expect([await textOf(w), n((await w.inv()).total), n((await w.order()).total)]).toEqual([
        TEXT,
        118.8,
        118.8,
      ]);
      const [{ meta }] = await history(w);
      const line = (side: any) => side.lines.map((l: any) => l.description);
      expect([line(meta.before), line(meta.after)]).toEqual([
        expect.arrayContaining(["A"]),
        expect.arrayContaining([TEXT]),
      ]);
      await w.edit({ A: { qty: 6, correctDelivered: true } });
      expect([await textOf(w), n((await w.inv()).total)]).toEqual([TEXT, 131.76]);
      expect((await w.order()).lineItems.every((l: any) => l.name === null)).toBe(true);
    },
    T,
  );

  it(
    "a charge renamed alone, then beside its price: the invoice and the order, and a later order save keeps it",
    async () => {
      const w = await sold({}, "8");
      await withCharge(w);
      const [was, held] = [await rest(w), await revision(w)];
      await w.save({ new: { description: "Delivery to dock 4" } });
      expect(await chargeNames(w)).toEqual(["Delivery to dock 4", "Delivery to dock 4"]);
      const now = await rest(w);
      expect([now.invoice, now.order, now.rows]).toEqual([was.invoice, was.order, was.rows]);
      expect(await revision(w)).toBe(held! + 1); // an open order editor goes stale
      await w.save({ new: { description: "Delivery, two stops", unitPrice: 20 } });
      expect(await chargeNames(w)).toEqual(["Delivery, two stops", "Delivery, two stops"]);
      expect(n((await w.inv()).total)).toBe(129.6);
      // another line's price, and the charge's name alone beside it
      await w.save({ A: { unitPrice: 12 }, new: { description: "Delivery, three stops" } });
      expect(await chargeNames(w)).toEqual(["Delivery, three stops", "Delivery, three stops"]);
      expect(n((await w.inv()).total)).toBe(140.4);
      await w.edit({ A: { qty: 6, correctDelivered: true } });
      expect(await chargeNames(w)).toEqual(["Delivery, three stops", "Delivery, three stops"]);
    },
    T,
  );

  it(
    "a split sale: the text on this invoice only, alone and beside a price",
    async () => {
      const w = await sold({}, "8");
      const [, other] = await w.split(0.08);
      const sibling = () =>
        w.p.invoice.findUniqueOrThrow({ where: { id: other }, include: { items: true } });
      await w.save(words());
      expect([await textOf(w), (await sibling()).items[0].description]).toEqual([TEXT, "B"]);
      await w.save({ A: { description: "Acme crate, red", unitPrice: 12 } });
      expect([await textOf(w), (await sibling()).items[0].description]).toEqual([
        "Acme crate, red",
        "B",
      ]);
    },
    T,
  );

  it(
    "a sale billed in part: text alone is saved, with a price it is 409 as before",
    async () => {
      const w = await all.world("NO_BILL", { lines: LINES, taxRate: "8" });
      await w.p.order.updateMany({
        where: { tenantId: w.tenantId },
        data: { status: "DELIVERED" },
      });
      await w.part(2);
      await w.p.invoice.update({ where: { id: (await w.inv()).id }, data: { status: "SENT" } });
      const was = await rest(w);
      await w.save(words());
      expect(await textOf(w)).toBe(TEXT);
      expect(await rest(w)).toEqual(was);
      const both = { A: { description: "Acme crate, red", unitPrice: 12 } };
      expect(await refusal(w.save(both))).toBe("409 INVOICE_EDIT_REFUSED");
      expect([await textOf(w), await rest(w)]).toEqual([TEXT, was]);
    },
    T,
  );

  it(
    "a regulated line in a filed month: text alone is saved, the ledger rows stay the same",
    async () => {
      const w = await sold();
      const { tenantId } = w;
      const excise = { tenantId, name: "Excise", taxType: "EXCISE_PER_UNIT", rate: 0 };
      const { id: trackedCategoryId } = await w.p.trackedCategory.create({ data: excise as any });
      const [o, i] = [await w.order(), await w.inv()];
      const own = { tenantId, trackedCategoryId };
      const goods = { qty: 5, unitBasisQty: 5, netSales: 50, categoryTax: 0 };
      const of = { orderId: o.id, orderItemId: o.lineItems[0].id, invoiceId: i.id };
      const soldAt = new Date("2026-09-10T00:00:00Z");
      const month = { entryType: "SALE", soldAt, periodBucket: "2026-09" };
      await w.p.regulatedSalesLedger.create({ data: { ...own, ...goods, ...of, ...month } as any });
      const filing = {
        ...{ periodKey: "2026-09", reportTemplate: "GENERIC", cadence: "MONTHLY", rows: [] },
        ...{ csvKey: "k.csv", status: "LOCKED", totalCategoryTax: 0 },
        periodStart: new Date("2026-09-01T00:00:00Z"),
        periodEnd: new Date("2026-10-01T00:00:00Z"),
        generatedAt: new Date("2026-10-02T00:00:00Z"),
        lockedAt: new Date("2026-10-03T00:00:00Z"),
      };
      await w.p.regulatedFiling.create({ data: { ...own, ...filing } as any });
      const was = await rest(w);
      expect(was.ledger).toHaveLength(1);
      await w.save(words());
      expect(await textOf(w)).toBe(TEXT);
      expect(await rest(w)).toEqual(was);
    },
    T,
  );

  it(
    "an exempt customer: 100.00 stays 100.00",
    async () => {
      const w = await sold({ taxRate: undefined });
      await w.p.customer.update({ where: { id: w.customer.id }, data: { isTaxExempt: true } });
      await w.save(words());
      expect([await textOf(w), n((await w.inv()).total)]).toEqual([TEXT, 100]);
    },
    T,
  );

  it.each([
    ["sold by the Case", { unitLabel: "Case", boxes: 5, unitsPerBox: 1 }, {}],
    ["with a discount of 5.00", {}, { less: 5 }],
  ])(
    "a line %s takes new words",
    async (_what, row, line) => {
      const w = await sold({ lines: [{ ...LINES[0], ...line }, LINES[1]] });
      const { items } = await w.inv();
      const { id, orderItemId } = items.find((r: any) => w.nameOf(r) === "A");
      await w.p.invoiceItem.update({ where: { id }, data: row });
      await w.p.orderItem.update({ where: { id: orderItemId }, data: row });
      const was = await rest(w);
      await w.save(words());
      expect(await textOf(w)).toBe(TEXT);
      expect(await rest(w)).toEqual(was);
    },
    T,
  );

  it(
    "refused as before: no text, words that make goods the returned-check fee, and an old token",
    async () => {
      const w = await sold();
      const line = "400 INVOICE_SALE_LINE_REFUSED";
      expect(await refusal(w.save(words("  ")))).toBe(line);
      expect(await refusal(w.save(words("NSF fee — returned check 12")))).toBe(line);
      const { updatedAt } = await w.inv();
      await w.save(words("first editor"));
      const old = { expectedUpdatedAt: updatedAt.toISOString() };
      expect(await refusal(w.save(words(), old))).toBe("409 INVOICE_STALE");
      expect(await textOf(w)).toBe("first editor");
    },
    T,
  );

  it(
    "staff who may change the invoice but no price: the words are saved, the price is not",
    async () => {
      const w = await sold();
      const user = { ...w.users.TENANT_ADMIN, role: "OPERATOR" };
      const data: any = { role: "OPERATOR", deniedPermissionGroups: ["PRICING"] };
      await w.p.user.update({ where: { id: user.sub }, data });
      const policy = { key: "invoicing.issuedEditBy", scopeType: "TENANT", reason: "spec" };
      const value = { tenantId: w.tenantId, value: "admins-and-finance" };
      await w.p.policyValue.create({ data: { ...policy, ...value } as any });
      const { id } = await w.inv();
      const save = async (change: object) => {
        const dto: any = await w.body(change);
        return refusal(w.run(() => all.h.invoicesService.update(id, dto, user)));
      };
      expect(await save(words())).toBe("saved");
      expect(await textOf(w)).toBe(TEXT);
      expect(await save({ A: { unitPrice: 12 } })).toMatch(/^403 /);
    },
    T,
  );
});
