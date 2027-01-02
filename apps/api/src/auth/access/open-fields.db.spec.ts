/**
 * W-3531 B on real Postgres (throwaway `qa-*` businesses): sales, payments, the own draft and the reads behind the rules, as
 * a person with a ready-made access, through the real gate and the real services. Run through `npm run local:test:db`.
 */
jest.mock("../../invoices/invoice-pdf.service", () => ({ InvoicePdfService: class {} }));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({ NotificationsService: class {} }));

import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
import { computeInvoiceTotals, saleTotals } from "@routeflow/pricing";
import { heldAfterSale } from "@routeflow/types/sale-attempt";
import type { JwtPayload } from "../jwt-payload.interface";
import { describeDb } from "../../common/testing/db-spec";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { recorderOf, SYSTEM_RECORDER } from "../../invoices/payment-row-writer";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "../../invoices/correction/testing/invoice-led-db-harness";
import { followInvoiceLines } from "../../invoices/correction/follow-invoice-lines";
import { INVOICE_NUMBER_CONFLICT } from "../../invoices/split-invoice-retry";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "../../orders/invoice-first-sale";
import { INVOICES_AND_PAYMENTS, INVOICES_ONLY } from "./invoices-only";
import { runAs } from "./testing/run-as";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");
const RUN = randomUUID().slice(0, 8);

describeDb("W-3531 B: a ready-made access on the real services", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];
  beforeAll(async () => void (h = await buildInvoiceLedHarness()), 120_000);
  afterAll(async () => {
    await deleteTestTenants(h.prisma, tenants);
    await h.prisma.$disconnect();
  }, 120_000);

  /** One invoice-first business: two people with an access, a customer, a product at $20 with 100 on hand. `prices`: "me" has the price switch, the colleague never. */
  async function world(access = INVOICES_AND_PAYMENTS, prices = false) {
    const { prisma } = h;
    const slug = assertTestTenant(`qa-w3531b-${RUN}-${tenants.length}`, "open-fields.db.spec.ts");
    const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: slug } });
    tenants.push(tenantId);
    h.switchOn.add(tenantId);
    await prisma.tenantFeatureConfig.create({
      data: { tenantId, featureKey: "invoice_edit_moves_stock", mode: "on", reason: "spec" },
    });
    const person = async (tag: string, role: string) => {
      const name = `${tag}-${slug}`;
      const deniedCapabilities = role === "OPERATOR" ? [access] : [];
      const data = {
        tenantId,
        username: name,
        email: `${name}@example.invalid`,
        role: role as never,
        grantedCapabilities: prices && tag === "me" ? ["EDIT_LINE_PRICE"] : [],
      };
      const { id: sub } = await prisma.user.create({ data: { ...data, deniedCapabilities } });
      return {
        sub,
        username: name,
        role,
        status: "ACTIVE",
        tenantId,
        tenantSlug: slug,
      } as JwtPayload;
    };
    const admin = await person("admin", "TENANT_ADMIN");
    const [me, colleague, buyer] = [
      await person("me", "OPERATOR"),
      await person("other", "OPERATOR"),
      await person("c", "CUSTOMER"),
    ];
    const customer = await prisma.customer.create({
      data: { userId: buyer.sub, businessName: "Acme Retail", contactName: "Pat", tenantId },
    });
    const product = await prisma.product.create({
      data: { name: `A ${slug}`, unit: "ea", pricePerUnit: 20, currentStock: 100, tenantId },
    });
    const sale = (qty: number, extra: object = {}) => ({
      customerId: customer.id,
      items: [{ productId: product.id, qty }],
      deliveredNow: true,
      send: true,
      ...extra,
    });
    const run = (user: JwtPayload, key: string, req: object, handler: (u: JwtPayload) => unknown) =>
      h.tenantCtx.run(tenantId, () => runAs(prisma, user, key, req, handler));
    const sell = (body: any, user = me, idempotencyKey: string = randomUUID()) =>
      run(user, "OrdersController.sell", { body }, (u) =>
        body.asDraft
          ? draftInvoiceFirstSale(h.orders, { ...body, idempotencyKey }, u)
          : h.orders.createSale({ ...body, idempotencyKey }, u),
      );
    const finish = (key: string) => finalizeInvoiceFirstSale(h.orders, me, key, {});
    const pay = (id: string, body: any) =>
      run(me, "InvoicesController.recordPayment", { body, params: { id } }, (u) =>
        h.invoicesService.recordPayment(id, body, { by: recorderOf(u, "STAFF") } as never),
      );
    const payMore = (body: any) =>
      run(me, "InvoicesController.recordStandalonePayment", { body }, (u) =>
        h.invoicesService.recordStandalonePayment(body, {
          source: "STAFF_ALLOCATION",
          by: recorderOf(u, "STAFF"),
          allocationCheck: "SEEN_MATCHES",
          actor: u.sub,
          handSplit: { principal: u },
        } as never),
      );
    const read = (id: string, user = me) =>
      run(user, "InvoicesController.findOne", { params: { id } }, (u) =>
        h.invoicesService.findOne(id, u),
      );
    // the save tokens are the ones his own read gave him, as the page sends them
    const edit = async (id: string, change: any, user = me, first?: () => Promise<unknown>) => {
      const seen = await read(id, user).catch(() => ({}) as any);
      const body = {
        ...change,
        expectedUpdatedAt: seen.updatedAt?.toISOString(),
        expectedOrderRevisionNumber: seen.orderRevisionNumber,
      };
      return run(user, "InvoicesController.update", { body, params: { id } }, async (u) => {
        await first?.();
        return h.invoicesService.update(id, body, u);
      });
    };
    const preview = (id: string, body: any, user = me) =>
      run(user, "InvoicesController.editPreview", { body, params: { id } }, (u) =>
        h.invoicesService.previewEdit(id, body, u),
      );
    const draft = async (user = me, extra: object = {}) => {
      const key = randomUUID();
      const body = sale(5, { asDraft: true, deliveredNow: false, send: false, ...extra });
      return { key, id: (await sell(body, user, key)).id as string };
    };
    const w = { where: { tenantId } };
    const counts = async () => [
      await prisma.order.count(w),
      await prisma.invoice.count(w),
      await prisma.stockMovement.count(w),
      await prisma.invoicePayment.count(w),
      await prisma.advancePayment.count(w),
    ];
    const stored = (id: string) =>
      prisma.invoice.findUniqueOrThrow({ where: { id }, include: { items: true } });
    return { tenantId, me, colleague, admin, preview, customer, product, sale, run, sell, finish, pay, payMore, read, edit, draft, counts, stored }; // prettier-ignore
  }
  const code = (p: Promise<unknown>) =>
    p.then(
      () => "saved",
      (e) => (e.getResponse?.().code as string) ?? String(e.getStatus?.() ?? e),
    );
  const NOT_HIS = "ACCESS_FIELD_NOT_INCLUDED";

  it("a sale: a discount or a typed price writes nothing; a plain sale at the customer's price saves twice", async () => {
    const t = await world(INVOICES_ONLY);
    expect(await code(t.sell(t.sale(5, { discountAmount: 10 })))).toBe(NOT_HIS);
    const typed = [{ productId: t.product.id, qty: 5, unitPrice: 15 }];
    expect(await code(t.sell(t.sale(5, { items: typed })))).not.toBe("saved");
    expect(await t.counts()).toEqual([0, 0, 0, 0, 0]);
    for (const n of [1, 2]) {
      const sold = await t.sell(t.sale(5)); // eslint-disable-line no-await-in-loop
      expect(Number(sold.total)).toBe(100);
      expect(sold).not.toHaveProperty("balanceDue");
      expect(await t.counts()).toEqual([n, n, n, 0, 0]); // eslint-disable-line no-await-in-loop
    }
  }, 120_000);

  it("the order saves, its invoice step fails, Create again: one order, one invoice, stock taken once", async () => {
    const t = await world(INVOICES_ONLY);
    const step = jest
      .spyOn(h.invoicesService, "createInvoiceFromOrder")
      .mockRejectedValueOnce(new ConflictException(INVOICE_NUMBER_CONFLICT));
    const held = { key: randomUUID(), fingerprint: "cart" };
    const error = await t.sell(t.sale(5), t.me, held.key).catch((e: any) => ({
      response: { status: e.getStatus(), data: e.getResponse() },
    }));
    step.mockRestore();
    expect((await t.counts()).slice(0, 2)).toEqual([1, 0]);
    // the page's own rule: what it holds after this answer is what "Create again" sends
    const again = heldAfterSale(held, { ok: false, error })?.key ?? randomUUID();
    const sold = await t.sell(t.sale(5), t.me, again);
    expect(Number(sold.total)).toBe(100);
    expect((await t.counts()).slice(0, 3)).toEqual([1, 1, 1]);
    expect(
      Number(
        (await h.prisma.product.findUniqueOrThrow({ where: { id: t.product.id } })).currentStock,
      ),
    ).toBe(95);
  }, 120_000);

  it("a taxed product, sold and added to his draft: the total the page works out is the total saved", async () => {
    const t = await world(INVOICES_ONLY);
    const config = (h.orders as any).systemConfig;
    const untaxed = config.get;
    config.get = async (key: string) => (/taxRate/.test(key) ? "8.25" : null);
    try {
      const line = { unitPrice: 20, qty: 3 };
      const seenSale = saleTotals([line], {
        taxRate: 0.0825,
        discountBase: "LEGACY_POST_TAX",
      } as never);
      const sold = await t.sell(t.sale(3));
      expect([seenSale.total, Number(sold.total)]).toEqual([64.95, 64.95]);
      expect(Number((await t.stored(sold.id)).total)).toBe(64.95);

      const mine = await t.draft();
      /** One more product, as the edit page adds it: shown at the invoice's own rate (shownRate), sent with 0. */
      const add = async (name: string, price: number) => {
        const { id } = await h.prisma.product.create({
          data: { name, unit: "ea", pricePerUnit: price, currentStock: 9, tenantId: t.tenantId },
        });
        const seen = await t.read(mine.id);
        const kept = seen.items.map((i: any) => ({
          ...{ id: i.id, productId: i.productId, description: i.description },
          ...{ qty: Number(i.qty), unitPrice: Number(i.unitPrice) },
          ...{ taxRate: Number(i.taxRate), discount: Number(i.discount) },
        }));
        const line = { productId: id, description: name, qty: 1, unitPrice: price, discount: 0 };
        const page = computeInvoiceTotals([...kept, { ...line, taxRate: kept[0].taxRate }], {
          discount: 0,
          shipping: 0,
          isTaxExempt: seen.customer.isTaxExempt,
          discountBase: "LEGACY_POST_TAX",
        } as never);
        await t.edit(mine.id, { items: [...kept, { ...line, taxRate: 0 }] });
        return [page.total, Number((await t.stored(mine.id)).total)];
      };
      expect(await add("Acme Tea", 7.99)).toEqual([116.9, 116.9]);
      // a second one: only the saved total. The edit page shows a cent more here (it bills the line at the rate stored on
      // the lines, 0.082508), so page and saved total are not compared.
      expect((await add("Acme Case", 1000))[1]).toBe(1199.4);
    } finally {
      config.get = untaxed;
    }
  }, 120_000);

  it("a Net 60 customer in a Net 30 business: due 60 days out, with the terms the page read or with none sent", async () => {
    const t = await world(INVOICES_ONLY);
    const { id } = t.customer;
    const plain = await t.sell(t.sale(1));
    await h.prisma.customer.update({ where: { id }, data: { defaultPaymentTerms: "Net 60" } });
    const seen = await t.run(t.me, "CustomersController.findOne", { params: { id } }, () =>
      h.prisma.customer.findUnique({ where: { id } }),
    );
    // as New invoice seeds it: the customer's term, else the business's
    const label = seen.defaultPaymentTerms ?? "Net 30";
    const day = (n: number) => new Date(plain.issueDate.getTime() + n * 86_400_000);
    const dueDate = day(Number(label.slice(4)))
      .toISOString()
      .slice(0, 10);
    const typed = await t.sell(t.sale(1, { dueDate, paymentTermsLabel: label }));
    const filled = await t.sell(t.sale(1));
    expect([plain, typed, filled].map((i) => i.dueDate)).toEqual([day(30), day(60), day(60)]);
  }, 120_000);

  it("payments: 40 then 60 on 100; 130 is refused on the invoice and kept as one credit of 30 on the other road", async () => {
    const t = await world();
    const cash = (amount: number) => ({ amount, method: "CASH" });
    const first = (await t.sell(t.sale(5))).id as string;
    expect(await code(t.pay(first, cash(130)))).toBe("400");
    expect(await t.pay(first, cash(40))).toMatchObject({ paidAmount: 40, balanceDue: 60 });
    expect(await t.pay(first, cash(60))).toMatchObject({ paidAmount: 100, balanceDue: 0 });
    const shown = await t.read(first);
    expect(shown).toMatchObject({ status: "PAID", paidAmount: 100, balanceDue: 0 });
    expect(shown.payments.map((p: any) => [Number(p.amount), p.mine])).toEqual([[60, true], [40, true]]); // prettier-ignore

    const second = (await t.sell(t.sale(5))).id as string;
    const more = {
      customerId: t.customer.id,
      method: "CASH",
      totalAmount: 130,
      allocations: [{ invoiceId: second, amount: 100, seenBalance: 100 }],
      scopeInvoiceIds: [second],
    };
    const before = await t.counts();
    expect(await code(t.payMore({ ...more, allocations: [] }))).toBe(NOT_HIS);
    expect(await code(t.payMore({ ...more, bankCharges: 1 }))).toBe(NOT_HIS);
    expect(await t.counts()).toEqual(before);
    expect(await t.payMore(more)).toMatchObject({
      excess: 30,
      payments: [{ amount: expect.anything() }],
    });
    expect((await t.stored(second)).status).toBe("PAID");
    const credits = await h.prisma.advancePayment.findMany({ where: { tenantId: t.tenantId } });
    expect(credits.map((c) => Number(c.balance))).toEqual([30]);
  }, 120_000);

  // where invoice edits don't move stock his page sends the line's box as it opens; else a sale's box is shown, never sent
  it.each([true, false])("W-3647: a discount of 150.00 on 5 at 20.00 is served in full, passes a plain save, and is whole again at 10 (invoice edits move stock: %s)", async (led) => {
    const t = await world(INVOICES_ONLY, !led);
    const { id } = await t.draft();
    h.switchOn.delete(t.tenantId);
    if (!led) await h.prisma.tenantFeatureConfig.deleteMany({ where: { tenantId: t.tenantId } });
    const zero = { subtotal: 0, taxAmount: 0, total: 0 };
    const { orderId } = await h.prisma.invoice.update({ where: { id }, data: zero });
    await h.prisma.invoiceItem.updateMany({ where: { invoiceId: id }, data: { discount: 100, lineDiscount: 150, subtotal: 0 } });
    await h.prisma.orderItem.updateMany({ where: { orderId: orderId! }, data: { lineDiscount: 150, subtotal: 0 } });
    await h.prisma.order.update({ where: { id: orderId! }, data: { subtotal: 0, tax: 0, total: 0, ...(led ? {} : { status: "DELIVERED" }) } });
    const seen: any[] = [];
    for (const qty of [5, 5, 10, 10]) {
      const [line] = ((await t.read(id)) as any).items; // eslint-disable-line no-await-in-loop
      const box = Number(line.lineDiscount ?? line.discount);
      const row = { id: line.id, productId: t.product.id, description: line.description, qty, unitPrice: 20, taxRate: 0, ...(led ? {} : { discount: box }) };
      const saved = await code(t.edit(id, { discount: 0, shippingFee: 0, items: [row] })); // eslint-disable-line no-await-in-loop
      seen.push([box, saved, Number((await t.stored(id)).total)]); // eslint-disable-line no-await-in-loop
    }
    expect(seen).toEqual([[150, "saved", 0], [150, "saved", 0], [150, "saved", 50], [150, "saved", 50]]);
  }, 120_000); // prettier-ignore

  it("own saved draft: 5 becomes 8 and saves again; what isn't his to change is refused and stays", async () => {
    const t = await world(INVOICES_ONLY);
    const mine = await t.draft();
    let line = (await t.stored(mine.id)).items[0]!;
    const items = (qty: number, over: object = {}) => [
      { id: line.id, productId: t.product.id, description: line.description, qty, unitPrice: 20, taxRate: 0, discount: 0, ...over }, // prettier-ignore
    ];
    const day = (await t.stored(mine.id)).issueDate.toISOString().slice(0, 10);
    const form = { issueDate: day, discount: 0, shippingFee: 0 }; // what the web form always sends
    // the page opens the lines of a saved draft on these two, and saves with the revision
    expect(await t.read(mine.id)).toMatchObject({
      editableByMe: true,
      editAction: "EDIT_ORDER",
      linesEditableBeforeDelivery: true,
      orderRevisionNumber: expect.any(Number),
    });
    expect(await t.read(mine.id, t.colleague)).toMatchObject({ editableByMe: false });
    for (const _twice of [1, 2]) {
      expect(await code(t.edit(mine.id, { ...form, items: items(8) }))).toBe("saved"); // eslint-disable-line no-await-in-loop
      line = (await t.stored(mine.id)).items[0]!; // eslint-disable-line no-await-in-loop
    }
    expect(Number((await t.stored(mine.id)).total)).toBe(160);

    for (const body of [
      { discount: 10 },
      { shippingFee: 4 },
      { issueDate: "2026-01-02" },
      { customerId: t.customer.id },
      { items: items(8, { discount: 5 }) },
      { items: items(8, { taxRate: 8 }) },
      { items: [...items(8), { description: "Service", qty: 1, unitPrice: 9 }] },
    ])
      expect([body, await code(t.edit(mine.id, body))]).toEqual([body, NOT_HIS]); // eslint-disable-line no-await-in-loop
    expect(await code(t.edit(mine.id, { items: items(8, { unitPrice: 1 }) }))).not.toBe("saved");
    expect(await code(t.edit(mine.id, { items: items(9) }, t.colleague))).toBe(NOT_HIS);
    expect(Number((await t.stored(mine.id)).total)).toBe(160);

    // finished by someone else while his save is on its way: the existing refusal, and the finished figures stay
    expect(
      await code(t.edit(mine.id, { ...form, items: items(3) }, t.me, () => t.finish(mine.key))),
    ).not.toBe("saved");
    expect(await t.stored(mine.id)).toMatchObject({ status: "SENT" });
    expect(Number((await t.stored(mine.id)).total)).toBe(160);
    expect(await code(t.edit(mine.id, { notes: "late" }))).toBe(NOT_HIS);
    expect(await t.read(mine.id)).toMatchObject({ editableByMe: false });
  }, 120_000);

  it("a sale to deliver later, a business that isn't invoice-first and another business's rows are not his", async () => {
    const t = await world();
    const later = (await t.sell(t.sale(5, { deliveredNow: false, send: false }))).id as string;
    expect(await code(t.edit(later, { notes: "x" }))).toBe(NOT_HIS);
    const mine = await t.draft();
    const other = await world();
    const theirs = await other.draft();
    const paid = (await other.sell(other.sale(5))).id as string;
    const { createdPaymentId } = await other.pay(paid, { amount: 40, method: "CASH" });
    const image = (w: typeof t) =>
      code(
        w.run(w.me, "InvoicesController.uploadPaymentImage", { params: { paymentId: createdPaymentId } }, () => 1), // prettier-ignore
      );
    expect(await image(other)).toBe("saved");
    expect(await image(t)).toBe(NOT_HIS);
    expect(await code(t.edit(theirs.id, { notes: "x" }))).toBe(NOT_HIS);
    await h.prisma.customer.updateMany({
      where: { tenantId: other.tenantId },
      data: { email: "ap@acme.test" },
    });
    const mail = (w: typeof t) =>
      code(
        w.run(w.me, "InvoicesController.sendEmail", { params: { id: paid }, body: { email: "ap@acme.test" } }, () => ({})), // prettier-ignore
      );
    expect(await mail(other)).toBe("saved");
    expect(await mail(t)).toBe(NOT_HIS);
    await h.prisma.tenantFeatureConfig.updateMany({
      where: { tenantId: t.tenantId },
      data: { mode: "off" },
    });
    expect(await code(t.edit(mine.id, { notes: "x" }))).toBe(NOT_HIS);
  }, 120_000);

  const NO_PRICE = "PRICE_EDIT_NOT_PERMITTED";
  const at = (t: Awaited<ReturnType<typeof world>>, unitPrice: number, qty = 5, over = {}) =>
    t.sale(qty, { items: [{ productId: t.product.id, qty, unitPrice, ...over }] });

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "with the price switch: $10.00 on a $20.00 product, 5 of them (%s)",
    async (access) => {
      const t = await world(access, true);
      expect(await code(t.sell(at(t, 10), t.colleague))).toBe(NO_PRICE);
      expect(await t.counts()).toEqual([0, 0, 0, 0, 0]);
      const sold = await t.stored((await t.sell(at(t, 10))).id);
      expect(Number(sold.total)).toBe(50);
      expect(sold.items.map((l) => [Number(l.unitPrice), Number(l.originalPrice)])).toEqual([[10, 20]]); // prettier-ignore
      expect(sold.items[0]).toMatchObject({ priceType: "DISCOUNTED", overriddenBy: t.me.sub });
    },
    120_000,
  );

  it("a free line, a price where none is saved, and no saved price moves", async () => {
    const t = await world(INVOICES_ONLY, true);
    expect(await code(t.sell(at(t, 0), t.colleague))).toBe(NO_PRICE);
    expect(Number((await t.stored((await t.sell(at(t, 0))).id)).total)).toBe(0);
    const data = { name: "Acme New", unit: "ea", pricePerUnit: 0, currentStock: 9 };
    const none = await h.prisma.product.create({ data: { ...data, tenantId: t.tenantId } });
    const typed = t.sale(2, { items: [{ productId: none.id, qty: 2, unitPrice: 12 }] });
    expect(await code(t.sell(typed, t.colleague))).toBe(NO_PRICE);
    expect(Number((await t.sell(typed)).total)).toBe(24);
    expect(await h.prisma.customerPrice.count({ where: { tenantId: t.tenantId } })).toBe(0);
    const after = await h.prisma.product.findUniqueOrThrow({ where: { id: t.product.id } });
    expect(Number(after.pricePerUnit)).toBe(20);
  }, 120_000);

  it("the switch opens the price and nothing else", async () => {
    const t = await world(INVOICES_ONLY, true);
    const charge = { name: "Service", qty: 1, unitPrice: 9 };
    for (const body of [
      { ...at(t, 10), discountAmount: 10 },
      t.sale(5, { items: [{ productId: t.product.id, qty: 5 }, charge] }),
      at(t, 10, 5, { discount: 5 }),
      at(t, 10, 5, { overrideReason: "x" }),
    ])
      expect([body, await code(t.sell(body))]).toEqual([body, NOT_HIS]); // eslint-disable-line no-await-in-loop
    expect(await t.counts()).toEqual([0, 0, 0, 0, 0]);
  }, 120_000);

  it("own draft 20.00 to 10.00 and saved twice; the switch goes off; finished", async () => {
    const t = await world(INVOICES_ONLY, true);
    const mine = await t.draft();
    const save = async (unitPrice: number, more: object = {}) => {
      const l = (await t.stored(mine.id)).items[0]!;
      const items = [{ id: l.id, productId: t.product.id, description: l.description, qty: 5, unitPrice, ...more }]; // prettier-ignore
      return [await code(t.edit(mine.id, { items })), Number((await t.stored(mine.id)).total)];
    };
    expect(await save(10)).toEqual(["saved", 50]);
    expect(await save(10)).toEqual(["saved", 50]);
    const { sub: id } = t.me;
    await h.prisma.user.update({ where: { id }, data: { grantedCapabilities: [] } });
    expect(await save(10)).toEqual(["saved", 50]);
    expect(await save(8)).toEqual([NO_PRICE, 50]);
    // W-3965: the old price put back says so; it is taken, and no time is stored
    const at = (await t.stored(mine.id)).items[0]!.pricedAt;
    expect(await save(10, { priceTyped: true })).toEqual(["saved", 50]);
    expect((await t.stored(mine.id)).items[0]!.pricedAt).toEqual(at);
    expect(await save(8, { priceTyped: true })).toEqual([NO_PRICE, 50]);
    const grantedCapabilities = ["EDIT_LINE_PRICE"];
    await h.prisma.user.update({ where: { id }, data: { grantedCapabilities } });
    await h.tenantCtx.run(t.tenantId, () => t.finish(mine.key));
    expect(await save(8)).toEqual(["saved", 40]);
  }, 120_000);

  // W-3599 PR 2: every job is done twice, by the person with the switch and by an admin on a twin business; the rows match.
  const line = (l: any, change: object = {}) => ({
    id: l.id, productId: l.productId, description: l.description, taxRate: Number(l.taxRate),
    qty: Number(l.qty), unitPrice: Number(l.unitPrice), ...change,
  }); // prettier-ignore
  type World = Awaited<ReturnType<typeof world>>;
  const rows = async (t: World, id: string) => {
    const where = { tenantId: t.tenantId };
    const n = (v: unknown) => (v == null ? null : Number(v));
    const inv = await t.stored(id);
    const orders = await h.prisma.order.findMany({ where });
    const payments = await h.prisma.invoicePayment.findMany({
      where,
      orderBy: { createdAt: "asc" },
    });
    const advances = await h.prisma.advancePayment.findMany({ where });
    const product = await h.prisma.product.findUniqueOrThrow({ where: { id: t.product.id } });
    return {
      invoice: [inv.status, n(inv.total), n(inv.discount), inv.notes, inv.dueDate && +inv.dueDate, +inv.issueDate],
      lines: inv.items.map((l) => [n(l.qty), n(l.unitPrice), n(l.originalPrice), n(l.subtotal), l.overrideReason]).sort(),
      orders: orders.map((o) => [o.status, n(o.total)]),
      payments: payments.map((x) => [n(x.amount), x.status, x.method]),
      advances: advances.map((a) => n(a.amount)),
      stock: n(product.currentStock),
      moves: await h.prisma.stockMovement.count({ where }),
      commissions: await h.prisma.commissionAccrual.count({ where }),
      history: await h.prisma.auditLog.count({ where: { ...where, action: "invoice.revised" } }),
    }; // prettier-ignore
  };
  /** The job on both businesses; what the person got, after checking the admin's twin has the same rows. */
  const asTwins = async (
    access: string,
    job: (t: World, who: JwtPayload) => Promise<{ id: string; codes: string[] }>,
  ) => {
    const [t, twin] = [await world(access, true), await world(access, true)];
    const mine = await job(t, t.me);
    const admins = await job(twin, twin.admin);
    expect(mine.codes).toEqual(admins.codes);
    const got = await rows(t, mine.id);
    expect(got).toEqual(await rows(twin, admins.id));
    return { codes: mine.codes, ...got };
  };

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "R1 a finished invoice takes 3 pieces at 10.00, a new line and a note, twice (%s)",
    async (access) => {
      const got = await asTwins(access, async (t, who) => {
        const { id } = await t.sell(t.sale(5));
        const change = async () => {
          const items = (await t.stored(id)).items.sort((a, b) => Number(a.unitPrice) - Number(b.unitPrice)); // prettier-ignore
          const [first, second] = items.map((l) => line(l));
          const extra = second ?? { productId: t.product.id, description: "A", qty: 1, unitPrice: 20, taxRate: 0 }; // prettier-ignore
          const [shipped] = items;
          return {
            notes: "Leave at the door",
            items: [{ ...first, qty: 3, unitPrice: 10 }, extra],
            shippedLines: second ? undefined : [{ orderItemId: shipped!.orderItemId, answer: "KEPT" }],
          }; // prettier-ignore
        };
        return { id, codes: [await code(t.edit(id, await change(), who)), await code(t.edit(id, await change(), who))] }; // prettier-ignore
      });
      expect([got.codes, got.invoice[1], got.invoice[3], got.history]).toEqual([["saved", "saved"], 50, "Leave at the door", 1]); // prettier-ignore
    },
    180_000,
  );

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "R2 paid 100.00, the price goes to 16.00, then to 24.00 (%s)",
    async (access) => {
      const seen: unknown[] = [];
      const got = await asTwins(access, async (t, who) => {
        const { id } = await t.sell(t.sale(5));
        await h.tenantCtx.run(t.tenantId, () =>
          h.invoicesService.recordPayment(id, { amount: 100, method: "CASH" } as never, { by: recorderOf(t.admin, "STAFF") } as never),
        ); // prettier-ignore
        const at = async (unitPrice: number) =>
          t.edit(id, { items: (await t.stored(id)).items.map((l) => line(l, { unitPrice })) }, who);
        const saved = await at(16);
        const now = await rows(t, id);
        seen.push([now.invoice[0], now.invoice[1], now.advances]);
        if (who === t.me) for (const key of ["invoicesRestated", "notice"]) expect(saved).not.toHaveProperty(key);
        return { id, codes: [await code(at(24))] };
      }); // prettier-ignore
      expect(seen).toEqual([["PAID", 80, [20]], ["PAID", 80, [20]]]); // prettier-ignore
      expect([got.codes, got.invoice[1]]).toEqual([["saved"], 120]);
    },
    180_000,
  );

  it.each([["KEPT", 95], ["CAME_BACK", 97]] as const)("R3 delivered goods cut from 5 to 3: %s", async (answer, stock) => {
    const got = await asTwins(INVOICES_ONLY, async (t, who) => {
      const { id } = await t.sell(t.sale(5));
      const [l] = (await t.stored(id)).items;
      const cut = { items: [line(l, { qty: 3 })], shippedLines: [{ orderItemId: l!.orderItemId, answer }] };
      const shown = await t.preview(id, { items: cut.items }, who);
      expect(shown.saleEdit.byAnswer[answer]).toMatchObject({ route: "in_place", totalAfter: 60 });
      return { id, codes: [await code(t.edit(id, cut, who))] };
    });
    expect([got.codes, got.invoice[1], got.stock]).toEqual([["saved"], 60, stock]);
  }, 180_000); // prettier-ignore

  it("R4 dates, terms, discount and a charge, one by one: the admin's twin decides", async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const got = await asTwins(INVOICES_ONLY, async (t, who) => {
      const { id } = await t.sell(t.sale(5));
      const kept = async () => (await t.stored(id)).items.map((l) => line(l));
      const codes: string[] = [];
      for (const change of [
        { issueDate: day(-1) }, { dueDate: day(9) }, { terms: "Net 9" }, { discount: 5 },
        { items: [...(await kept()), { description: "Service", qty: 1, unitPrice: 9, taxRate: 0 }] },
      ])
        codes.push(await code(t.edit(id, { items: await kept(), ...change }, who))); // eslint-disable-line no-await-in-loop
      return { id, codes };
    });
    // W-3150: the discount of a sent sale saves too, so 100.00 - 5.00 + 9.00
    expect([got.codes, got.invoice[1]]).toEqual([["saved", "saved", "saved", "saved", "saved"], 104]);
  }, 180_000); // prettier-ignore

  it("R5 switch off, void, written off, another business, an old copy: refused, nothing written", async () => {
    const t = await world(INVOICES_ONLY, true);
    const { id } = await t.sell(t.sale(5));
    const items = (await t.stored(id)).items.map((l) => line(l, { unitPrice: 10 }));
    const before = await rows(t, id);
    // R7: the button and the save agree
    expect([(await t.read(id)).editAction, (await t.read(id, t.colleague)).editAction]).toEqual(["EDIT", null]); // prettier-ignore
    expect(await code(t.edit(id, { items }, t.colleague))).toBe(NOT_HIS);
    expect(await code(t.preview(id, { items }, t.colleague))).toBe(NOT_HIS);
    const old = { items, expectedUpdatedAt: new Date(0).toISOString() };
    const stale = t.run(t.me, "InvoicesController.update", { body: old, params: { id } }, (u) =>
      h.invoicesService.update(id, old as never, u),
    );
    expect(await code(stale)).toBe("INVOICE_STALE");
    const other = await world(INVOICES_ONLY, true);
    expect(await code(other.edit(id, { items }))).toBe("404");
    expect(await rows(t, id)).toEqual(before);
    for (const status of ["VOID", "WRITTEN_OFF"] as const) {
      await h.prisma.invoice.update({ where: { id }, data: { status } }); // eslint-disable-line no-await-in-loop
      expect((await t.read(id)).editAction ?? null).toBeNull(); // eslint-disable-line no-await-in-loop
      expect(await code(t.edit(id, { items }))).toBe("INVOICE_EDIT_REFUSED"); // eslint-disable-line no-await-in-loop
      expect(Number((await t.stored(id)).total)).toBe(100); // eslint-disable-line no-await-in-loop
    }
  }, 180_000);

  it("R6 a colleague's draft: price to 10.00, with the switch only", async () => {
    const t = await world(INVOICES_ONLY, true);
    const [theirs, mine] = [await t.draft(t.colleague), await t.draft()];
    const at = async (id: string) => ({ items: (await t.stored(id)).items.map((l) => line(l, { unitPrice: 10 })) }); // prettier-ignore
    expect(await code(t.edit(mine.id, await at(mine.id), t.colleague))).toBe(NOT_HIS);
    expect((await t.read(theirs.id)).editableByMe).toBe(true);
    expect(await code(t.edit(theirs.id, await at(theirs.id)))).toBe("saved");
    expect(Number((await t.stored(theirs.id)).total)).toBe(50);
    expect(Number((await t.stored(mine.id)).total)).toBe(100);
  }, 120_000);

  /** Answers of a refused save beside its code. */
  const refusedWith = (p: Promise<unknown>) => p.then(() => null, (e) => e.getResponse()); // prettier-ignore
  const money = (t: World, invoiceId: string, method: string, amount: number, status = "PAID") =>
    h.prisma.invoicePayment.create({
      data: { tenantId: t.tenantId, invoiceId, method, amount, status } as never,
    });

  it.each([
    ["100.00 cash and an earlier memo of 15.00, to 60.00", [["CASH", 100]], 15, 12, 25],
    ["60.00 cash and 40.00 credit, to 30.00", [["CASH", 60], ["CREDIT_NOTE", 40]], 0, 6, 30],
    ["100.00 credit alone, to 80.00", [["CREDIT_NOTE", 100]], 0, 16, 0],
  ] as const)("R8 no order, paid by %s: refused for both, `excess` for the admin only", async (_n, paid, memo, unitPrice, room) => {
    const got = await asTwins(INVOICES_ONLY, async (t, who) => {
      const own = { tenantId: t.tenantId, customerId: t.customer.id };
      const { id } = await h.prisma.invoice.create({
        data: {
          ...own, invoiceNumber: `INV-${randomUUID().slice(0, 8)}`, status: "PAID", subtotal: 100, taxAmount: 0, total: 100,
          issueDate: new Date("2026-12-01T00:00:00.000Z"), items: { create: [{ tenantId: t.tenantId, productId: t.product.id, description: "A", qty: 5, unitPrice: 20, originalPrice: 20, subtotal: 100, taxRate: 0 }] },
        } as never,
      });
      for (const [method, amount] of paid) await money(t, id, method, amount); // eslint-disable-line no-await-in-loop
      if (memo) await h.prisma.creditNote.create({ data: { ...own, invoiceId: id, creditNoteNumber: `CM-${randomUUID().slice(0, 8)}`, amount: memo } });
      const change = { items: (await t.stored(id)).items.map((l) => line(l, { unitPrice })) };
      const shown = await t.preview(id, change, who);
      expect(shown).toMatchObject({ route: "credit_note", paid: 100, totalAfter: unitPrice * 5 });
      const refused = await refusedWith(t.edit(id, change, who));
      if (who === t.me) for (const body of [shown, refused]) for (const key of ["excess", "creditedBefore"]) expect(body).not.toHaveProperty(key);
      else expect([shown.excess, shown.creditedBefore]).toEqual([room, memo]);
      return { id, codes: [refused.code] };
    });
    expect([got.codes, got.invoice[1]]).toEqual([["INVOICE_TOTAL_BELOW_PAID"], 100]);
  }, 180_000); // prettier-ignore

  it("R9 paid by a check that hasn't cleared: the answer and the refusal say which payment holds it", async () => {
    const got = await asTwins(INVOICES_ONLY, async (t, who) => {
      const { id } = await t.sell(t.sale(5));
      await money(t, id, "CHECK", 100, "PENDING");
      const change = { items: (await t.stored(id)).items.map((l) => line(l, { unitPrice: 16 })) };
      expect((await t.preview(id, change, who)).saleEdit.byAnswer.KEPT).toMatchObject({ wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY", heldBy: "UNCONFIRMED" });
      const refused = await refusedWith(t.edit(id, change, who));
      expect(refused.heldBy).toBe("UNCONFIRMED");
      return { id, codes: [refused.code] };
    });
    expect([got.codes, got.invoice[1]]).toEqual([["ORDER_EDIT_WOULD_OVERPAY"], 100]);
  }, 180_000); // prettier-ignore

  it("R10 two people save at the same moment: one save lands, the other is refused", async () => {
    const t = await world(INVOICES_ONLY, true);
    const { id } = await t.sell(t.sale(5));
    const { items } = await t.stored(id);
    let there = 0;
    let go!: () => void;
    const both = new Promise<void>((done) => (go = done));
    const together = async () => {
      if (++there === 2) go();
      await both;
    };
    const save = (unitPrice: number, who: JwtPayload) =>
      code(t.edit(id, { items: items.map((l) => line(l, { unitPrice })) }, who, together));
    const codes = await Promise.all([save(10, t.me), save(12, t.admin)]);
    expect(codes.filter((c) => c === "saved")).toHaveLength(1);
    const now = await rows(t, id);
    expect([now.invoice[1], now.history]).toEqual([codes[0] === "saved" ? 50 : 60, 1]);
  }, 180_000);

  it.each([
    ["the price to 10.00: saved", { unitPrice: 10 }, ["in_place", null, "saved"], 50],
    ["5 cut to 3: refused", { qty: 3 }, ["through_order", "LINE_ALREADY_DELIVERED", "LINE_ALREADY_DELIVERED"], 100],
  ] as const)("R11 delivered on a route, %s, as the admin's twin", async (_n, change, codes, total) => {
    const got = await asTwins(INVOICES_ONLY, async (t, who) => {
      const { id } = await t.sell(t.sale(5));
      const own = { tenantId: t.tenantId };
      const { orderId, items: [l] } = await t.stored(id);
      const route = await h.prisma.route.create({ data: { ...own, name: "R" } as never });
      const stop = await h.prisma.routeStop.create({ data: { ...own, routeId: route.id, stopNumber: 1, customerId: t.customer.id } as never });
      const run = await h.prisma.routeRun.create({ data: { ...own, routeId: route.id, status: "COMPLETED", scheduledDate: new Date() } as never });
      const runStop = await h.prisma.routeRunStop.create({
        data: { ...own, routeRunId: run.id, routeStopId: stop.id, customerId: t.customer.id, stopNumber: 1, status: "COMPLETED" } as never,
      });
      await h.prisma.order.update({ where: { id: orderId! }, data: { routeRunId: run.id, routeRunStopId: runStop.id } });
      const body = { items: [line(l, change)], ...("qty" in change && { shippedLines: [{ orderItemId: l!.orderItemId, answer: "KEPT" }] }) };
      const { route: way, wouldRefuse } = (await t.preview(id, { items: body.items }, who)).saleEdit.byAnswer.KEPT;
      return { id, codes: [way, wouldRefuse, await code(t.edit(id, body, who))] };
    });
    expect([got.codes, got.invoice[1]]).toEqual([codes, total]);
  }, 180_000); // prettier-ignore

  it("R12 a reason typed with a new quantity comes back in the answer, and the save Undo sends takes it off", async () => {
    const got = await asTwins(INVOICES_ONLY, async (t, who) => {
      const { id } = await t.sell(at(t, 16));
      const [was] = (await t.stored(id)).items;
      const saved = await t.edit(id, { items: [line(was, { qty: 6, overrideReason: "Old stock" })] }, who);
      expect(saved.items[0].overrideReason).toBe("Old stock");
      const [now] = (await t.stored(id)).items;
      expect([Number(now!.qty), now!.overrideReason]).toEqual([6, "Old stock"]);
      // the body the page test of Undo pins (limited-pages.test.tsx)
      const undo = { items: [line(now, { qty: 5, overrideReason: "" })], shippedLines: [{ orderItemId: now!.orderItemId, answer: "CAME_BACK" }] };
      return { id, codes: [await code(t.edit(id, undo, who))] };
    });
    expect([got.codes, got.invoice[1], got.stock, got.lines[0]!.at(-1)]).toEqual([["saved"], 80, 95, null]);
  }, 180_000); // prettier-ignore

  it.each([
    ["the second invoice, sent", ["SENT"]],
    ["the third invoice, sent", ["PAID", "SENT"]],
  ] as const)("R13 one order on several invoices, the first at 24.00: the picked memo pays %s, and the save says credit moved", async (_n, others) => {
    const none: any = new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : jest.fn()) });
    const { orders } = h as any;
    const plain = orders.creditNotes;
    orders.creditNotes = new CreditNotesService(h.prisma as never, none, none, { syncInvoiceCommissionSafe: async () => undefined } as never, none);
    try {
      const got = await asTwins(INVOICES_ONLY, async (t, who) => {
        const own = { tenantId: t.tenantId, customerId: t.customer.id };
        const more = await Promise.all(others.map((_s, i) =>
          h.prisma.product.create({ data: { name: `B${i} ${t.tenantId}`, unit: "ea", pricePerUnit: 4, currentStock: 100, tenantId: t.tenantId } })));
        const { id } = await t.sell(t.sale(5, { items: [t.product, ...more].map((p) => ({ productId: p.id, qty: 5 })) }));
        const { orderId, issueDate } = await t.stored(id);
        const invoiceGroupId = randomUUID();
        const ids: string[] = [];
        for (const [i, status] of others.entries()) {
          const b = await h.prisma.invoice.create({ data: { ...own, orderId, invoiceGroupId, issueDate, status, invoiceNumber: `AAA${i}-${t.tenantId}`, subtotal: 20, total: 20 } as never }); // eslint-disable-line no-await-in-loop
          await h.prisma.invoiceItem.updateMany({ where: { invoiceId: id, productId: more[i]!.id }, data: { invoiceId: b.id } }); // eslint-disable-line no-await-in-loop
          if (status === "PAID") await money(t, b.id, "CASH", 20); // eslint-disable-line no-await-in-loop
          ids.push(b.id);
        }
        await h.prisma.invoice.update({ where: { id }, data: { invoiceGroupId, subtotal: 100, total: 100, status: "PAID" } });
        await money(t, id, "CASH", 100);
        const memo = await h.prisma.creditNote.create({ data: { ...own, creditNoteNumber: `CM-${t.tenantId}`, amount: 20, status: "ISSUED" } as never });
        await h.prisma.orderCreditNote.create({ data: { tenantId: t.tenantId, orderId: orderId!, creditNoteId: memo.id } });
        // the last one was paid by check when the memo was picked, and the check bounced
        const last = ids.at(-1)!;
        const inTenant = (job: () => Promise<unknown>) => h.tenantCtx.run(t.tenantId, job);
        const by = recorderOf(t.admin, "STAFF");
        await inTenant(() => h.invoicesService.recordPayment(last, { amount: 20, method: "CHECK", reference: "1001" } as never, { by } as never));
        await inTenant(() => h.prisma.tenantTransaction((tx: any) => orders.creditNotes.settleOrderCreditsInTx(tx, orderId, SYSTEM_RECORDER, t.tenantId)));
        const check = await h.prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId: last } });
        await inTenant(() => h.invoicesService.setCheckStatus(last, check.id, { status: "BOUNCED", nsfFeeAmount: 0 } as never, t.admin));
        const change = { items: (await t.stored(id)).items.map((l) => line(l, { unitPrice: 24 })) };
        expect((await t.preview(id, change, who)).saleEdit.byAnswer.KEPT).not.toHaveProperty("creditMoved");
        const saved = await t.edit(id, change, who);
        const byMemo = await h.prisma.invoicePayment.findMany({ where: { invoiceId: last, method: "CREDIT_NOTE" } });
        expect(byMemo.map((x) => Number(x.amount))).toEqual([20]);
        if (who === t.me) {
          expect(saved.creditMoved).toBe(true);
          expect(saved).not.toHaveProperty("invoicesRestated");
        } else expect(saved.invoicesRestated).toContainEqual(expect.objectContaining({ invoiceId: last, memoUsed: 20 }));
        return { id, codes: ["saved"] };
      });
      expect(got.invoice.slice(0, 2)).toEqual(["PARTIAL", 120]);
    } finally {
      orders.creditNotes = plain;
    }
  }, 180_000); // prettier-ignore

  // W-3734: invoices with an order, on a business without the switch `invoice_edit_moves_stock` (no row at all).
  type Shelf = "KEPT" | "CAME_BACK";
  /** An answer to the person: no cost, margin or profit in it, at any level; a refusal too. */
  const noCost = <T>(answer: T): T => {
    expect(JSON.stringify(answer ?? null)).not.toMatch(/cost|margin|profit/i);
    return answer;
  };
  /** One sale of 5 at 20.00; `to` is the body a page sends for its lines. */
  const ordered = async (extra: object = {}, access = INVOICES_AND_PAYMENTS) => {
    const t = await world(access, true);
    h.switchOn.delete(t.tenantId);
    await h.prisma.tenantFeatureConfig.deleteMany({ where: { tenantId: t.tenantId } });
    const { sent, ...sale } = extra as { sent?: boolean };
    const id = (await t.sell(t.sale(5, sale))).id as string;
    if (sent) await h.prisma.invoice.update({ where: { id }, data: { status: "SENT", sentAt: new Date() } }); // prettier-ignore
    const orderId = (await t.stored(id)).orderId!;
    const to = async (change: object, answer?: Shelf) => {
      const { items } = await t.stored(id);
      const shippedLines = items.map((l) => ({ orderItemId: l.orderItemId, answer }));
      return { items: items.map((l) => line(l, change)), ...(answer && { shippedLines }) };
    };
    const figures = async () => {
      const r = await rows(t, id);
      return [...r.invoice.slice(0, 2), ...r.orders[0]!, r.stock, r.advances];
    };
    const inTenant = <T>(job: () => Promise<T>) => h.tenantCtx.run(t.tenantId, job);
    const paid = (amount: number) =>
      inTenant(() => h.invoicesService.recordPayment(id, { amount, method: "CASH" } as never, { by: recorderOf(t.admin, "STAFF") } as never)); // prettier-ignore
    /** The same change on the order page. */
    const onOrder = async (change: object, user: JwtPayload = t.admin) => {
      const [l] = await h.prisma.orderItem.findMany({ where: { orderId, status: { not: "CANCELLED" } } }); // prettier-ignore
      const item = { id: l!.id, action: "UPDATE", overrideReason: "x", ...change };
      return code(inTenant(() => h.orders.updateOrderItems(orderId, { items: [item] }, user)));
    };
    const onRun = async (runStatus: string, stopStatus: string) => {
      const own = { tenantId: t.tenantId };
      const route = await h.prisma.route.create({ data: { ...own, name: "R" } as never });
      const stop = await h.prisma.routeStop.create({ data: { ...own, routeId: route.id, stopNumber: 1, customerId: t.customer.id } as never }); // prettier-ignore
      const run = await h.prisma.routeRun.create({ data: { ...own, routeId: route.id, status: runStatus, scheduledDate: new Date() } as never }); // prettier-ignore
      const runStop = await h.prisma.routeRunStop.create({
        data: { ...own, routeRunId: run.id, routeStopId: stop.id, customerId: t.customer.id, stopNumber: 1, status: stopStatus } as never,
      }); // prettier-ignore
      await h.prisma.order.update({ where: { id: orderId }, data: { routeRunId: run.id, routeRunStopId: runStop.id } }); // prettier-ignore
    };
    return { t, id, orderId, to, figures, paid, onOrder, onRun };
  };
  const everything = async (t: World) => {
    const name = `all-${randomUUID().slice(0, 8)}`;
    const data = { tenantId: t.tenantId, username: name, email: `${name}@example.invalid`, role: "OPERATOR" as never, grantedCapabilities: ["EDIT_LINE_PRICE"] }; // prettier-ignore
    const { id: sub } = await h.prisma.user.create({ data });
    return { ...t.me, sub, username: name } as JwtPayload;
  };
  const LATER = { deliveredNow: false, send: true, sent: true }; // sent before the goods left
  const LATER_DRAFT = { deliveredNow: false, send: false };

  it("O1 the button: the person's Edit and the admin's open (W-3773); an Everything employee and a colleague have none", async () => {
    const { t, id } = await ordered();
    const all = await everything(t);
    const seen: unknown[] = [];
    for (const who of [t.me, t.admin, all, t.colleague])
      seen.push((await t.read(id, who)).editAction ?? null); // eslint-disable-line no-await-in-loop
    expect(seen).toEqual(["EDIT", "EDIT", null, null]);
    noCost(await t.read(id));
  }, 120_000);

  it.each<[string, object, object, Shelf | undefined, unknown[]]>([
    ["delivered, price to 10.00", {}, { unitPrice: 10 }, undefined, ["SENT", 50, "DELIVERED", 50, 95, []]],
    ["delivered, price to 24.00", {}, { unitPrice: 24 }, undefined, ["SENT", 120, "DELIVERED", 120, 95, []]],
    ["delivered, 5 to 3, came back", {}, { qty: 3 }, "CAME_BACK", ["SENT", 60, "DELIVERED", 60, 97, []]],
    ["delivered, 5 to 3, kept", {}, { qty: 3 }, "KEPT", ["SENT", 60, "DELIVERED", 60, 95, []]],
    ["delivered, 5 to 7", {}, { qty: 7 }, undefined, ["SENT", 140, "DELIVERED", 140, 93, []]],
    ["sent, not delivered, 5 to 3", LATER, { qty: 3 }, "CAME_BACK", ["SENT", 60, "PENDING", 60, 97, []]],
    ["sent, not delivered, price to 10.00", LATER, { unitPrice: 10 }, undefined, ["SENT", 50, "PENDING", 50, 95, []]],
    ["a draft, price to 10.00", LATER_DRAFT, { unitPrice: 10 }, undefined, ["DRAFT", 50, "PENDING", 50, 95, []]],
    ["a draft, 5 to 3", LATER_DRAFT, { qty: 3 }, undefined, ["DRAFT", 60, "PENDING", 60, 97, []]],
  ])("O2 %s: saved, and the same save again changes nothing", async (_n, extra, change, answer, after) => {
    const s = await ordered(extra);
    const day = await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    const isDraft = (await s.t.stored(s.id)).status === "DRAFT";
    if (isDraft) expect(await s.t.read(s.id)).toMatchObject({ editableByMe: true, linesEditableBeforeDelivery: true });
    const body = await s.to(change, answer);
    noCost(await s.t.preview(s.id, { items: body.items }));
    noCost(await s.t.edit(s.id, body));
    expect(await s.figures()).toEqual(after);
    noCost(await s.t.edit(s.id, await s.to({})));
    expect(await s.figures()).toEqual(after);
    noCost(await s.t.read(s.id));
    const now = await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    expect(now.deliveredAt).toEqual(day.deliveredAt);
    expect(await h.prisma.tenantFeatureConfig.count({ where: { tenantId: s.t.tenantId } })).toBe(0);
  }, 180_000); // prettier-ignore

  it("O3 paid: 40.00 of 100.00 stays part paid; 100.00 becomes one credit of 50.00, told without the amount", async () => {
    const part = await ordered();
    await part.paid(40);
    noCost(await part.t.edit(part.id, await part.to({ unitPrice: 10 })));
    expect(await part.figures()).toEqual(["PARTIAL", 50, "DELIVERED", 50, 95, []]);
    const full = await ordered();
    await full.paid(100);
    const saved = noCost(await full.t.edit(full.id, await full.to({ unitPrice: 10 })));
    expect(await full.figures()).toEqual(["PAID", 50, "DELIVERED", 50, 95, [50]]);
    expect(saved.creditMoved).toBe(true);
    for (const key of ["creditCreated", "invoicesRestated", "notice"]) expect(saved).not.toHaveProperty(key); // prettier-ignore
  }, 180_000);

  it("O4 a product added, then taken off again; with 'Invoices only' too", async () => {
    const s = await ordered({}, INVOICES_ONLY);
    const extra = { productId: s.t.product.id, description: "A", qty: 2, unitPrice: 15, taxRate: 0 };
    const { items } = await s.to({});
    noCost(await s.t.edit(s.id, { items: [...items, extra] }));
    expect(await s.figures()).toEqual(["SENT", 130, "DELIVERED", 130, 93, []]);
    const [five, two] = (await s.t.stored(s.id)).items.sort((a, b) => Number(b.qty) - Number(a.qty));
    const off = { items: [line(five)], shippedLines: [{ orderItemId: two!.orderItemId, answer: "CAME_BACK" }] };
    noCost(await s.t.edit(s.id, off));
    expect(await s.figures()).toEqual(["SENT", 100, "DELIVERED", 100, 95, []]);
  }, 180_000); // prettier-ignore

  it("O5 a driver's delivery: price and more pieces save; fewer is refused, nothing written, and the admin's memo is named", async () => {
    const s = await ordered();
    await s.onRun("COMPLETED", "COMPLETED");
    noCost(await s.t.edit(s.id, await s.to({ unitPrice: 10 })));
    noCost(await s.t.edit(s.id, await s.to({ qty: 7 })));
    const before = await s.figures();
    expect(before).toEqual(["SENT", 70, "DELIVERED", 70, 93, []]);
    const refused = noCost(await refusedWith(s.t.edit(s.id, await s.to({ qty: 3 }, "CAME_BACK"))));
    expect(refused).toMatchObject({ code: "LINE_ALREADY_DELIVERED" });
    expect(await s.figures()).toEqual(before);
  }, 180_000);

  it("O6 after the person's cut with goods kept, the admin's order edit to 6 bills and ships 6", async () => {
    const s = await ordered();
    await s.t.edit(s.id, await s.to({ qty: 3 }, "KEPT"));
    expect(await s.onOrder({ qty: 6 })).toBe("saved");
    expect(await s.figures()).toEqual(["SENT", 120, "DELIVERED", 120, 94, []]);
  }, 180_000);

  it("O6 after that cut the admin still corrects the line on the order page, with no Reopen", async () => {
    const s = await ordered();
    await s.t.edit(s.id, await s.to({ qty: 3 }, "KEPT"));
    const page: any = await h.tenantCtx.run(s.t.tenantId, () => h.orders.findOne(s.orderId, s.t.admin));
    expect(page.lineItems.map((l: any) => [l.lineEditMode, l.lockedReason])).toEqual([["CORRECT", null]]);
    expect(await s.onOrder({ qty: 2, correctDelivered: true })).toBe("saved");
    expect(await s.figures()).toEqual(["SENT", 40, "DELIVERED", 40, 96, []]); // one of the five came back
  }, 180_000); // prettier-ignore

  it.each(["admins", "admins-and-finance"])("O7 who else saves it there (issued edits by %s): the admin, and an Everything employee where the setting lets them", async (setting) => {
    const s = await ordered();
    await h.tenantCtx.run(s.t.tenantId, () => h.prisma.policyValue.create({ data: { tenantId: s.t.tenantId, key: "invoicing.issuedEditBy", scopeType: "TENANT", value: setting, reason: "spec" } }));
    const all = await everything(s.t);
    const before = await s.figures();
    const save = async (who: JwtPayload, unitPrice: number) =>
      refusedWith(s.t.edit(s.id, await s.to({ unitPrice }), who)).then((r) => r && [r.code, r.reason]);
    expect(await save(s.t.colleague, 10)).toEqual([NOT_HIS, undefined]);
    expect(await s.figures()).toEqual(before);
    expect(await save(all, 12)).toEqual(setting === "admins" ? ["INVOICE_EDIT_REFUSED", "NOT_ADMIN"] : null);
    expect(await s.figures()).toEqual(setting === "admins" ? before : ["SENT", 60, "DELIVERED", 60, 95, []]);
    expect(await save(s.t.admin, 14)).toBeNull();
    expect(await s.figures()).toEqual(["SENT", 70, "DELIVERED", 70, 95, []]);
    // and their own road, the order page
    expect(await s.onOrder({ qty: 5, unitPrice: 10 })).toBe("saved");
    expect(await s.figures()).toEqual(["SENT", 50, "DELIVERED", 50, 95, []]);
    expect(await s.onOrder({ qty: 7 }, all)).toBe("saved");
    expect(await s.figures()).toEqual(["SENT", 70, "DELIVERED", 70, 93, []]);
  }, 180_000); // prettier-ignore

  it("O8 void, written off, part of an order, another business, an old copy: refused, nothing written", async () => {
    const s = await ordered();
    const body = await s.to({ unitPrice: 10 });
    const old = { ...body, expectedUpdatedAt: new Date(0).toISOString() };
    const stale = s.t.run(s.t.me, "InvoicesController.update", { body: old, params: { id: s.id } }, (u) =>
      h.invoicesService.update(s.id, old as never, u),
    ); // prettier-ignore
    expect(await code(stale)).toBe("INVOICE_STALE");
    const other = await ordered();
    expect(await code(other.t.edit(s.id, body))).toBe("404");
    for (const status of ["VOID", "WRITTEN_OFF"] as const) {
      await h.prisma.invoice.update({ where: { id: s.id }, data: { status } }); // eslint-disable-line no-await-in-loop
      expect(noCost(await refusedWith(s.t.edit(s.id, body)))).toMatchObject({ code: "INVOICE_EDIT_REFUSED", reason: status }); // eslint-disable-line no-await-in-loop
    } // prettier-ignore
    await h.prisma.invoice.update({ where: { id: s.id }, data: { status: "SENT" } });
    await h.prisma.orderItem.updateMany({ where: { orderId: s.orderId }, data: { qty: 8, invoicedQty: 5 } }); // prettier-ignore
    expect(noCost(await refusedWith(s.t.edit(s.id, body)))).toMatchObject({
      reason: "PART_OF_ORDER",
    });
    expect((await s.figures()).slice(0, 2)).toEqual(["SENT", 100]);
  }, 180_000);

  /** 20.00 off the line, on the invoice alone. */
  const lessTwenty = async (id: string) => {
    await h.prisma.invoiceItem.updateMany({ where: { invoiceId: id }, data: { discount: 20, subtotal: 80 } }); // prettier-ignore
    await h.prisma.invoice.update({ where: { id }, data: { subtotal: 80, total: 80 } });
  };

  it("O9 a draft's line with a discount: still follows its order, the discount kept", async () => {
    const s = await ordered(LATER_DRAFT);
    await lessTwenty(s.id);
    const read = await s.t.read(s.id);
    expect(read.editAction).toBe("EDIT_ORDER");
    expect(read.linesEditableBeforeDelivery ?? false).toBe(false);
    expect(await refusedWith(s.t.edit(s.id, await s.to({ unitPrice: 10 })))).toMatchObject({ message: "This change can't be saved. Ask your admin." });
    expect((await s.figures())[1]).toBe(80);
  }, 120_000); // prettier-ignore

  it("O9 a sent line with a discount (W-3164): a price saves, the discount stays on both", async () => {
    const s = await ordered();
    await lessTwenty(s.id);
    expect((await s.t.read(s.id)).editAction).toBe("EDIT");
    const change = { unitPrice: 10, discount: 20 };
    noCost(await s.t.edit(s.id, await s.to(change)));
    expect(await s.figures()).toEqual(["SENT", 30, "DELIVERED", 30, 95, []]);
    noCost(await s.t.edit(s.id, await s.to(change)));
    expect(await s.figures()).toEqual(["SENT", 30, "DELIVERED", 30, 95, []]);
  }, 120_000);

  it("O10 on a route, not delivered: a sent one saves; a draft follows its order", async () => {
    const sent = await ordered(LATER);
    await sent.onRun("IN_PROGRESS", "PENDING");
    noCost(await sent.t.edit(sent.id, await sent.to({ unitPrice: 10 })));
    noCost(await sent.t.edit(sent.id, await sent.to({ qty: 3 }, "CAME_BACK")));
    expect(await sent.figures()).toEqual(["SENT", 30, "PENDING", 30, 97, []]);
    const draft = await ordered(LATER_DRAFT);
    await draft.onRun("IN_PROGRESS", "PENDING");
    expect((await draft.t.read(draft.id)).linesEditableBeforeDelivery).toBe(false);
    expect(await code(draft.t.edit(draft.id, await draft.to({ unitPrice: 10 })))).toBe("INVOICE_SENDS_AFTER_DELIVERY");
  }, 120_000); // prettier-ignore

  it.each([false, true])("O11 sent, order confirmed (invoice-first %s): the check says it goes back to Pending, and it does", async (on) => {
    const s = await ordered(LATER);
    if (on) {
      h.switchOn.add(s.t.tenantId);
      await h.prisma.tenantFeatureConfig.create({ data: { tenantId: s.t.tenantId, featureKey: "invoice_edit_moves_stock", mode: "on", reason: "spec" } });
    }
    await h.prisma.order.update({ where: { id: s.orderId }, data: { status: "CONFIRMED" } });
    const { items } = await s.to({ unitPrice: 10 });
    const { saleEdit } = noCost(await s.t.preview(s.id, { items }));
    expect(saleEdit.byAnswer.KEPT.orderBackToPending).toBe(true); // red before: undefined
    noCost(await s.t.edit(s.id, { items }));
    expect(await s.figures()).toEqual(["SENT", 50, "PENDING", 50, 95, []]);
    const again = await s.t.preview(s.id, await s.to({ unitPrice: 12 }));
    expect(again.saleEdit.byAnswer.KEPT).not.toHaveProperty("orderBackToPending"); // Pending already
  }, 180_000); // prettier-ignore

  it("O12 tobacco in a filed tax month: a price is refused, nothing written", async () => {
    const s = await ordered();
    const own = { tenantId: s.t.tenantId };
    const kind = await h.prisma.trackedCategory.create({ data: { ...own, name: "Excise", taxType: "EXCISE_PER_UNIT", rate: 0 } as never });
    await h.prisma.product.update({ where: { id: s.t.product.id }, data: { trackedCategoryId: kind.id } });
    const [sold] = await h.prisma.orderItem.findMany({ where: { orderId: s.orderId } });
    await h.prisma.orderItem.update({ where: { id: sold!.id }, data: { trackedCategoryId: kind.id } });
    await h.prisma.invoiceItem.updateMany({ where: { invoiceId: s.id }, data: { trackedCategoryId: kind.id } });
    const month = { trackedCategoryId: kind.id, ...own };
    await h.prisma.regulatedSalesLedger.create({ data: { ...month, entryType: "SALE", orderId: s.orderId, orderItemId: sold!.id, invoiceId: s.id, qty: 5, unitBasisQty: 5, netSales: 100, categoryTax: 0, soldAt: new Date("2026-09-10"), periodBucket: "2026-09" } as never });
    await h.prisma.regulatedFiling.create({ data: { ...month, reportTemplate: "GENERIC", cadence: "MONTHLY", periodKey: "2026-09", periodStart: new Date("2026-09-01"), periodEnd: new Date("2026-10-01"), status: "LOCKED", generatedAt: new Date("2026-10-02"), lockedAt: new Date("2026-10-03"), rows: [], csvKey: "k.csv", totalCategoryTax: 0 } as never });
    const before = await s.figures();
    expect(noCost(await refusedWith(s.t.edit(s.id, await s.to({ unitPrice: 10 }))))).toMatchObject({ code: "FILED_PERIOD_LOCKED" });
    expect(await s.figures()).toEqual(before);
  }, 180_000); // prettier-ignore

  /** As a split sale stores it: a second product line on its own invoice. */
  const split = async (s: Awaited<ReturnType<typeof ordered>>, grouped = true) => {
    const extra = { productId: s.t.product.id, description: "B", qty: 2, unitPrice: 15, taxRate: 0 };
    const { items } = await s.to({});
    await s.t.edit(s.id, { items: [...items, extra] });
    const { items: lines, ...first } = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.id }, include: { items: true } });
    const two = lines.find((l) => Number(l.qty) === 2)!;
    const invoiceGroupId = grouped ? randomUUID() : null;
    const { id: other } = await h.prisma.invoice.create({ data: { ...first, id: undefined, invoiceNumber: `${first.invoiceNumber}-B`, invoiceGroupId, subtotal: 30, total: 30 } as never });
    await h.prisma.invoiceItem.update({ where: { id: two.id }, data: { invoiceId: other } });
    await h.prisma.invoice.update({ where: { id: s.id }, data: { invoiceGroupId, subtotal: 100, total: 100 } });
    return other;
  }; // prettier-ignore

  it("O13 a sale split over two invoices: his change lands on the one, the other and the order stay in step", async () => {
    const s = await ordered();
    const other = await split(s);
    noCost(await s.t.edit(s.id, await s.to({ unitPrice: 10 })));
    expect(await s.figures()).toEqual(["SENT", 50, "DELIVERED", 80, 93, []]);
    expect(Number((await s.t.stored(other)).total)).toBe(30);
  }, 180_000); // prettier-ignore

  // W-3773: the admin on the invoice, beside a twin sale changed the same way on its order.
  const off = (s: { t: World }) =>
    h.prisma.systemConfig.create({ data: { tenantId: s.t.tenantId, key: "invoices.correctIssued", value: "false" } }); // prettier-ignore
  /** Everything a save leaves behind: both papers, lines, payments, customer credit, stock and its moves, both histories. */
  const left = async (s: { t: World; id: string; orderId: string }) => {
    const { invoice, ...r } = await rows(s.t, s.id);
    const revisions = await h.prisma.orderRevision.count({ where: { orderId: s.orderId } });
    const { balanceDue } = await s.t.read(s.id, s.t.admin);
    return { ...r, invoice: invoice.slice(0, 4), balanceDue, revisions };
  };
  /** The same page saved again with nothing changed: nothing moves. */
  const again = async (s: Awaited<ReturnType<typeof ordered>>, who = s.t.admin, id = s.id) => {
    const now = await left(s);
    const { items } = await s.t.stored(id);
    await s.t.edit(id, { items: items.map((l) => line(l)) }, who);
    expect(await left(s)).toEqual(now);
  };
  const byAdmin = async (s: Awaited<ReturnType<typeof ordered>>, change: object, answer?: Shelf) =>
    refusedWith(s.t.edit(s.id, await s.to(change, answer), s.t.admin)).then((r) => r && [r.code, r.reason]); // prettier-ignore

  it.each<[string, number, unknown[]]>([
    ["unpaid", 0, ["SENT", 30, "DELIVERED", 30, 97, []]],
    ["part paid", 40, ["PAID", 30, "DELIVERED", 30, 97, [10]]],
    ["paid", 100, ["PAID", 30, "DELIVERED", 30, 97, [70]]],
  ])("A1 %s, 5 at 20.00 to 3 at 10.00, two came back: as on the order, and a plain save moves nothing", async (_n, paid, after) => {
    const change = { qty: 3, unitPrice: 10, overrideReason: "x" };
    const [here, order] = [await ordered(), await ordered()];
    for (const s of [here, order]) if (paid) await s.paid(paid); // eslint-disable-line no-await-in-loop
    expect((await here.t.read(here.id, here.t.admin)).editAction).toBe("EDIT");
    expect(await byAdmin(here, change, "CAME_BACK")).toBeNull();
    expect(await order.onOrder({ ...change, correctDelivered: true })).toBe("saved");
    expect(await here.figures()).toEqual(after);
    const now = await left(here);
    expect(now).toEqual(await left(order));
    expect(await byAdmin(here, {})).toBeNull();
    expect(await left(here)).toEqual(now);
  }, 180_000); // prettier-ignore

  it.each<[string, boolean]>([
    ["paid before delivery", false],
    ["delivered, paid, then reopened", true],
  ])("A2 %s: the admin's Edit opens and saves what the person's does", async (_n, reopened) => {
    const seen: unknown[] = [];
    for (const who of ["admin", "me"] as const) {
      const s = await ordered(reopened ? {} : LATER); // eslint-disable-line no-await-in-loop
      await s.paid(100); // eslint-disable-line no-await-in-loop
      if (reopened) await h.prisma.order.update({ where: { id: s.orderId }, data: { status: "PENDING", deliveredAt: null } }); // eslint-disable-line no-await-in-loop
      expect((await s.t.read(s.id, s.t[who])).editAction).toBe("EDIT"); // eslint-disable-line no-await-in-loop
      await s.t.edit(s.id, await s.to({ unitPrice: 10 }), s.t[who]); // eslint-disable-line no-await-in-loop
      seen.push(await left(s)); // eslint-disable-line no-await-in-loop
      await again(s, s.t[who]); // eslint-disable-line no-await-in-loop
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]).toMatchObject({ invoice: ["PAID", 50, 0, expect.anything()], advances: [50], stock: 95 });
  }, 180_000); // prettier-ignore

  it("A3 where the invoice can't take it, the admin keeps today's way through the order", async () => {
    const answers = async (s: Awaited<ReturnType<typeof ordered>>) => {
      const before = await left(s);
      const { editAction, editBlocked } = await s.t.read(s.id, s.t.admin);
      const refused = await byAdmin(s, { unitPrice: 10 });
      expect(await left(s)).toEqual(before);
      return [editAction, editBlocked?.reason, refused?.[1]];
    };
    const correctionsOff = await ordered();
    await off(correctionsOff);
    expect(await answers(correctionsOff)).toEqual(["EDIT_ORDER", "ORDER_LINKED", "ORDER_LINKED"]);
    expect(await correctionsOff.onOrder({ unitPrice: 10 })).toBe("saved");

    const part = await ordered();
    await h.prisma.orderItem.updateMany({ where: { orderId: part.orderId }, data: { qty: 8, invoicedQty: 5 } }); // prettier-ignore
    expect(await answers(part)).toEqual([null, "PART_OF_ORDER", "ORDER_LINKED"]);

    const partDelivered = await ordered();
    await partDelivered.paid(100);
    await h.prisma.orderItem.updateMany({ where: { orderId: partDelivered.orderId }, data: { deliveredQty: 2 } }); // prettier-ignore
    await h.prisma.order.update({ where: { id: partDelivered.orderId }, data: { status: "PARTIALLY_DELIVERED", deliveredAt: null } }); // prettier-ignore
    expect(await answers(partDelivered)).toEqual([null, "PART_OF_ORDER", "ORDER_LINKED"]);

    const discounted = await ordered(); // W-3164: the invoice takes it
    await lessTwenty(discounted.id);
    expect((await discounted.t.read(discounted.id, discounted.t.admin)).editAction).toBe("EDIT");
    expect(await byAdmin(discounted, { unitPrice: 10, discount: 20 })).toBeNull();
    expect((await discounted.figures()).slice(0, 4)).toEqual(["SENT", 30, "DELIVERED", 30]);
  }, 180_000);

  it.each([true, false])("A4 two invoices on one order (made as one group: %s)", async (grouped) => {
    const s = await ordered();
    const other = await split(s, grouped);
    const { editAction } = await s.t.read(s.id, s.t.admin);
    const refused = await byAdmin(s, { unitPrice: 10 });
    expect([editAction, refused]).toEqual(grouped ? ["EDIT", null] : ["EDIT_ORDER", ["INVOICE_EDIT_REFUSED", "ORDER_LINKED"]]);
    expect(await s.figures()).toEqual(["SENT", grouped ? 50 : 100, "DELIVERED", grouped ? 80 : 130, 93, []]);
    expect(Number((await s.t.stored(other)).total)).toBe(30);
    if (grouped) await again(s);
  }, 180_000); // prettier-ignore

  it.each<[string, object, unknown[]]>([
    ["price to 10.00", { unitPrice: 10 }, ["DRAFT", 50, "PENDING", 50, 95, []]],
    ["5 to 3", { qty: 3 }, ["DRAFT", 60, "PENDING", 60, 97, []]],
    ["price to 0.00", { unitPrice: 0 }, ["DRAFT", 0, "PENDING", 0, 95, []]],
  ])("A7 a draft of an undelivered order, %s: as on the order, twice, still a draft that can't be sent", async (_n, typed, after) => {
    const change = { ...typed, overrideReason: "x" };
    const [here, order] = [await ordered(LATER_DRAFT), await ordered(LATER_DRAFT)];
    expect((await here.t.read(here.id, here.t.admin)).linesEditableBeforeDelivery).toBe(true);
    expect(await byAdmin(here, change)).toBeNull();
    expect(await order.onOrder(change)).toBe("saved");
    expect(await here.figures()).toEqual(after);
    const now = await left(here);
    expect(now).toEqual(await left(order));
    expect(await byAdmin(here, {})).toBeNull();
    expect(await left(here)).toEqual(now);
    const send = h.tenantCtx.run(here.t.tenantId, () => h.invoicesService.send(here.id));
    expect(await code(send)).toBe("INVOICE_SENDS_AFTER_DELIVERY");
    expect((await here.t.stored(here.id)).sentAt).toBeNull();
  }, 180_000); // prettier-ignore

  it("A8 a draft on a running route, with a line discount, or for a colleague: as today", async () => {
    const lines = async (s: Awaited<ReturnType<typeof ordered>>, who = s.t.admin) => {
      const before = await left(s);
      const open = (await s.t.read(s.id, who)).linesEditableBeforeDelivery ?? false;
      const said = await code(s.t.edit(s.id, await s.to({ unitPrice: 10 }), who));
      expect(await left(s)).toEqual(before);
      return [open, said];
    };
    const road = await ordered(LATER_DRAFT);
    await road.onRun("IN_PROGRESS", "PENDING");
    expect(await lines(road)).toEqual([false, "INVOICE_SENDS_AFTER_DELIVERY"]);
    const discounted = await ordered(LATER_DRAFT);
    await h.prisma.invoiceItem.updateMany({ where: { invoiceId: discounted.id }, data: { discount: 20, subtotal: 80 } }); // prettier-ignore
    expect(await lines(discounted)).toEqual([false, "INVOICE_SENDS_AFTER_DELIVERY"]);
    const plain = await ordered(LATER_DRAFT);
    expect((await lines(plain, plain.t.colleague))[0]).toBe(false);
  }, 180_000);

  it("A6 a line sold by the box, 1 box at 100.00 to 2 at 90.00: as on the order", async () => {
    const [here, order] = [await ordered(), await ordered()];
    const box = { boxes: 1, pieces: 0, unitsPerBox: 5, unitPrice: 100 };
    for (const s of [here, order]) {
      await h.prisma.product.update({ where: { id: s.t.product.id }, data: { unitsPerBox: 5, pricePerUnit: 100 } }); // eslint-disable-line no-await-in-loop
      await h.prisma.orderItem.updateMany({ where: { orderId: s.orderId }, data: box }); // eslint-disable-line no-await-in-loop
      await h.prisma.invoiceItem.updateMany({ where: { invoiceId: s.id }, data: box }); // eslint-disable-line no-await-in-loop
    }
    const change = { qty: 10, boxes: 2, pieces: 0, unitPrice: 90, overrideReason: "x" };
    expect(await byAdmin(here, change)).toBeNull();
    expect(await order.onOrder({ ...change, correctDelivered: true })).toBe("saved");
    expect(await here.figures()).toEqual(["SENT", 180, "DELIVERED", 180, 90, []]);
    expect(await left(here)).toEqual(await left(order));
    await again(here);
  }, 180_000); // prettier-ignore

  it("A5 every price to 0.00: refused on the invoice with nothing written; the order still takes it", async () => {
    const s = await ordered();
    const before = await left(s);
    expect(await byAdmin(s, { unitPrice: 0 })).toEqual(["INVOICE_EDIT_REFUSED", "ZERO_TOTAL"]);
    expect(await left(s)).toEqual(before);
    expect(await s.onOrder({ unitPrice: 0 })).toBe("saved");
    expect((await s.figures()).slice(0, 4)).toEqual(["PAID", 0, "DELIVERED", 0]);
  }, 120_000);

  /** W-3802: A 5 at 20.00 and B 2 at 15.00 on one invoice; then the order's A alone is put at `order`, as an older save left it. */
  const differs = async (order: object, invoice: object = {}, extra: object = {}) => {
    const s = await ordered(extra);
    const b = { productId: s.t.product.id, description: "B", qty: 2, unitPrice: 15, taxRate: 0 };
    await s.t.edit(s.id, { items: [...(await s.to({})).items, b] });
    const [a] = (await s.t.stored(s.id)).items.filter((l) => l.description !== "B" && Number(l.qty) === 5);
    await h.prisma.invoiceItem.update({ where: { id: a!.id }, data: invoice });
    await h.prisma.orderItem.update({ where: { id: a!.orderItemId! }, data: order });
    const lineA = async () => {
      const at = { where: { id: a!.orderItemId! } };
      const [row] = (await s.t.stored(s.id)).items.filter((l) => l.orderItemId === a!.orderItemId);
      const both = [row, await h.prisma.orderItem.findUniqueOrThrow(at)];
      return both.map((l) => [l!.qty, l!.unitPrice, l!.subtotal].map(Number));
    };
    /** B from 2 to 4 (or `toB`), A sent back as the invoice has it (or with `toA`). */
    const body = async (toB: object = { qty: 4 }, toA: object = {}) => {
      const { items } = await s.t.stored(s.id);
      const to = (l: (typeof items)[0]) => (l.orderItemId === a!.orderItemId ? toA : l.orderItemId ? toB : {});
      return { items: items.map((l) => line(l, to(l))) };
    };
    return { ...s, a: a!, lineA, body };
  }; // prettier-ignore
  const AT_18 = { unitPrice: 18, subtotal: 90 };

  it.each([
    ["unpaid", 0, "SENT"],
    ["part paid", 40, "PARTIAL"],
    ["paid", 130, "PARTIAL"],
  ])("I1 the order says 18.00, the invoice 20.00, only B is changed (%s): the invoice's price stays, the order follows", async (_n, paid, status) => {
    const s = await differs(AT_18);
    if (paid) await s.paid(paid);
    const body = await s.body();
    const seen = (await s.t.preview(s.id, body, s.t.admin)).saleEdit.byAnswer.KEPT;
    await s.t.edit(s.id, body, s.t.admin);
    expect(await s.figures()).toEqual([status, 160, "DELIVERED", 160, 91, []]);
    expect([seen.totalAfter, seen.balanceAfter]).toEqual([160, 160 - paid]);
    expect(await s.lineA()).toEqual([[5, 20, 100], [5, 20, 100]]);
    const now = await left(s);
    await s.t.edit(s.id, await s.body({}), s.t.admin);
    expect(await left(s)).toEqual(now);
  }, 180_000); // prettier-ignore

  it.each<[string, object, number, number, number]>([
    ["4, the invoice 5", { qty: 4, subtotal: 80, deliveredQty: 4, invoicedQty: 4 }, 1, -3, 91],
    ["6, the invoice 5", { qty: 6, subtotal: 120, deliveredQty: 6, invoicedQty: 6 }, -1, -2, 90],
  ])("I2 the order says %s: the invoice's count stays, the order follows", async (_n, order, onShelf, moved, shelf) => {
    const s = await differs(order);
    await h.prisma.product.update({ where: { id: s.t.product.id }, data: { currentStock: { increment: onShelf } } });
    const body = await s.body();
    const { totalAfter, stock } = (await s.t.preview(s.id, body, s.t.admin)).saleEdit.byAnswer.KEPT;
    await s.t.edit(s.id, body, s.t.admin);
    expect(await s.figures()).toEqual(["SENT", 160, "DELIVERED", 160, shelf, []]);
    expect([totalAfter, await s.lineA(), stock]).toEqual([160, [[5, 20, 100], [5, 20, 100]], [{ productId: s.t.product.id, pieces: moved }]]);
    const now = await left(s);
    await s.t.edit(s.id, await s.body({}), s.t.admin);
    expect(await left(s)).toEqual(now);
  }, 180_000); // prettier-ignore

  it("I3 an employee without price rights: a count saves and keeps the invoice's price; a typed price is still refused", async () => {
    const s = await differs(AT_18);
    const own = { tenantId: s.t.tenantId };
    await h.tenantCtx.run(s.t.tenantId, () => h.prisma.policyValue.create({ data: { ...own, key: "invoicing.issuedEditBy", scopeType: "TENANT", value: "admins-and-finance", reason: "spec" } }));
    const name = `np-${randomUUID().slice(0, 8)}`;
    const { id: sub } = await h.prisma.user.create({ data: { ...own, username: name, email: `${name}@example.invalid`, role: "OPERATOR" as never, deniedPermissionGroups: ["PRICING"] } });
    const them = { ...s.t.me, sub, username: name } as JwtPayload;
    const before = await left(s);
    for (const [toB, toA] of [[{ qty: 4 }, { unitPrice: 19 }], [{ qty: 4 }, { unitPrice: 18 }], [{ unitPrice: 14 }, {}]] as const) {
      expect(await code(s.t.edit(s.id, await s.body(toB, toA), them))).toBe("PRICE_EDIT_NOT_PERMITTED"); // eslint-disable-line no-await-in-loop
      expect(await left(s)).toEqual(before); // eslint-disable-line no-await-in-loop
    }
    expect(await code(s.t.edit(s.id, await s.body({ qty: 4 }, { qty: 6 }), them))).toBe("saved");
    expect(await s.lineA()).toEqual([[6, 20, 120], [6, 20, 120]]);
    expect(await s.figures()).toEqual(["SENT", 180, "DELIVERED", 180, 90, []]);
    await again(s, them);
  }, 180_000); // prettier-ignore

  it("I4 a split sale: a change on the one invoice leaves the other as billed, though its order line says 18.00", async () => {
    const s = await ordered();
    const other = await split(s);
    const [a] = (await s.t.stored(s.id)).items;
    await h.prisma.orderItem.update({ where: { id: a!.orderItemId! }, data: AT_18 });
    const [b] = (await s.t.stored(other)).items;
    await s.t.edit(other, { items: [line(b, { qty: 4 })] }, s.t.admin);
    expect(await s.figures()).toEqual(["SENT", 100, "DELIVERED", 160, 91, []]);
    expect(Number((await s.t.stored(other)).total)).toBe(60);
    await again(s, s.t.admin, other);
  }, 180_000); // prettier-ignore

  it("I5 nothing differs: the order gets B alone, one history row, and A is not written", async () => {
    const s = await differs({});
    const { revisions } = await left(s);
    const sent = jest.spyOn(h.orders, "updateOrderItems");
    await s.t.edit(s.id, await s.body(), s.t.admin);
    expect(sent.mock.calls.map(([, dto]) => (dto as { items?: unknown[] }).items?.length)).toEqual([1]);
    sent.mockRestore();
    const update = jest.fn();
    const held = await h.prisma.orderItem.findMany({ where: { orderId: s.orderId } });
    await followInvoiceLines({ invoiceItem: h.prisma.invoiceItem, orderItem: { update } }, s.orderId, held);
    expect(update).not.toHaveBeenCalled();
    expect((await left(s)).revisions).toBe(revisions + 1);
    expect(await s.figures()).toEqual(["SENT", 160, "DELIVERED", 160, 91, []]);
  }, 180_000); // prettier-ignore

  it("I6 another box size, a price with a reason, pieces the customer kept, and a draft: the invoice's own figures stay", async () => {
    const box = await differs(
      { boxes: 0, pieces: 5, unitsPerBox: 10, unitPrice: 100, subtotal: 50 },
      { boxes: 1, pieces: 0, unitsPerBox: 5, unitPrice: 100, subtotal: 100 },
    );
    await box.t.edit(box.id, await box.body(), box.t.admin);
    expect([await box.lineA(), await box.figures()]).toEqual([[[5, 100, 100], [5, 100, 100]], ["SENT", 160, "DELIVERED", 160, 91, []]]);

    const reason = { priceType: "DISCOUNTED" as const, originalPrice: 25, overrideReason: "Deal", overriddenBy: "x" };
    const typed = await differs(AT_18, reason);
    await typed.t.edit(typed.id, await typed.body(), typed.t.admin);
    const [row] = (await typed.t.stored(typed.id)).items.filter((l) => l.orderItemId === typed.a.orderItemId);
    expect({ ...row, originalPrice: Number(row!.originalPrice) }).toMatchObject(reason);

    const kept = await differs({});
    const cut = await kept.body({}, { qty: 3 });
    await kept.t.edit(kept.id, { ...cut, shippedLines: [{ orderItemId: kept.a.orderItemId, answer: "KEPT" }] }, kept.t.admin);
    await h.prisma.orderItem.update({ where: { id: kept.a.orderItemId! }, data: { unitPrice: 18, subtotal: 54 } });
    await kept.t.edit(kept.id, await kept.body(), kept.t.admin);
    expect([await kept.lineA(), await kept.figures()]).toEqual([[[3, 20, 60], [3, 20, 60]], ["SENT", 120, "DELIVERED", 120, 91, []]]);

    const draft = await differs(AT_18, {}, LATER_DRAFT);
    await draft.t.edit(draft.id, await draft.body(), draft.t.admin);
    expect([await draft.lineA(), await draft.figures()]).toEqual([[[5, 20, 100], [5, 20, 100]], ["DRAFT", 160, "PENDING", 160, 91, []]]);
    for (const s of [box, typed, kept, draft]) await again(s); // eslint-disable-line no-await-in-loop
  }, 300_000); // prettier-ignore

  // W-3802: A itself typed to the count its ORDER holds. `onShelf` puts the shelf where that order left it.
  const FOUR = { qty: 4, subtotal: 80, deliveredQty: 4, invoicedQty: 4 };
  const SIX = { qty: 6, subtotal: 120, deliveredQty: 6, invoicedQty: 6 };
  const boxes = (n: number, more: object = {}) => ({
    qty: n * 5,
    boxes: n,
    pieces: 0,
    unitsPerBox: 5,
    unitPrice: 100,
    subtotal: n * 100,
    ...more,
  });
  const CASE = { unitLabel: "Case" };
  it.each<[string, object, object, number, object, Shelf | undefined, number, number[], unknown[]]>(
    [
      [
        "order 4, invoice 5, typed 4, came back",
        FOUR,
        {},
        1,
        { qty: 4 },
        "CAME_BACK",
        0,
        [4, 20, 80],
        ["SENT", 110, "DELIVERED", 110, 94, []],
      ],
      [
        "order 4, invoice 5, typed 4, kept",
        FOUR,
        {},
        1,
        { qty: 4 },
        "KEPT",
        0,
        [4, 20, 80],
        ["SENT", 110, "DELIVERED", 110, 94, []],
      ],
      [
        "order 6, invoice 5, typed 6",
        SIX,
        {},
        -1,
        { qty: 6 },
        undefined,
        0,
        [6, 20, 120],
        ["SENT", 150, "DELIVERED", 150, 92, []],
      ],
      [
        "paid, order 4, invoice 5, typed 4",
        FOUR,
        {},
        1,
        { qty: 4 },
        "CAME_BACK",
        130,
        [4, 20, 80],
        ["PAID", 110, "DELIVERED", 110, 94, [20]],
      ],
      [
        "order 1 box, invoice 2, typed 1",
        boxes(1),
        boxes(2),
        0,
        { qty: 5, boxes: 1, pieces: 0 },
        "CAME_BACK",
        0,
        [5, 100, 100],
        ["SENT", 130, "DELIVERED", 130, 93, []],
      ],
      [
        "order 1 Case, invoice 2, typed 1",
        boxes(1, CASE),
        boxes(2, CASE),
        0,
        { qty: 1, ...CASE },
        "CAME_BACK",
        0,
        [5, 100, 100],
        ["SENT", 130, "DELIVERED", 130, 93, []],
      ],
    ],
  )(
    "I7 %s: the typed count is saved, order and shelf follow, a plain save moves nothing",
    async (_n, order, invoice, onShelf, typed, answer, paid, a, after) => {
      for (const who of ["admin", "me"] as const) {
        const s = await differs(order, invoice); // eslint-disable-line no-await-in-loop
        const { id: productId } = s.t.product;
        await h.prisma.productUnit.create({
          data: { productId, tenantId: s.t.tenantId, label: "Case", factorToBase: 5, price: 100 },
        }); // eslint-disable-line no-await-in-loop
        await h.prisma.product.update({
          where: { id: productId },
          data: { currentStock: { increment: onShelf } },
        }); // eslint-disable-line no-await-in-loop
        if (paid) await s.paid(paid); // eslint-disable-line no-await-in-loop
        const shippedLines = answer && [{ orderItemId: s.a.orderItemId, answer }];
        const body = { ...(await s.body({}, typed)), ...(answer && { shippedLines }) }; // eslint-disable-line no-await-in-loop
        const seen = (await s.t.preview(s.id, body, s.t[who])).saleEdit.byAnswer[answer ?? "KEPT"]; // eslint-disable-line no-await-in-loop
        await s.t.edit(s.id, body, s.t[who]); // eslint-disable-line no-await-in-loop
        expect([await s.figures(), await s.lineA()]).toEqual([after, [a, a]]); // eslint-disable-line no-await-in-loop
        expect([seen.totalAfter, seen.stock]).toEqual([after[1], []]);
        const now = await left(s); // eslint-disable-line no-await-in-loop
        await s.t.edit(s.id, await s.body({}, typed), s.t[who]); // eslint-disable-line no-await-in-loop
        expect(await left(s)).toEqual(now); // eslint-disable-line no-await-in-loop
      }
    },
    300_000,
  );

  it("I8 no answer for the pieces is asked for, though the order holds the typed count already", async () => {
    const s = await differs(FOUR);
    const before = await left(s);
    expect(await code(s.t.edit(s.id, await s.body({}, { qty: 4 }), s.t.admin))).toBe(
      "LINE_ALREADY_DELIVERED",
    );
    expect(await left(s)).toEqual(before);
  }, 180_000);

  it("I9 the invoice holds 27 pieces with no boxes, the order 2 boxes + 3: the order keeps its split, only B leaves the shelf", async () => {
    const split27 = { qty: 27, unitsPerBox: 12, subtotal: 45 };
    const s = await differs(
      { ...split27, boxes: 2, pieces: 3, deliveredQty: 27, invoicedQty: 27 },
      { ...split27, boxes: null, pieces: null, unitsPerBox: null },
    );
    await h.prisma.product.update({ where: { id: s.t.product.id }, data: { unitsPerBox: 12 } });
    const shelf = Number((await s.figures())[4]);
    await s.t.edit(s.id, await s.body(), s.t.admin);
    const row = await h.prisma.orderItem.findUniqueOrThrow({ where: { id: s.a.orderItemId! } });
    expect([Number(row.qty), row.boxes, row.pieces, row.unitsPerBox]).toEqual([27, 2, 3, 12]);
    expect((await s.figures())[1]).toBe(105);
    expect(Number((await s.figures())[4])).toBe(shelf - 24); // B alone: 2 more at 12 pieces
    await again(s);
  }, 180_000);

  it("I10 order 4, invoice 5, only a new price typed on it: 5 at the new price, one more off the shelf, and a plain save moves nothing", async () => {
    const s = await differs(FOUR);
    await h.prisma.product.update({
      where: { id: s.t.product.id },
      data: { currentStock: { increment: 1 } },
    });
    const typed = { unitPrice: 18, overrideReason: "x" };
    await s.t.edit(s.id, await s.body({}, typed), s.t.admin);
    expect([await s.figures(), await s.lineA()]).toEqual([
      ["SENT", 120, "DELIVERED", 120, 93, []],
      [
        [5, 18, 90],
        [5, 18, 90],
      ],
    ]);
    const now = await left(s);
    await s.t.edit(s.id, await s.body({}, typed), s.t.admin);
    expect(await left(s)).toEqual(now);
  }, 180_000);

  /** `differs` with what each paper stores as its own total. */
  const totalled = async (order: object, invoice: object = {}) => {
    const s = await differs(order, invoice);
    const sum = (rows: { subtotal: unknown }[]) => rows.reduce((n, l) => n + Number(l.subtotal), 0);
    const inv = sum((await s.t.stored(s.id)).items);
    const ord = sum(await h.prisma.orderItem.findMany({ where: { orderId: s.orderId, status: { not: "CANCELLED" } } }));
    await h.prisma.invoice.update({ where: { id: s.id }, data: { subtotal: inv, total: inv } });
    await h.prisma.order.update({ where: { id: s.orderId }, data: { subtotal: ord, total: ord } });
    return s;
  }; // prettier-ignore
  const x = { overrideReason: "x" };
  /** The same change at each limit, for the admin and the employee, each with a second plain save. */
  const limited = async (
    make: () => Promise<Awaited<ReturnType<typeof differs>>>,
    change: (s: Awaited<ReturnType<typeof differs>>) => Promise<object>,
    total: number,
    saved: number[],
    refused: number[],
  ) => {
    for (const [who, no] of [["admin", "CREDIT_LIMIT_EXCEEDED"], ["me", "CREDIT_LIMIT_REFUSED"]] as const)
      for (const creditLimit of [...saved, ...refused]) {
        const s = await make(); // eslint-disable-line no-await-in-loop
        await h.prisma.customer.update({ where: { id: s.t.customer.id }, data: { creditLimit } }); // eslint-disable-line no-await-in-loop
        const before = await left(s); // eslint-disable-line no-await-in-loop
        const body = await change(s); // eslint-disable-line no-await-in-loop
        const { wouldRefuse } = (await s.t.preview(s.id, body, s.t[who])).saleEdit.byAnswer.KEPT; // eslint-disable-line no-await-in-loop
        const said = await code(s.t.edit(s.id, body, s.t[who])); // eslint-disable-line no-await-in-loop
        const [asked, answer] = refused.includes(creditLimit) ? ["CREDIT_LIMIT_EXCEEDED", no] : [null, "saved"];
        expect([who, creditLimit, wouldRefuse, said]).toEqual([who, creditLimit, asked, answer]); // the review says what the save does
        if (said === "saved") expect((await s.figures())[1]).toBe(total); // eslint-disable-line no-await-in-loop
        else expect(await left(s)).toEqual(before); // eslint-disable-line no-await-in-loop
        await again(s, s.t[who]); // eslint-disable-line no-await-in-loop
      }
  }; // prettier-ignore
  const kept3 = (n: number) => ({
    ...boxes(n, CASE),
    qty: n * 5 + 3,
    pieces: 3,
    subtotal: n * 100 + 60,
  });
  const KEPT_ORDER = { ...kept3(1), deliveredQty: 8, invoicedQty: 8 };
  it.each<[string, object, object, object, number, number[], number[]]>([
    ["order 4, invoice 5, B to 10.00: 130.00 to 120.00", FOUR, {}, { unitPrice: 10, ...x }, 120, [119, 120, 121], []],
    ["order at 18.00, invoice at 20.00, B to 14.00: 130.00 to 128.00", AT_18, {}, { unitPrice: 14, ...x }, 128, [127, 128], []],
    ["order 4, invoice 5, B to 3: 130.00 to 145.00", FOUR, {}, { qty: 3 }, 145, [145, 146], [144]],
    ["loose pieces kept on a Case line, B to 4: 290.00 to 320.00, 60.00 of it loose", KEPT_ORDER, kept3(2), { qty: 4 }, 320, [260, 261], [259]],
  ])("I11 credit limit, %s: only a raise is refused", (_n, order, invoice, toB, total, saved, refused) =>
    limited(async () => {
      const s = await totalled(order, invoice);
      const { id: productId } = s.t.product;
      await h.prisma.productUnit.create({ data: { productId, tenantId: s.t.tenantId, label: "Case", factorToBase: 5, price: 100 } });
      return s;
    }, (s) => s.body(toB), total, saved, refused),
  600_000); // prettier-ignore

  type Sale = Awaited<ReturnType<typeof differs>>;
  /** A row only the invoice has: the fee of a returned check, or a charge added by hand. */
  const onInvoiceOnly = async (s: Sale, row: object = { description: "Returned check fee", systemKind: "NSF_FEE" }, fee = 35) => {
    await h.prisma.invoiceItem.create({ data: { tenantId: s.t.tenantId, invoiceId: s.id, qty: 1, unitPrice: 35, subtotal: 35, position: 9, ...row } as never });
    await h.prisma.invoice.update({ where: { id: s.id }, data: { subtotal: { increment: fee }, total: { increment: fee } } });
    return s;
  }; // prettier-ignore
  const withFee = async () => onInvoiceOnly(await totalled({}));
  const paidWithFee = async () => {
    const s = await withFee();
    await s.paid(100);
    return s;
  };
  const SEVEN = { qty: 7, subtotal: 140, deliveredQty: 7, invoicedQty: 7 };
  const draftCharge = async () =>
    onInvoiceOnly(await differs({}, {}, LATER_DRAFT), { description: "Delivery" });
  /** A on this invoice, B on its own; `money` pays B's. */
  const two = async (money = 0) => {
    const s = await ordered();
    const other = await split(s);
    const own = <T>(job: () => Promise<T>) => h.tenantCtx.run(s.t.tenantId, job);
    if (money) await own(() => h.invoicesService.recordPayment(other, { amount: money, method: "CASH" } as never, { by: recorderOf(s.t.admin, "STAFF") } as never));
    return { ...s, body: (_b?: object, toA: object = {}) => s.to(toA) } as unknown as Sale;
  }; // prettier-ignore
  const byMemo = async (s: Sale, invoiceId: string, amount: number) => {
    const { tenantId, customer } = s.t;
    const memo = await h.prisma.creditNote.create({ data: { tenantId, customerId: customer.id, creditNoteNumber: `CM-${tenantId}`, amount, status: "APPLIED" } as never });
    await h.prisma.invoicePayment.create({ data: { tenantId, invoiceId, method: "CREDIT_NOTE", amount, status: "PAID", creditNoteId: memo.id } as never });
    await h.prisma.invoice.update({ where: { id: invoiceId }, data: { status: amount < 65 ? "PARTIAL" : "PAID" } });
    return s;
  }; // prettier-ignore
  const feeAndMemo = async (amount: number) => {
    const s = await withFee();
    return byMemo(s, s.id, amount);
  };
  /** `two` with the fee on B's invoice (65.00); `memo` pays it. */
  const twoWithFee = async (memo = 0) => {
    const s = await two();
    const b = await h.prisma.invoice.findFirstOrThrow({ where: { orderId: s.orderId, id: { not: s.id } } });
    await onInvoiceOnly({ ...s, id: b.id });
    return memo ? byMemo(s, b.id, memo) : s;
  }; // prettier-ignore
  /** A sent 100.00, B paid 30.00, and a third invoice of the group, 20.00, still a draft. */
  const paidAndDraft = async () => {
    const s = await two(30);
    const { items: _i, ...first } = await s.t.stored(s.id);
    const b = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: s.orderId, unitPrice: 15 } });
    const price = { qty: 2, unitPrice: 10, subtotal: 20 };
    const { id: orderItemId } = await h.prisma.orderItem.create({ data: { ...b, id: undefined, ...price } as never });
    await h.prisma.order.update({ where: { id: s.orderId }, data: { subtotal: 150, total: 150 } });
    const c = await h.prisma.invoice.create({ data: { ...first, id: undefined, invoiceNumber: `${first.invoiceNumber}-C`, status: "DRAFT", sentAt: null, subtotal: 20, total: 20 } as never });
    await h.prisma.invoiceItem.create({ data: { tenantId: s.t.tenantId, invoiceId: c.id, orderItemId, productId: b.productId, description: "C", ...price } as never });
    return s;
  }; // prettier-ignore
  /** A paid 100.00, then cut to 90.00 (10.00 is the customer's credit); B 30.00 still a draft. */
  const cutAfterPaid = async () => {
    const s = await two();
    await s.paid(100);
    await s.t.edit(s.id, await s.body({}, { unitPrice: 18, ...x }), s.t.admin);
    await h.prisma.invoice.updateMany({ where: { orderId: s.orderId, id: { not: s.id } }, data: { status: "DRAFT", sentAt: null } });
    return s;
  }; // prettier-ignore
  const kept = async () => {
    const s = await totalled(KEPT_ORDER, kept3(2));
    await h.prisma.productUnit.create({ data: { productId: s.t.product.id, tenantId: s.t.tenantId, label: "Case", factorToBase: 5, price: 100 } });
    return s;
  }; // prettier-ignore
  const keptPaid = async () => {
    const s = await kept();
    await s.paid(290);
    return s;
  };
  const keptWithFee = async () => onInvoiceOnly(await kept());
  const toB = (change: object) => (s: Sale) => s.body(change);
  const toA = (unitPrice: number) => (s: Sale) => s.body({}, { unitPrice, ...x });
  it.each<[string, () => Promise<Sale>, (s: Sale) => Promise<object>, number, number[], number[]]>([
    ["1 fee, B 2 to 3", withFee, toB({ qty: 3 }), 180, [180, 180.01], [144, 145, 179.99]],
    ["2 fee, B 2 to 4", withFee, toB({ qty: 4 }), 195, [195, 195.01], [159, 160, 194.99]],
    ["3 fee, B to 10.00", withFee, toB({ unitPrice: 10, ...x }), 155, [100, 119, 120, 121], []],
    ["5 fee, 100.00 paid, B 2 to 3", paidWithFee, toB({ qty: 3 }), 180, [80, 80.01], [64, 65, 79.99]],
    ["6 the order holds more (170.00), B 2 to 3", () => totalled(SEVEN), toB({ qty: 3 }), 145, [145, 146], [131, 144]],
    ["7 two invoices, the first to 105.00", () => two(), toA(21), 105, [135, 136], [134]],
    ["7 two invoices, the first to 95.00", () => two(), toA(19), 95, [100, 120], []],
    ["8 the second paid, the first to 105.00", () => two(30), toA(21), 105, [105, 106], [104]],
    ["8 the second paid, the first to 95.00", () => two(30), toA(19), 95, [60, 90], []],
    ["9 a draft with a charge added by hand, B 2 to 3", draftCharge, toB({ qty: 3 }), 180, [180, 180.01], [144, 145, 179.99]],
    ["10 fee, a memo of 50.00 applied, B 2 to 3", () => feeAndMemo(50), toB({ qty: 3 }), 180, [130, 145, 160, 179], [129.99]],
    ["11 fee, a memo of 50.00 applied, B to 10.00", () => feeAndMemo(50), toB({ unitPrice: 10, ...x }), 155, [1], []],
    ["12 the second invoice with the fee, open, the first to 105.00", () => twoWithFee(), toA(21), 105, [170], [135, 169.99]],
    ["13 the second invoice with the fee, paid in full by a memo, the first to 105.00", () => twoWithFee(65), toA(21), 105, [105, 139], [104.99]],
    ["14 fee, loose pieces kept, B to 4", keptWithFee, toB({ qty: 4 }), 355, [295], [260, 294.99]],
    ["15 the second paid, the third a draft, the first to 105.00", paidAndDraft, toA(21), 105, [125], [124.99]],
    ["16 paid and cut to 90.00, back to 100.00 by its own credit, the second a draft", cutAfterPaid, toA(20), 100, [30], [29.99]],
    ["18 paid 290.00, 60.00 of it loose pieces kept, B to 4: 30.00 owed, less the 60.00 kept", keptPaid, toB({ qty: 4 }), 320, [1], []],
  ])("I14 credit limit, case %s: a raise is judged on what the customer owes after it", (_n, make, change, total, saved, refused) =>
    limited(make, change, total, saved, refused),
  600_000); // prettier-ignore

  /** Lines 140.00 and a returned-check fee of 25.00: the customer owes 165.00. */
  const jar = async () => {
    const s = await totalled({});
    await s.t.edit(s.id, await s.body({ unitPrice: 20, ...x }), s.t.admin);
    return onInvoiceOnly(s, { description: "Returned check fee", systemKind: "NSF_FEE", unitPrice: 25, subtotal: 25 }, 25);
  }; // prettier-ignore
  it.each<[string, (s: Sale) => Promise<object>, number, number[], number[]]>([
    ["jar 20.00 to 25.00", toA(25), 190, [190, 190.01], [175, 189.99]],
    ["a lower price", toA(18), 155, [100, 154.99], []],
    ["a note only", async (s) => ({ ...(await s.body({})), notes: "Call first" }), 165, [100, 164.99], []],
    ["one line up, one down", (s) => s.body({ unitPrice: 7.5, ...x }, { unitPrice: 25, ...x }), 165, [100, 164.99], []],
  ])("I16 credit limit, a returned-check fee is counted once in what the customer owes: %s", (_n, change, total, saved, refused) =>
    limited(jar, change, total, saved, refused),
  600_000); // prettier-ignore

  it.each<[string, number, object | null]>([
    ["at 20.00", 20, null],
    ["at 7.77", 7.77, null],
    ["at 20.00, the order one short", 20, { subtotal: 80 }],
    ["at 7.77, the order one short", 7.77, { subtotal: 31.08 }],
  ])("I14 credit limit, case 17: 8.25 % tax, one unit moved between two lines %s, the total the same to the cent: never refused", async (_n, unitPrice, short) => {
    const config = (h.orders as any).systemConfig;
    const untaxed = config.get;
    config.get = async (key: string) => (/taxRate/.test(key) ? "8.25" : null);
    try {
      for (const who of ["admin", "me"] as const) {
        const s = await differs({}); // eslint-disable-line no-await-in-loop
        await s.t.edit(s.id, await s.body({ unitPrice, ...x }, { unitPrice, ...x }), s.t.admin); // eslint-disable-line no-await-in-loop
        const { total } = await s.t.stored(s.id); // eslint-disable-line no-await-in-loop
        expect(Number(total)).toBe(unitPrice === 20 ? 151.55 : 58.88);
        if (short) {
          await h.prisma.orderItem.update({ where: { id: s.a.orderItemId! }, data: { ...FOUR, ...short } }); // eslint-disable-line no-await-in-loop
          const goods = Math.round(unitPrice * 600) / 100;
          const tax = Math.round(goods * 8.25) / 100;
          await h.prisma.order.update({ where: { id: s.orderId }, data: { subtotal: goods, tax, total: goods + tax } }); // eslint-disable-line no-await-in-loop
        }
        await h.prisma.customer.update({ where: { id: s.t.customer.id }, data: { creditLimit: 50 } }); // eslint-disable-line no-await-in-loop
        const shippedLines = [{ orderItemId: s.a.orderItemId, answer: "CAME_BACK" }];
        const body = { ...(await s.body({ qty: 3 }, { qty: 4 })), shippedLines }; // eslint-disable-line no-await-in-loop
        expect([who, await code(s.t.edit(s.id, body, s.t[who]))]).toEqual([who, "saved"]); // eslint-disable-line no-await-in-loop
        expect(Number((await s.t.stored(s.id)).total)).toBe(Number(total)); // eslint-disable-line no-await-in-loop
        await again(s, s.t[who]); // eslint-disable-line no-await-in-loop
      }
    } finally {
      config.get = untaxed;
    }
  }, 600_000); // prettier-ignore

  it("I12 buy 4 get 1, 10 on both, the invoice with 2 free and the order with none: the free units stay", async () => {
    const plain = (h.orders as any).promotionsService;
    const promo = { id: "p", type: "BUY_N_GET_M", value: 1, minQty: 4, scope: "ALL", category: null, productIds: [] };
    (h.orders as any).promotionsService = { activeForCatalog: async () => [promo] };
    const list = { priceType: "STANDARD" as const, originalPrice: null, overrideReason: null, overriddenBy: null };
    try {
      for (const [toB, toA, total, a] of [[{ qty: 3 }, {}, 205, [10, 20, 160]], [{}, { qty: 5 }, 110, [5, 20, 80]]] as const) {
        const s = await totalled({ ...list, qty: 10, subtotal: 200, deliveredQty: 10, invoicedQty: 10 }, { ...list, qty: 10, promoFreeUnits: 2, subtotal: 160 }); // eslint-disable-line no-await-in-loop
        const shippedLines = [{ orderItemId: s.a.orderItemId, answer: "CAME_BACK" }];
        await s.t.edit(s.id, { ...(await s.body(toB, toA)), ...("qty" in toA && { shippedLines }) }, s.t.admin); // eslint-disable-line no-await-in-loop
        expect([(await s.figures())[1], await s.lineA()]).toEqual([total, [a, a]]); // eslint-disable-line no-await-in-loop
        await again(s); // eslint-disable-line no-await-in-loop
      }
    } finally {
      (h.orders as any).promotionsService = plain;
    }
  }, 300_000); // prettier-ignore

  const TWO = {
    qty: 24,
    boxes: 2,
    pieces: 0,
    unitsPerBox: 12,
    unitPrice: 120,
    subtotal: 240,
    deliveredQty: 24,
    invoicedQty: 24,
  };
  const NO_SPLIT = { boxes: null, pieces: null, unitsPerBox: null, unitPrice: 120 };
  it.each<[string, object, object, number, number]>([
    ["27 pieces with no split, typed 24", { ...NO_SPLIT, qty: 27, subtotal: 270 }, { qty: 24 }, 270, 0],
    ["27 pieces with no split, typed 110.00", { ...NO_SPLIT, qty: 27, subtotal: 270 }, { unitPrice: 110, ...x }, 277.5, 3],
    ["a split that adds up to 24 beside a count of 27, typed 24", { ...NO_SPLIT, qty: 27, boxes: 2, pieces: 0, unitsPerBox: 12, subtotal: 270 }, { qty: 24 }, 270, 0],
    ["that same split, typed 110.00", { ...NO_SPLIT, qty: 27, boxes: 2, pieces: 0, unitsPerBox: 12, subtotal: 270 }, { unitPrice: 110, ...x }, 277.5, 3],
    ["3 boxes with no split, typed 2", { ...NO_SPLIT, qty: 3, subtotal: 360 }, { qty: 2 }, 270, 0],
  ])("I13 the order holds 2 boxes of 12, the invoice %s: pieces are never billed as boxes", async (_n, invoice, typed, total, off) => {
    const s = await totalled(TWO, invoice);
    await h.prisma.product.update({ where: { id: s.t.product.id }, data: { unitsPerBox: 12 } });
    const shelf = Number((await s.figures())[4]);
    const shippedLines = "qty" in typed && [{ orderItemId: s.a.orderItemId, answer: "CAME_BACK" }];
    await s.t.edit(s.id, { ...(await s.body({}, typed)), ...(shippedLines && { shippedLines }) }, s.t.admin);
    const [, bill, , order, now] = await s.figures();
    expect([bill, order, shelf - Number(now)]).toEqual([total, total, off]);
    await again(s);
  }, 180_000); // prettier-ignore

  it.each<[string, number | null, object | null, number, number]>([
    ["typed 24", 12, { qty: 24 }, 270, 0],
    ["typed 24", null, { qty: 24 }, 270, 0],
    ["only B changed", 12, null, 260, 0],
  ])("I15 27 pieces for 270.00 with no split, the order 24, no pack on either line, %s, the product's pack %s: as on master", async (_n, unitsPerBox, typed, total, off) => {
    const s = await totalled({ ...TWO, ...NO_SPLIT, qty: 24, subtotal: 240 }, { ...NO_SPLIT, qty: 27, subtotal: 270 });
    await h.prisma.product.update({ where: { id: s.t.product.id }, data: { unitsPerBox } });
    const shelf = Number((await s.figures())[4]);
    const shippedLines = typed && [{ orderItemId: s.a.orderItemId, answer: "CAME_BACK" }];
    const body = typed ? await s.body({}, typed) : await s.body({ unitPrice: 10, ...x });
    await s.t.edit(s.id, { ...body, ...(shippedLines && { shippedLines }) }, s.t.admin);
    const [, bill, , order, now] = await s.figures();
    expect([bill, order, shelf - Number(now)]).toEqual([total, total, off]);
    await again(s);
  }, 180_000); // prettier-ignore
});
