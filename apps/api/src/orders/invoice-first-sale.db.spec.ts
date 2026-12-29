/**
 * IF-1S.7 PR 7a (money, API only), real Postgres: an invoice-led business saves a sale as a DRAFT order + DRAFT invoice with
 * NO stock moved (`asDraft`), and the finalize promotes it once (stock is taken there), delivers it, and sends its invoice,
 * resumable by the Idempotency-Key, under ONE advisory lock family (`invoice-first-sale`, keyed tenant + key) so two parallel
 * first submits of one key never both resume it.
 *
 * Cases: (1) 20 parallel same-key drafts -> one order, one invoice, no stock; (2) a draft moves no stock; (3) finalize
 * promotes once and a second finalize (and 20 parallel ones) resumes with no second stock row or send; (4) a crash mid-run
 * resumes (after the promote; before the invoice); (5) `asDraft` on a business that is not invoice-led is a 400 (a plain sale
 * rings exactly as before); (6) the restriction-override ack is required at finalize (the draft never stamps it); (7) finalize refuses
 * an unknown key and an ordinary sale; (14) W-1805: a saved draft finishes with the switch off; (8) W-1806: the finalize restamps a draft saved days ago onto the finalize
 * day (Net 30 counts from it, money untouched) through the real update, EXCEPT an invoice that holds a regulated SALE row,
 * which keeps its issue date so it still equals the ledger row's soldAt (the ledger is append-only).
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-if1s7a-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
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

import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "./invoice-first-sale";
import { assertInvoiceFirstSaleDoor } from "./invoice-first-sale-gate";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("IF-1S.7 7a: invoice-first sale (draft, then a keyed finalize), real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedFiling.deleteMany(w);
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.buyerPaymentRequest.deleteMany(w);
    await h.prisma.creditNoteItem.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
    await h.prisma.systemConfig.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.returnItem.deleteMany(w);
    await h.prisma.return.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.customer.deleteMany(w);
    await h.prisma.product.deleteMany(w);
    await h.prisma.trackedCategory.deleteMany(w);
    await h.prisma.user.deleteMany(w);
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** A tenant (switch on unless `on: false`), an operator, one customer and two products (100 on hand, $5 and $4). */
  async function seed(opts: { on?: boolean } = {}) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-if1s7a-${RUN}-${tenantSeq}`, "invoice-first-sale.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `if1s7a ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (opts.on !== false) h.switchOn.add(tenantId);
    const mk = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as never,
            tenantId,
          },
        })
      ).id;
    const buyer = await mk("c", "CUSTOMER");
    const operatorId = await mk("o", "OPERATOR");
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const product = (tag: string, price: number) =>
      prisma.product.create({
        data: {
          name: `${tag} ${slug}`,
          unit: "ea",
          pricePerUnit: price,
          currentStock: 100,
          tenantId,
        },
      });
    const pA = await product("A", 5);
    const pB = await product("B", 4);
    const user = {
      sub: operatorId,
      username: "operator",
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const inTenant = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    const items = [
      { productId: pA.id, qty: 3 },
      { productId: pB.id, qty: 2 },
    ];
    const dto = (key: string, extra: Record<string, unknown> = {}) =>
      ({
        customerId: customer.id,
        items,
        deliveredNow: false,
        idempotencyKey: key,
        asDraft: true,
        ...extra,
      }) as never;
    const draft = (key: string, extra: Record<string, unknown> = {}) =>
      inTenant(() => draftInvoiceFirstSale(h.orders, dto(key, extra), user));
    const finalize = (key: string, ack: Record<string, unknown> = {}) =>
      inTenant(() => finalizeInvoiceFirstSale(h.orders, user, key, ack));
    const productIds = [pA.id, pB.id];
    const orders = (key: string) =>
      prisma.order.findMany({ where: { tenantId, idempotencyKey: key } });
    const invoicesOf = (orderId: string) =>
      prisma.invoice.findMany({ where: { tenantId, orderId }, orderBy: { createdAt: "asc" } });
    const moves = () =>
      prisma.stockMovement.findMany({ where: { tenantId, productId: { in: productIds } } });
    const onHand = async () =>
      (
        await prisma.product.findMany({
          where: { id: { in: productIds } },
          orderBy: { name: "asc" },
        })
      ).map((p) => Number(p.currentStock));
    return {
      tenantId,
      customerId: customer.id,
      items,
      productIds,
      user,
      inTenant,
      draft,
      finalize,
      orders,
      invoicesOf,
      moves,
      onHand,
    };
  }

  it("(1) 20 parallel first submits of one key write ONE draft order and ONE draft invoice, and no stock", async () => {
    const t = await seed();
    const key = `if1s7a-${randomUUID()}`;
    // The invariant is ONE sale per key, not 20 successes: the lock pool is small on purpose, so a loser may be refused.
    const settled = await Promise.allSettled(Array.from({ length: 20 }, () => t.draft(key)));
    const retryable = (e: any) =>
      (e?.status === 503 && e.response?.code === "LOCK_UNAVAILABLE") ||
      (e?.status === 409 && e.response?.code === "CONCURRENT_UPDATE");
    const unexpected = settled.filter((r) => r.status === "rejected" && !retryable(r.reason));
    expect(unexpected).toEqual([]);
    const refused = settled.filter((r) => r.status === "rejected").length;
    // each refused call, retried once, returns the same sale
    const retried: any[] = [];
    for (let i = 0; i < refused; i++) retried.push(await t.draft(key)); // eslint-disable-line no-await-in-loop
    const answers = [
      ...settled.flatMap((r) => (r.status === "fulfilled" ? [r.value as any] : [])),
      ...retried,
    ];
    expect(answers).toHaveLength(20);

    const stored = await t.orders(key);
    expect(stored).toHaveLength(1);
    expect(stored[0].status).toBe("DRAFT");
    const invoices = await t.invoicesOf(stored[0].id);
    expect(invoices).toHaveLength(1);
    expect(invoices[0].status).toBe("DRAFT");
    expect(new Set(answers.map((r) => r.id))).toEqual(new Set([invoices[0].id]));
    expect(await t.moves()).toHaveLength(0);
    expect(await t.onHand()).toEqual([100, 100]);

    // Stock rows appear only after the finalize: one per line.
    await t.finalize(key);
    expect(await t.moves()).toHaveLength(2);
    expect(await t.onHand()).toEqual([97, 98]);
  }, 120_000);

  it("(2) a draft moves no stock: DRAFT order, DRAFT invoice billing every line; asDraft with deliveredNow is a 400", async () => {
    const t = await seed();
    const key = `if1s7a-${randomUUID()}`;
    const invoice: any = await t.draft(key);

    const [order] = await t.orders(key);
    expect(order.status).toBe("DRAFT");
    expect(order.deliveredAt).toBeNull();
    expect(invoice.status).toBe("DRAFT");
    expect(invoice.orderId).toBe(order.id);
    expect(Number(invoice.total)).toBe(23); // 3 x 5 + 2 x 4
    expect(Number(order.total)).toBe(23);
    expect(await t.moves()).toHaveLength(0);
    expect(await t.onHand()).toEqual([100, 100]);
    const lines = await h.prisma.orderItem.findMany({ where: { orderId: order.id } });
    expect(lines.map((l) => Number(l.invoicedQty)).sort()).toEqual([2, 3]);
    // 7b fix 4: a draft is never delivered on the spot: the pair is a 400 and writes nothing.
    const bad = `if1s7b-${randomUUID()}`;
    await expect(t.draft(bad, { deliveredNow: true })).rejects.toMatchObject({
      status: 400,
      response: { code: "ORDER_DRAFT_CANNOT_DELIVER_NOW" },
    });
    expect(await t.orders(bad)).toHaveLength(0);
  }, 60_000);

  it("(3) finalize promotes once (stock there), delivers, sends; the same key again resumes with no second row or send", async () => {
    const t = await seed();
    const key = `if1s7a-${randomUUID()}`;
    await t.draft(key);

    const first: any = await t.finalize(key);
    const [order] = await t.orders(key);
    expect(order.status).toBe("DELIVERED");
    expect(first.status).toBe("SENT");
    expect(await t.moves()).toHaveLength(2);
    expect(await t.onHand()).toEqual([97, 98]);
    const sentAt = (await t.invoicesOf(order.id))[0].sentAt;

    const second: any = await t.finalize(key);
    expect(second.id).toBe(first.id);
    expect(await t.moves()).toHaveLength(2);
    expect(await t.onHand()).toEqual([97, 98]);
    expect((await t.invoicesOf(order.id)).map((i) => i.sentAt)).toEqual([sentAt]);
    expect(await t.invoicesOf(order.id)).toHaveLength(1);

    // 20 parallel finalizes of a second draft: one promote, one stock set, one send.
    const key2 = `if1s7a-${randomUUID()}`;
    await t.draft(key2);
    const storm = await Promise.allSettled(Array.from({ length: 20 }, () => t.finalize(key2)));
    const refused = storm.filter((r) => r.status === "rejected"); // a loser may be refused (503 / 409): retry it once
    const again = await Promise.all(refused.map(() => t.finalize(key2)));
    const all = [...storm.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])), ...again];
    expect(all).toHaveLength(20);
    expect(new Set(all.map((r: any) => r.id)).size).toBe(1);
    expect(await t.moves()).toHaveLength(4);
    expect(await t.onHand()).toEqual([94, 96]);
  }, 120_000);

  it("(4) a crash mid-run resumes: after the promote (no delivery yet) and before any invoice (a bare DRAFT order)", async () => {
    const t = await seed();
    // (a) promoted, then the process died: order PENDING with stock taken, invoice still DRAFT.
    const keyA = `if1s7a-${randomUUID()}`;
    await t.draft(keyA);
    const [orderA] = await t.orders(keyA);
    await t.inTenant(() =>
      h.orders.changeStatus(orderA.id, { status: "PENDING" }, t.user, { silent: true }),
    );
    expect(await t.moves()).toHaveLength(2);
    const doneA: any = await t.finalize(keyA);
    expect(doneA.status).toBe("SENT");
    expect((await t.orders(keyA))[0].status).toBe("DELIVERED");
    expect(await t.moves()).toHaveLength(2); // the promote's rows only, never a second set

    // (b) the draft order committed and the invoice step never ran (storedSaleState: DRAFT, no invoice = incomplete).
    const keyB = `if1s7a-${randomUUID()}`;
    await t.inTenant(() =>
      h.orders.create(
        {
          customerId: t.customerId,
          items: [{ productId: t.productIds[0], qty: 1 }],
          status: "DRAFT",
          idempotencyKey: keyB,
        } as never,
        t.user,
        { skipAutoMerge: true, invoiceFirstDraft: true }, // the marker commits with the order, so the crash left it
      ),
    );
    const [orderB] = await t.orders(keyB);
    expect(await t.invoicesOf(orderB.id)).toHaveLength(0);
    const doneB: any = await t.finalize(keyB);
    expect(doneB.status).toBe("SENT");
    expect(await t.invoicesOf(orderB.id)).toHaveLength(1);
    expect((await t.orders(keyB))[0].status).toBe("DELIVERED");
    expect(await t.moves()).toHaveLength(3);
  }, 120_000);

  it("(5) a business that is not invoice-led: asDraft is a 400 and writes nothing; a plain sale rings exactly as before", async () => {
    const t = await seed({ on: false });
    const keyA = `if1s7a-${randomUUID()}`;
    await expect(t.draft(keyA, { asDraft: true })).rejects.toMatchObject({
      status: 400,
      response: { code: "FEATURE_MODE" },
    });
    expect(await t.orders(keyA)).toHaveLength(0);
    expect(await t.moves()).toHaveLength(0);

    // the controller sends a sale without asDraft to createSale untouched
    const keyB = `if1s7a-${randomUUID()}`;
    const plain: any = await t.inTenant(() =>
      h.orders.createSale(
        { customerId: t.customerId, items: t.items, deliveredNow: true, idempotencyKey: keyB },
        t.user,
      ),
    );
    const [order] = await t.orders(keyB);
    expect(order.status).toBe("DELIVERED");
    expect(plain.status).toBe("SENT");
    expect(await t.invoicesOf(order.id)).toHaveLength(1);
    expect(await t.moves()).toHaveLength(2); // stock taken at the sale
    expect(await t.onHand()).toEqual([97, 98]);
  }, 120_000);

  it("(6) the restriction-override ack is required at finalize (the draft never stamps it) and is carried to the judge", async () => {
    const t = await seed();
    const key = `if1s7a-${randomUUID()}`;
    await t.draft(key); // a draft is never judged

    const seen: unknown[] = [];
    jest.spyOn(h.orders.sellingRestrictions, "assertLinesSellable").mockImplementation((async (
      a: any,
    ) => {
      if (a.channel !== "STAFF" || !a.ack) return undefined; // the invoice billing's own judge carries no ack
      seen.push(a.ack);
      if (!a.ack.warningHash)
        throw new ConflictException({ code: "RESTRICTION_WARNING", warningHash: "h1" });
      return undefined;
    }) as never);

    await expect(t.finalize(key)).rejects.toMatchObject({ status: 409 });
    expect((await t.orders(key))[0].status).toBe("DRAFT");
    expect(await t.moves()).toHaveLength(0);

    const ack = {
      warningHash: "h1",
      restrictionOverrides: [{ lineKey: "l:x", reason: "Licensed buyer" }],
    };
    const done: any = await t.finalize(key, ack);
    expect(done.status).toBe("SENT");
    expect(seen.at(-1)).toMatchObject({ warningHash: "h1" });
    expect(await t.moves()).toHaveLength(2);
  }, 120_000);

  it("(9) 7b fix 2: a cancel that lands between the promote and the delivery wins: 409, the order stays CANCELLED", async () => {
    const t = await seed();
    const key = `if1s7b-${randomUUID()}`;
    await t.draft(key);
    const real = h.orders.changeStatus.bind(h.orders) as (...a: unknown[]) => Promise<unknown>;
    jest.spyOn(h.orders, "changeStatus").mockImplementation((async (...a: unknown[]) => {
      const done = await real(...a);
      const [id, dto, user] = a as [string, { status: string }, unknown];
      if (dto.status === "PENDING") await real(id, { status: "CANCELLED" }, user, { silent: true });
      return done;
    }) as never);
    await expect(t.finalize(key)).rejects.toMatchObject({
      status: 409,
      response: { code: "COUNTER_SALE_ORDER_CHANGED" },
    });
    const [order] = await t.orders(key);
    expect(order.status).toBe("CANCELLED");
    expect(order.deliveredAt).toBeNull(); // the guarded write wrote nothing
    expect(await t.onHand()).toEqual([100, 100]); // the promote's stock came back with the cancel
    const invoices = await t.invoicesOf(order.id);
    expect(invoices.length).toBeGreaterThan(0);
    expect(invoices.map((i) => i.status)).toEqual(invoices.map(() => "VOID")); // the draft's invoice voided, none sent
    expect(invoices.map((i) => i.sentAt)).toEqual(invoices.map(() => null));
  }, 120_000);

  it("(10) 7b fix 1: a draft writes ONE order.invoice-first-draft audit row for its order (a replay no second); an ordinary sale none", async () => {
    const t = await seed();
    const marker = () =>
      h.prisma.auditLog.findMany({
        where: { tenantId: t.tenantId, action: "order.invoice-first-draft" },
      });
    const key = `if1s7b-${randomUUID()}`;
    await t.draft(key);
    await t.draft(key); // a replay of the same key
    const [order] = await t.orders(key);
    expect((await marker()).map((r) => [r.entityType, r.entityId])).toEqual([["Order", order.id]]);
    const plain = `if1s7b-${randomUUID()}`;
    await t.inTenant(() =>
      h.orders.createSale(
        {
          customerId: t.customerId,
          items: t.items,
          deliveredNow: false,
          idempotencyKey: plain,
        } as never,
        t.user,
      ),
    );
    expect(await marker()).toHaveLength(1); // the ordinary sale left no marker
  }, 120_000);

  it("(8) 7b fix 1: finalize refuses a keyed ordinary sale (PENDING, with its DRAFT invoice): 409, no stock, delivery or send", async () => {
    const t = await seed();
    const key = `if1s7b-${randomUUID()}`;
    await t.inTenant(() =>
      h.orders.createSale(
        {
          customerId: t.customerId,
          items: t.items,
          deliveredNow: false,
          idempotencyKey: key,
        } as never,
        t.user,
      ),
    );
    const [order] = await t.orders(key);
    expect(order.status).toBe("PENDING");
    const movesBefore = (await t.moves()).length;
    await expect(t.finalize(key)).rejects.toMatchObject({
      status: 409,
      response: { code: "COUNTER_SALE_KEY_CONFLICT" },
    });
    expect((await t.orders(key))[0].status).toBe("PENDING");
    expect(await t.moves()).toHaveLength(movesBefore);
    expect((await t.invoicesOf(order.id)).map((i) => i.status)).toEqual(["DRAFT"]);
  }, 120_000);

  it("(11) 7b fix 1: a keyed DRAFT with a DRAFT invoice but NO marker is refused; the same draft made by the wrapper finalizes", async () => {
    const t = await seed();
    const unmarked = `if1s7b-${randomUUID()}`;
    await t.inTenant(() =>
      h.orders.createSale(
        {
          customerId: t.customerId,
          items: t.items,
          deliveredNow: false,
          asDraft: true,
          idempotencyKey: unmarked,
        } as never,
        t.user, // createSale directly: no wrapper, so no invoiceFirstDraft option and no marker row
      ),
    );
    const [order] = await t.orders(unmarked);
    expect(order.status).toBe("DRAFT");
    expect(await t.invoicesOf(order.id)).toHaveLength(1);
    await expect(t.finalize(unmarked)).rejects.toMatchObject({
      status: 409,
      response: { code: "COUNTER_SALE_KEY_CONFLICT" },
    });
    expect((await t.orders(unmarked))[0].status).toBe("DRAFT");
    expect(await t.moves()).toHaveLength(0);

    const marked = `if1s7b-${randomUUID()}`;
    await t.draft(marked); // the wrapper: the marker is written with the order
    const done: any = await t.finalize(marked);
    expect(done.status).toBe("SENT");
  }, 120_000);

  it("(7) finalize refuses an unknown key (404) and, on a business that is not invoice-led, an ordinary sale (nothing delivered)", async () => {
    const t = await seed();
    await expect(t.finalize(`if1s7a-${randomUUID()}`)).rejects.toMatchObject({ status: 404 });

    const off = await seed({ on: false });
    const key = `if1s7a-${randomUUID()}`;
    // an ordinary PENDING sale under the key, rung the way the controller rings a sale without asDraft (a draft is a 400
    // on this business since the 7a review round, case 5)
    await off.inTenant(() =>
      h.orders.createSale(
        { customerId: off.customerId, items: off.items, deliveredNow: false, idempotencyKey: key },
        off.user,
      ),
    );
    const moved = (await off.moves()).length;
    await expect(off.finalize(key)).rejects.toMatchObject({
      status: 409,
      response: { code: "COUNTER_SALE_KEY_CONFLICT" },
    });
    expect((await off.orders(key))[0].status).toBe("PENDING");
    expect(await off.moves()).toHaveLength(moved);
  }, 120_000);

  it("(14) W-1805: a saved draft finishes after the switch went off (stock once, delivered, sent once); a new draft is 400", async () => {
    const t = await seed();
    const key = `if1s7a-${randomUUID()}`;
    await t.draft(key);
    h.switchOn.delete(t.tenantId);

    await expect(t.draft(`if1s7a-${randomUUID()}`)).rejects.toMatchObject({
      status: 400,
      response: { code: "FEATURE_MODE" },
    });
    // the Billing door, over the real rows: only the draft this user saved opens it
    const colleague = await h.prisma.user.create({
      data: {
        email: `b-${t.tenantId}@example.invalid`,
        username: `b-${t.tenantId}`,
        role: "OPERATOR",
        tenantId: t.tenantId,
      },
    });
    const theirs = `if1s7a-${randomUUID()}`;
    const ordinary = `if1s7a-${randomUUID()}`;
    h.switchOn.add(t.tenantId);
    await t.inTenant(() =>
      draftInvoiceFirstSale(
        h.orders,
        {
          customerId: t.customerId,
          items: t.items,
          deliveredNow: false,
          idempotencyKey: theirs,
          asDraft: true,
        } as never,
        { ...t.user, sub: colleague.id },
      ),
    );
    await t.inTenant(() =>
      h.orders.createSale(
        {
          customerId: t.customerId,
          items: t.items,
          deliveredNow: false,
          idempotencyKey: ordinary,
        } as never,
        t.user,
      ),
    );
    h.switchOn.delete(t.tenantId);
    const door = (k: string) =>
      t.inTenant(() =>
        assertInvoiceFirstSaleDoor(
          {
            permissions: {
              mode: () => "live",
              hasAny: async (_u: unknown, groups: readonly string[]) => groups.includes("FINANCE"),
              effective: async () => ({ groups: [], version: 1 }),
            } as never,
            featureConfig: h.orders.featureConfig,
            prisma: h.prisma,
          },
          t.user,
          k,
        ),
      );
    await expect(door(key)).resolves.toBeUndefined();
    await expect(door(theirs)).rejects.toMatchObject({ status: 403 });
    await expect(door(ordinary)).rejects.toMatchObject({ status: 403 });

    const send = jest.spyOn(h.orders.invoicesService, "send");
    const before = (await t.moves()).length;
    const onHand = await t.onHand();
    const done: any = await t.finalize(key);
    expect(done.status).toBe("SENT");
    await t.finalize(key); // a replay resumes: nothing taken or sent again
    expect(send).toHaveBeenCalledTimes(1);
    const [order] = await t.orders(key);
    expect(order.status).toBe("DELIVERED");
    expect(await t.invoicesOf(order.id)).toHaveLength(1);
    expect(await t.moves()).toHaveLength(before + 2);
    expect(await t.onHand()).toEqual([onHand[0] - 3, onHand[1] - 2]);
  }, 120_000);

  it("(15) finalize asks for a business in context, as the other doors do", async () => {
    const t = await seed();
    const key = `if1s7a-${randomUUID()}`;
    await t.draft(key);
    const [drafted] = await t.orders(key);
    await t.inTenant(() =>
      h.orders.changeStatus(drafted.id, { status: "PENDING" } as never, t.user, { silent: true }),
    );

    await expect(finalizeInvoiceFirstSale(h.orders, t.user, key)).rejects.toMatchObject({
      status: 403,
      response: { code: "TENANT_CONTEXT_REQUIRED" },
    });
    expect((await t.orders(key))[0].status).toBe("PENDING");
    expect((await t.invoicesOf(drafted.id)).map((i) => i.status)).toEqual(["DRAFT"]);
  }, 120_000);

  it("(8) W-1806: finalize restamps a draft saved 20 days ago (Net 30 from the finalize day); a regulated sibling keeps its issue date = its ledger soldAt", async () => {
    const t = await seed();
    const { prisma } = h;
    const cat = await prisma.trackedCategory.create({
      data: {
        tenantId: t.tenantId,
        name: `Excise ${RUN}`,
        taxType: "EXCISE_PER_UNIT",
        rate: 0.5,
        priceIncludesTax: false,
      },
    });
    const excise = await prisma.product.create({
      data: {
        name: `Cigar ${RUN}`,
        unit: "ea",
        pricePerUnit: 8,
        currentStock: 100,
        trackedCategoryId: cat.id,
        tenantId: t.tenantId,
      },
    });
    const key = `if1s7a-${randomUUID()}`;
    await t.draft(key, { items: [...t.items, { productId: excise.id, qty: 1 }] });
    const [order] = await t.orders(key);
    expect(await t.invoicesOf(order.id)).toHaveLength(2); // the standard invoice and its regulated -R1 sibling
    const held = await prisma.regulatedSalesLedger.findMany({
      where: { tenantId: t.tenantId, orderId: order.id, entryType: "SALE" },
    });
    const regulatedId = held[0].invoiceId as string;
    const standardId = (await t.invoicesOf(order.id)).find((i) => i.id !== regulatedId)!.id;
    const day = (offset: number) => {
      const d = new Date();
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCDate(d.getUTCDate() + offset);
      return d;
    };
    const dayStr = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    // the draft was saved 20 days ago: the dates AND the excise row's soldAt were booked on that day
    await prisma.invoice.updateMany({
      where: { orderId: order.id },
      data: { issueDate: day(-20), dueDate: day(10), paymentTermsLabel: "Net 30" },
    });
    await prisma.regulatedSalesLedger.updateMany({
      where: { tenantId: t.tenantId, orderId: order.id },
      data: { soldAt: day(-20) },
    });
    const money = (rows: Array<{ id: string; total: unknown; subtotal: unknown }>) =>
      rows.map((i) => [i.id, Number(i.total), Number(i.subtotal)]);
    const moneyBefore = money(await t.invoicesOf(order.id));

    await t.finalize(key);

    const after = await t.invoicesOf(order.id);
    const std = after.find((i) => i.id === standardId)!;
    const reg = after.find((i) => i.id === regulatedId)!;
    expect([dayStr(day(0)), dayStr(new Date())]).toContain(dayStr(std.issueDate)); // onto the finalize day
    expect(dayStr(std.dueDate)).toBe(dayStr(new Date(+std.issueDate! + 30 * 86_400_000))); // Net 30 from it
    // the regulated sibling is NOT restamped: its issue date still equals the ledger row's soldAt day
    const sold = await prisma.regulatedSalesLedger.findMany({
      where: { tenantId: t.tenantId, invoiceId: regulatedId, entryType: "SALE" },
    });
    expect(dayStr(reg.issueDate)).toBe(dayStr(day(-20)));
    expect(dayStr(reg.issueDate)).toBe(dayStr(sold[0].soldAt));
    expect(dayStr(reg.dueDate)).toBe(dayStr(day(10))); // exactly as on master
    expect(after.every((i) => i.status === "SENT")).toBe(true);
    expect(money(after)).toEqual(moneyBefore); // no money field moved
  }, 120_000);

  it("(11) R-2543: a label no rule reads (Due on receipt, Net 0, NET 7) never overrides the stored due date at finalize: it keeps its typed gap", async () => {
    for (const label of ["Due on receipt", "Net 0", "NET 7"]) {
      const t = await seed();
      const { prisma } = h;
      const key = `if1s7a-${randomUUID()}`;
      await t.draft(key);
      const [order] = await t.orders(key);
      const day = (offset: number) => {
        const d = new Date();
        d.setUTCHours(0, 0, 0, 0);
        d.setUTCDate(d.getUTCDate() + offset);
        return d;
      };
      const dayStr = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
      // saved 20 days ago with a due date typed 8 days later; the stored label is one termDays cannot read
      await prisma.invoice.updateMany({
        where: { orderId: order.id },
        data: { issueDate: day(-20), dueDate: day(-12), paymentTermsLabel: label },
      });

      await t.finalize(key);

      const after = await t.invoicesOf(order.id);
      expect(after.length).toBeGreaterThan(0);
      for (const inv of after) {
        const issued = dayStr(inv.issueDate)!;
        expect([dayStr(day(0)), dayStr(new Date())]).toContain(issued); // onto the finalize day
        expect(dayStr(inv.dueDate)).toBe(dayStr(new Date(+inv.issueDate! + 8 * 86_400_000))); // the 8-day gap, not Net 30
      }
    }
  }, 240_000);

  it("(12) W-1855: an invoice-first draft never prints Order #N: no business default notes stores null, a default stores the default", async () => {
    const { prisma } = h;
    const none = await seed();
    const keyNone = `if1s7a-${randomUUID()}`;
    await none.draft(keyNone);
    const [orderNone] = await none.orders(keyNone);
    const noneInvoices = await none.invoicesOf(orderNone.id);
    expect(noneInvoices.length).toBeGreaterThan(0);
    expect(noneInvoices.map((i) => i.notes)).toEqual(noneInvoices.map(() => null)); // master: "Order #<n>"

    const withDefault = await seed();
    await prisma.tenantConfig.upsert({
      where: { tenantId: withDefault.tenantId },
      update: { invoiceNotes: "Thank you from Acme" },
      create: { tenantId: withDefault.tenantId, invoiceNotes: "Thank you from Acme" },
    });
    const keyDefault = `if1s7a-${randomUUID()}`;
    await withDefault.draft(keyDefault);
    const [orderDefault] = await withDefault.orders(keyDefault);
    const defaultInvoices = await withDefault.invoicesOf(orderDefault.id);
    expect(defaultInvoices.map((i) => i.notes)).toEqual(
      defaultInvoices.map(() => "Thank you from Acme"),
    );
  }, 120_000);

  it("(13) W-1855 R-2651: void an invoice-first sale's invoice, then create from order: no Order #N; an ordinary order keeps it", async () => {
    const invoices = h.orders.invoicesService;
    const t = await seed();
    const key = `if1s7a-${randomUUID()}`;
    await t.draft(key);
    await t.finalize(key);
    const [order] = await t.orders(key);
    const [sent] = await t.invoicesOf(order.id);
    await t.inTenant(() => invoices.voidInvoice(sent.id, t.user));
    // POST /invoices/from-order (invoices.controller.ts) calls createInvoiceFromOrder with no overrides
    await t.inTenant(() => invoices.createInvoiceFromOrder(order.id));
    const rebuilt = (await t.invoicesOf(order.id)).filter((i) => i.status !== "VOID");
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt[0].notes).toBeNull(); // before the fix: "Order #<n>"

    // guard: an ordinary sale (no invoice-first marker) still prints its order number
    const plainTenant = await seed({ on: false });
    const plainKey = `if1s7a-${randomUUID()}`;
    await plainTenant.inTenant(() =>
      h.orders.createSale(
        {
          customerId: plainTenant.customerId,
          items: plainTenant.items,
          deliveredNow: true,
          idempotencyKey: plainKey,
        },
        plainTenant.user,
      ),
    );
    const [plainOrder] = await plainTenant.orders(plainKey);
    const [plainInvoice] = await plainTenant.invoicesOf(plainOrder.id);
    expect(plainInvoice.notes).toBe(`Order #${plainOrder.orderNumber}`);
  }, 120_000);

  it("(15) W-2627: under deposit-collect-at-order a saved draft stays a DRAFT, tells nobody and keeps the typed note", async () => {
    const t = await seed();
    await h.prisma.customer.update({
      where: { id: t.customerId },
      data: { defaultDepositPercent: "30.00" },
    });
    const invoices = h.orders.invoicesService as any;
    jest
      .spyOn(invoices.systemConfig, "get")
      .mockImplementation(async (key: unknown) =>
        key === "invoice.depositCollectAtOrder" ? "true" : null,
      );
    const send = jest.spyOn(invoices, "send");
    const key = `if1s7a-${randomUUID()}`;
    await t.draft(key, { notes: "Leave at the back door" });
    const [order] = await t.orders(key);
    const [draft] = await t.invoicesOf(order.id);
    expect(draft.status).toBe("DRAFT"); // master: SENT
    expect(send).not.toHaveBeenCalled();
    expect(Number(draft.depositPercent)).toBe(30);
    expect(draft.notes).toBe("Leave at the back door"); // master: null
    expect(await t.moves()).toHaveLength(0);

    await t.finalize(key);
    const [issued] = await t.invoicesOf(order.id);
    expect(issued).toMatchObject({ id: draft.id, status: "SENT", notes: "Leave at the back door" });
  }, 120_000);
});
