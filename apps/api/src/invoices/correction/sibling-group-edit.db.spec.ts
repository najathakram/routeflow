/**
 * IF-1S PR 8 (decision 2026-12-01, "Failing tests: PR 8 — sibling group"), real Postgres: a sale billed on the invoices
 * of ONE `invoiceGroupId` (a regulated split's standard + regulated pair) is edited from either sibling as ONE order
 * edit. Both siblings are restated in that transaction with their tokens checked there; every other sale with more than
 * one live invoice (partial bill, delivery batch, remainder bill, mixed or missing group) keeps the typed refusal.
 *
 * After PR 3 and before PR 8 every grouped case below is 409 INVOICE_SALE_HAS_SIBLINGS. The switch
 * (`invoice_edit_moves_stock`) reads "on" only for the tenants a case seeds with it.
 *
 * Every write case ends with the per-order parity: Σ the order's SALE rows (`ORDER:<orderId>`) per product =
 * -Σ pieces of max(qty, deliveredQty) over its lines.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-if1s8-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { AUDIT_ACTIONS } from "../../audit/audit-actions.constant";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { describeDb } from "../../common/testing/db-spec";
import { OFFICE_MARKED_NOTE } from "../../orders/office-evidence-completion";
import { orderStockReference } from "../../orders/order-stock";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";
import { saleRevisionOf } from "./sale-revision";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("IF-1S PR 8: a sibling group is one sale edit, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.deliveryBatch.deleteMany(w);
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
      await cleanupTenant(tenantId).catch(() => undefined); // never masks a test's own result
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /**
   * An office sale of 10 x A at $5 and 5 x B at $4, its create settle's SALE rows, and TWO SENT invoices, one per line
   * (A on `invoice`, B on `sibling`). Variants:
   *  - `group`: "same" (default; one `invoiceGroupId`), "none" (no group, as a partial bill or a remainder bill has),
   *    "differ" (two groups) or "mixed" (one grouped, one not);
   *  - `shipped`: DELIVERED with every line's delivered figure; default CONFIRMED, nothing delivered;
   *  - `paid`: a CASH payment of this much on EACH invoice;
   *  - `batch`: the sibling is a delivery batch's invoice;
   *  - `writtenOff`: the sibling is WRITTEN_OFF (still live: it bills the goods);
   *  - `regulated`: B is a tracked (SEPARATE_INVOICE) category line, booked on the sibling with a SALE row in the
   *    regulated sales ledger, so the regulated attach path of the re-sync really runs.
   */
  async function seed(
    opts: {
      group?: "same" | "none" | "differ" | "mixed";
      shipped?: boolean;
      paid?: number;
      batch?: boolean;
      writtenOff?: boolean;
      regulated?: boolean;
    } = {},
  ) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-if1s8-${RUN}-${tenantSeq}`, "sibling-group-edit.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `if1s8 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    h.switchOn.add(tenantId);
    // B1593 (R3): a sale edit on a PARTIAL or PAID invoice needs the IF-2a switch, so the paid rows seed it on
    await prisma.systemConfig.create({
      data: { tenantId, key: "invoices.correctIssued", value: "true" },
    });
    const user = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as any,
            tenantId,
          },
        })
      ).id;
    const buyer = await user("c", "CUSTOMER");
    const admin = await user("a", "TENANT_ADMIN");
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
    const category = opts.regulated
      ? await prisma.trackedCategory.create({
          data: { tenantId, name: `cat-${slug}`, invoiceTreatment: "SEPARATE_INVOICE" },
        })
      : null;
    const pA = await product("A", 5);
    const pB = await product("B", 4);
    if (category)
      await prisma.product.update({
        where: { id: pB.id },
        data: { trackedCategoryId: category.id },
      });
    const shipped = opts.shipped === true;
    const lines = [
      { product: pA, qty: 10, price: 5 },
      { product: pB, qty: 5, price: 4 },
    ];
    const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: shipped ? "DELIVERED" : "CONFIRMED",
        subtotal: total,
        total,
        tenantId,
      },
    });
    const items: { id: string }[] = [];
    for (const l of lines) {
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: l.product.id,
          status: shipped ? "DELIVERED" : "CONFIRMED",
          qty: l.qty,
          deliveredQty: shipped ? l.qty : 0,
          invoicedQty: l.qty,
          trackedCategoryId: category && l.product.id === pB.id ? category.id : null,
          unitPrice: l.price,
          subtotal: l.qty * l.price,
        },
      });
      items.push(li);
      if (shipped)
        await prisma.deliveryMutation.create({
          data: {
            tenantId,
            orderId: order.id,
            orderItemId: li.id,
            productId: l.product.id,
            routeRunStopId: null,
            driverId: null,
            type: "DELIVERED",
            quantityDelivered: l.qty,
            note: OFFICE_MARKED_NOTE,
          },
        });
    }
    await h.bookSale(
      tenantId,
      order.id,
      lines.map((l) => ({ productId: l.product.id, qty: l.qty })),
    );
    const batch = opts.batch
      ? await prisma.deliveryBatch.create({ data: { tenantId, customerId: customer.id } })
      : null;
    const groupA = randomUUID();
    const groupOf = (n: 1 | 2): string | null => {
      switch (opts.group ?? "same") {
        case "none":
          return null;
        case "differ":
          return n === 1 ? groupA : randomUUID();
        case "mixed":
          return n === 1 ? groupA : null;
        default:
          return groupA;
      }
    };
    const invoiceOf = async (n: 1 | 2) => {
      const l = lines[n - 1];
      const sum = l.qty * l.price;
      return prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-IF1S8-${RUN}-${tenantSeq}-${n}`,
          invoiceGroupId: groupOf(n),
          ...(n === 2 && batch ? { deliveryBatchId: batch.id } : {}),
          status: n === 2 && opts.writtenOff ? "WRITTEN_OFF" : opts.paid ? "PARTIAL" : "SENT",
          subtotal: sum,
          total: sum,
          items: {
            create: [
              {
                tenantId,
                orderItemId: items[n - 1].id,
                productId: l.product.id,
                description: l.product.name,
                qty: l.qty,
                unitPrice: l.price,
                subtotal: sum,
              },
            ],
          } as any,
        },
      });
    };
    const invoice = await invoiceOf(1);
    const sibling = await invoiceOf(2);
    if (category) {
      const row = await prisma.invoiceItem.findFirstOrThrow({ where: { invoiceId: sibling.id } });
      await prisma.regulatedSalesLedger.create({
        data: {
          tenantId,
          trackedCategoryId: category.id,
          entryType: "SALE",
          orderId: order.id,
          orderItemId: items[1].id,
          invoiceId: sibling.id,
          invoiceItemId: row.id,
          qty: 5,
          netSales: 20,
          soldAt: new Date(),
          periodBucket: new Date().toISOString().slice(0, 7),
        },
      });
    }
    if (opts.paid)
      for (const inv of [invoice, sibling])
        await prisma.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: inv.id,
            amount: opts.paid.toFixed(2),
            method: "CASH",
            status: "PAID",
          } as any,
        });
    const principal = (): JwtPayload =>
      ({
        sub: admin,
        username: `admin-${slug}`,
        role: "TENANT_ADMIN",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as JwtPayload;
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    return {
      tenantId,
      order,
      lineA: items[0],
      lineB: items[1],
      invoice,
      sibling,
      pA,
      pB,
      principal,
      baseline,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The invoice's stored lines as the edit screen sends them back, `change` applied per product. */
  async function linesOf(
    invoiceId: string,
    change: Record<string, { qty?: number; unitPrice?: number } | "REMOVE"> = {},
  ) {
    const rows = await h.prisma.invoiceItem.findMany({
      where: { invoiceId },
      orderBy: { id: "asc" },
    });
    return rows
      .filter((r) => change[r.productId ?? ""] !== "REMOVE")
      .map((r) => {
        const c = change[r.productId ?? ""];
        return {
          id: r.id,
          productId: r.productId,
          description: r.description,
          qty: Number(r.qty),
          unitPrice: Number(r.unitPrice),
          ...(c && c !== "REMOVE" ? c : {}),
        };
      });
  }
  const tokenOf = async (invoiceId: string) =>
    (
      await h.prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })
    ).updatedAt.toISOString();
  const patch = (s: Seeded, invoiceId: string, dto: Record<string, unknown>) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.invoicesService.update(invoiceId, dto as any, s.principal()),
    );
  const newRows = async (s: Seeded) =>
    (
      await h.prisma.stockMovement.findMany({
        where: { tenantId: s.tenantId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    ).slice(s.baseline);
  const onHand = async (productId: string) =>
    Number((await h.prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
  const lineOf = (id: string) => h.prisma.orderItem.findUniqueOrThrow({ where: { id } });
  const invoiceOf = (id: string) =>
    h.prisma.invoice.findUniqueOrThrow({ where: { id }, include: { items: true } });
  const payments = async (invoiceId: string) =>
    (await h.prisma.invoicePayment.findMany({ where: { invoiceId } })).map((p) => Number(p.amount));

  /** Σ SALE rows of `ORDER:<orderId>` per product = -Σ max(qty, deliveredQty) over the order's lines (pieces: no packs). */
  async function expectParity(s: Seeded) {
    const lines = await h.prisma.orderItem.findMany({ where: { orderId: s.order.id } });
    const sales = await h.prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId, reference: orderStockReference(s.order.id), type: "SALE" },
    });
    const products = new Set([...lines.map((l) => l.productId!), ...sales.map((m) => m.productId)]);
    for (const p of products) {
      const booked = lines
        .filter((l) => l.productId === p)
        .reduce((sum, l) => sum + Math.max(Number(l.qty), Number(l.deliveredQty ?? 0)), 0);
      const sold = sales
        .filter((m) => m.productId === p)
        .reduce((sum, m) => sum + Number(m.quantity), 0);
      expect({ product: p, sold }).toEqual({ product: p, sold: 0 - booked });
    }
  }
  const coded = (status: number, code: string, more: Record<string, unknown> = {}) =>
    expect.objectContaining({
      status,
      response: expect.objectContaining({ code, ...more }),
    });

  // --- the sibling group is one sale ---------------------------------------------------------------------------------

  it("grouped sale, A on the first sibling 10 to 8, not shipped: one +2 row, both siblings restated, payments on each kept", async () => {
    const s = await seed({ paid: 5 });
    const siblingBefore = await invoiceOf(s.sibling.id);
    const out: any = await patch(s, s.invoice.id, {
      items: await linesOf(s.invoice.id, { [s.pA.id]: { qty: 8 } }),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    }); // after PR 3: 409 INVOICE_SALE_HAS_SIBLINGS
    expect(out?.id).toBe(s.invoice.id);
    const rows = await newRows(s);
    expect(rows.map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }))).toEqual([
      { p: s.pA.id, type: "SALE", q: 2 },
    ]);
    expect(await onHand(s.pA.id)).toBe(92);
    expect(Number((await lineOf(s.lineA.id)).qty)).toBe(8);
    const edited = await invoiceOf(s.invoice.id);
    expect({ status: edited.status, total: Number(edited.total) }).toEqual({
      status: "PARTIAL",
      total: 40,
    });
    const sibling = await invoiceOf(s.sibling.id);
    expect({
      status: sibling.status,
      total: Number(sibling.total),
      qty: sibling.items.map((i) => Number(i.qty)),
      group: sibling.invoiceGroupId,
    }).toEqual({
      status: "PARTIAL",
      total: Number(siblingBefore.total),
      qty: [5],
      group: siblingBefore.invoiceGroupId,
    });
    expect(await payments(s.invoice.id)).toEqual([5]);
    expect(await payments(s.sibling.id)).toEqual([5]);
    await expectParity(s);
  }, 90_000);

  it("edit on one sibling leaves the other sibling's lines and total unchanged (edit from the second one)", async () => {
    const s = await seed();
    const firstBefore = await invoiceOf(s.invoice.id);
    await patch(s, s.sibling.id, {
      items: await linesOf(s.sibling.id, { [s.pB.id]: { qty: 3 } }),
      expectedUpdatedAt: await tokenOf(s.sibling.id),
    });
    const first = await invoiceOf(s.invoice.id);
    expect({ total: Number(first.total), qty: first.items.map((i) => Number(i.qty)) }).toEqual({
      total: Number(firstBefore.total),
      qty: [10],
    });
    const second = await invoiceOf(s.sibling.id);
    expect({ total: Number(second.total), qty: second.items.map((i) => Number(i.qty)) }).toEqual({
      total: 12,
      qty: [3],
    });
    const rows = await newRows(s);
    expect(rows.map((r) => ({ p: r.productId, q: Number(r.quantity) }))).toEqual([
      { p: s.pB.id, q: 2 },
    ]);
    await expectParity(s);
  }, 90_000);

  it("shipped 10, bill 8 on the first sibling, kept: 0 stock rows, delivered stays 10, the other sibling untouched", async () => {
    const s = await seed({ shipped: true });
    await patch(s, s.invoice.id, {
      items: await linesOf(s.invoice.id, { [s.pA.id]: { qty: 8 } }),
      shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect(await newRows(s)).toEqual([]);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 8, d: 10 });
    expect(Number((await invoiceOf(s.sibling.id)).total)).toBe(20);
    await expectParity(s);
  }, 90_000);

  it("W-2581: a cut plus the notes on one sibling: the notes on that one only, both restated, one +2 row", async () => {
    const s = await seed();
    await patch(s, s.invoice.id, {
      items: await linesOf(s.invoice.id, { [s.pA.id]: { qty: 8 } }),
      notes: "this one",
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    const [edited, other] = [await invoiceOf(s.invoice.id), await invoiceOf(s.sibling.id)];
    expect([edited.notes, other.notes]).toEqual(["this one", null]);
    expect([Number(edited.total), Number(other.total)]).toEqual([40, 20]);
    expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual([2]);
    await expectParity(s);
  }, 90_000);

  it("a sibling edited after the editor loaded it: 409 INVOICE_STALE, 0 rows (the sibling's token is checked in the transaction)", async () => {
    const s = await seed();
    const siblingToken = await tokenOf(s.sibling.id);
    await new Promise((r) => setTimeout(r, 20));
    await h.prisma.invoice.update({ where: { id: s.sibling.id }, data: { notes: "touched" } });
    const revision = saleRevisionOf(
      {
        invoiceId: s.invoice.id,
        expectedUpdatedAt: await tokenOf(s.invoice.id),
        reason: null,
        siblings: [{ invoiceId: s.sibling.id, expectedUpdatedAt: siblingToken }],
      },
      [],
    );
    await expect(revision.assertCurrent(h.prisma)).rejects.toEqual(coded(409, "INVOICE_STALE"));
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  it("guard: removing every line of one sibling is 409 ORDER_EDIT_EMPTIES_INVOICE, 0 rows, nothing restated", async () => {
    const s = await seed();
    await expect(
      patch(s, s.sibling.id, {
        items: await linesOf(s.sibling.id, { [s.pB.id]: "REMOVE" }),
        expectedUpdatedAt: await tokenOf(s.sibling.id),
      }),
    ).rejects.toEqual(coded(409, "ORDER_EDIT_EMPTIES_INVOICE"));
    expect(await newRows(s)).toEqual([]);
    expect(Number((await lineOf(s.lineB.id)).qty)).toBe(5);
    expect(Number((await invoiceOf(s.sibling.id)).total)).toBe(20);
  }, 90_000);

  // --- everything else with more than one live invoice stays refused ------------------------------------------------------

  it.each([
    ["no group (a partial bill or a remainder bill)", { group: "none" as const }],
    ["two different groups", { group: "differ" as const }],
    ["one grouped, one not", { group: "mixed" as const }],
    ["a delivery batch's invoice in the group", { batch: true }],
  ])(
    "guard: %s keeps the typed refusal, 0 rows",
    async (_name, opts) => {
      const s = await seed(opts);
      const update = jest.spyOn(h.orders, "updateOrderItems");
      await expect(
        patch(s, s.invoice.id, {
          items: await linesOf(s.invoice.id, { [s.pA.id]: { qty: 8 } }),
          expectedUpdatedAt: await tokenOf(s.invoice.id),
        }),
      ).rejects.toEqual(
        coded(409, "INVOICE_SALE_HAS_SIBLINGS", {
          orderId: s.order.id,
          path: `/orders/${s.order.id}`,
        }),
      );
      expect(await newRows(s)).toEqual([]);
      expect(update).toHaveBeenCalledTimes(0);
      expect(Number((await lineOf(s.lineA.id)).qty)).toBe(10);
    },
    90_000,
  );

  it.each([
    ["not delivered", false, "INVOICE_ALREADY_WRITTEN_OFF"],
    ["delivered", true, "LINE_ALREADY_DELIVERED"],
  ])(
    "guard: a WRITTEN_OFF sibling (regulated line on it), sale %s, refuses the whole sale naming that invoice: 0 rows, the written-off invoice and its ledger row untouched",
    async (_name, shipped, code) => {
      const s = await seed({ writtenOff: true, regulated: true, shipped });
      const ledger = () => h.prisma.regulatedSalesLedger.count({ where: { tenantId: s.tenantId } });
      const before = await invoiceOf(s.sibling.id);
      await expect(
        patch(s, s.invoice.id, {
          items: await linesOf(s.invoice.id, { [s.pA.id]: { qty: 8 } }),
          expectedUpdatedAt: await tokenOf(s.invoice.id),
        }),
      ).rejects.toMatchObject({
        status: 409,
        response: { code },
        message: expect.stringContaining(`Invoice ${s.sibling.invoiceNumber} was written off`),
      });
      expect(await newRows(s)).toEqual([]);
      expect(Number((await lineOf(s.lineA.id)).qty)).toBe(10);
      expect(await ledger()).toBe(1);
      const after = await invoiceOf(s.sibling.id);
      expect(after.status).toBe("WRITTEN_OFF");
      expect(after.items.map((i) => i.orderItemId)).toEqual(before.items.map((i) => i.orderItemId));
      expect(Number(after.total)).toBe(Number(before.total));
    },
    90_000,
  );

  it("invoice.revised on the edited sibling carries the stock lines; the other sibling's row says which edit restated it", async () => {
    const s = await seed();
    await patch(s, s.invoice.id, {
      items: await linesOf(s.invoice.id, { [s.pA.id]: { qty: 8 } }),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    const revised = (invoiceId: string) =>
      h.prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, action: AUDIT_ACTIONS.INVOICE_REVISED, entityId: invoiceId },
      });
    const edited = await revised(s.invoice.id);
    expect(edited).toHaveLength(1);
    expect((edited[0].meta as any).stock).toEqual([{ productId: s.pA.id, pieces: 2 }]);
    const other = await revised(s.sibling.id);
    expect(other).toHaveLength(1);
    expect((other[0].meta as any).editedInvoiceId).toBe(s.invoice.id);
  }, 90_000);
});
