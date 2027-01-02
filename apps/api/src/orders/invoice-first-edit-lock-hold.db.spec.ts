/**
 * IF-1S PR 3 (decision 2026-12-01, timing gate), real Postgres: an invoice-led sale edit restates the invoice INSIDE the
 * order edit's transaction, after the stock settle has taken the Product rows. So the restatement lengthens the product
 * lock hold, and a counter sale of a shared product waits behind it. These two tests bound that wait.
 *
 * - The hold is bounded by the number of statements the edit's transaction sends from its first product lock to its
 *   commit (W-3655: milliseconds are noise on a shared CI runner). The milliseconds are still measured from outside and
 *   printed: a poller tries `FOR UPDATE NOWAIT` on one of the edit's products every few ms on its own connection; the
 *   hold is the span between the first and the last refused try (plus one poll step).
 * - The counter sale is modelled by its stock write (one transaction through `applyStockMovements`, with the house 5 s
 *   lock timeout and tx budget), started while the edit holds the product: it must land after waiting. Its wrong value is
 *   the lock timeout (55P03, which the counter endpoint answers as 503 LOCK_UNAVAILABLE).
 *
 * Stop rule (decision): if either test cannot be met, stop and report to the lead; the restatement is not moved after
 * commit. Collected only by jest.db.config.js. SAFETY: throwaway `qa-if1s3l-<run>-<n>` tenants approved by
 * `assertTestTenant`; `afterAll` deletes exactly the tenants this run created.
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

import { MovementType } from "@prisma/client";
import { randomUUID } from "crypto";
import { Client } from "pg";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { STOCK_TX_OPTIONS } from "../common/product-locks";
import { applyStockMovements } from "../inventory/stock-movements";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;
const LINES = 50;
const POLL_MS = 5;
// Guards the product lock hold: a counter sale of the same product waits while these run (363 today: 113 + 5 per line),
// so one new query per line under the lock (+50) must fail here. Raise it only on purpose.
// W-3505 added 8 (each line records its own stock), the same 8 at 5, 50 and 200 lines: 138, 363 and 1,113 statements.
const MAX_STATEMENTS_UNDER_LOCK = 363;

/** What the locking transaction's own connection sent, first product row lock to COMMIT (the NOWAIT poller is not it). */
function statementsUnderLock(sent: jest.SpyInstance): string[] {
  const texts: string[] = sent.mock.calls.map(([q]: any[]) => (typeof q === "string" ? q : q.text));
  const first = texts.findIndex((t) => /"Product"[^;]*FOR (NO KEY )?UPDATE(?! NOWAIT)/.test(t));
  const own = texts.filter(
    (_, i) => i >= first && sent.mock.contexts[i] === sent.mock.contexts[first],
  );
  const commit = own.findIndex((t) => t.startsWith("COMMIT"));
  return first < 0 || commit < 0 ? [] : own.slice(0, commit + 1);
}

describeDb("IF-1S PR 3: an invoice-led edit's product lock hold, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;

  /** Exactly the tenant's rows, in FK order (the tenant was approved by `assertTestTenant` when it was made). In the spec, as
   * orders/invoice-led-edit.db.spec.ts does: the delete-site and ledger-writer census walks never count a spec file. */
  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedFiling.deleteMany(w);
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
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
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** A CONFIRMED (not shipped) sale of 50 lines x 10, its create settle, and ONE SENT invoice billing every line. */
  async function seed() {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(
      `qa-if1s3l-${RUN}-${tenantSeq}`,
      "invoice-first-edit-lock-hold.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `if1s3l ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    h.switchOn.add(tenantId);
    const user = (tag: string, role: string) =>
      prisma.user.create({
        data: {
          email: `${tag}-${slug}@example.invalid`,
          username: `${tag}-${slug}`,
          role: role as any,
          tenantId,
        },
      });
    const buyer = await user("c", "CUSTOMER");
    const admin = await user("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: { userId: buyer.id, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const products: { id: string; name: string }[] = [];
    for (let k = 0; k < LINES; k += 1)
      // eslint-disable-next-line no-await-in-loop
      products.push(
        await prisma.product.create({
          data: { name: `P${k} ${slug}`, unit: "ea", pricePerUnit: 2, currentStock: 100, tenantId },
        }),
      );
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: "CONFIRMED",
        subtotal: LINES * 20,
        total: LINES * 20,
        tenantId,
      },
    });
    const lines: { id: string; productId: string | null }[] = [];
    for (const p of products)
      // eslint-disable-next-line no-await-in-loop
      lines.push(
        await prisma.orderItem.create({
          data: {
            tenantId,
            orderId: order.id,
            productId: p.id,
            status: "CONFIRMED",
            qty: 10,
            invoicedQty: 10,
            unitPrice: 2,
            subtotal: 20,
          },
        }),
      );
    await h.bookSale(
      tenantId,
      order.id,
      products.map((p) => ({ productId: p.id, qty: 10 })),
    );
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-IF1S3L-${RUN}-${tenantSeq}`,
        status: "SENT",
        subtotal: LINES * 20,
        total: LINES * 20,
        items: {
          create: lines.map((l, k) => ({
            tenantId,
            orderItemId: l.id,
            productId: products[k].id,
            description: products[k].name,
            qty: 10,
            unitPrice: 2,
            subtotal: 20,
          })),
        } as any,
      },
      include: { items: true },
    });
    const actor = {
      sub: admin.id,
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    return { tenantId, order, invoice, products, actor, baseline };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** Every line 10 -> 8 (not shipped: one +2 row per product), as PATCH /invoices/:id sends it. */
  const editAll = (s: Seeded) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.invoicesService.update(
        s.invoice.id,
        {
          items: s.invoice.items.map((it) => ({
            id: it.id,
            productId: it.productId,
            description: it.description,
            qty: 8,
            unitPrice: 2,
          })),
          expectedUpdatedAt: s.invoice.updatedAt.toISOString(),
        } as any,
        s.actor,
      ),
    );

  /** One NOWAIT try on its own transaction (its own pooled connection): true while another tx holds the row. */
  const heldNow = (s: Seeded, productId: string) =>
    h.tenantCtx
      .run(s.tenantId, () =>
        h.prisma.$transaction(
          (tx) => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${productId} FOR UPDATE NOWAIT`,
        ),
      )
      .then(
        () => false,
        () => true,
      );

  it("50-line invoice-led edit sends a bounded number of statements under its product locks", async () => {
    const s = await seed();
    const watched = s.products[LINES - 1].id; // the last product the settle locks (id order is not rank order: any one works)
    const held: number[] = [];
    let done = false;
    const poller = (async () => {
      while (!done) {
        const t = Date.now();
        // eslint-disable-next-line no-await-in-loop
        if (await heldNow(s, watched)) held.push(t);
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    })();
    const sent = jest.spyOn(Client.prototype, "query");
    const started = Date.now();
    await editAll(s).finally(() => {
      done = true;
    }); // today: 409 ORDER_LINKED, nothing held
    await poller;
    const statements = statementsUnderLock(sent).length;
    sent.mockRestore();
    const total = Date.now() - started;
    const hold = held.length ? held[held.length - 1] - held[0] + POLL_MS : 0;
    // One greppable line in the CI log (stderr: shown whatever the reporter or --silent does), pass or fail.
    process.stderr.write(
      `[IF1S-PR3-LOCK-HOLD] hold=${hold}ms tries=${held.length} edit=${total}ms statements=${statements} (limit ${MAX_STATEMENTS_UNDER_LOCK})
`,
    );
    expect(await h.prisma.stockMovement.count({ where: { tenantId: s.tenantId } })).toBe(
      s.baseline + LINES,
    );
    expect(statements).toBeGreaterThan(0); // 0: no product lock or no COMMIT seen, so nothing was counted
    expect(statements).toBeLessThanOrEqual(MAX_STATEMENTS_UNDER_LOCK);
  }, 120_000);

  it("counter sale of a shared product during the edit lands after waiting (its stock write, 5 s lock timeout)", async () => {
    const s = await seed();
    const shared = s.products[0].id;
    let done = false;
    let counter: Promise<unknown> | null = null;
    const watcher = (async () => {
      while (!done && !counter) {
        // eslint-disable-next-line no-await-in-loop
        if (await heldNow(s, shared)) {
          // The counter sale's stock write for 1 x the shared product, started while the edit holds it.
          counter = h.tenantCtx.run(s.tenantId, () =>
            h.prisma.$transaction(
              (tx) =>
                applyStockMovements(tx, s.tenantId, [
                  {
                    productId: shared,
                    type: MovementType.SALE,
                    quantity: -1,
                    reference: `COUNTER:${randomUUID()}`,
                    notes: "counter sale during an invoice-led edit",
                  },
                ]),
              STOCK_TX_OPTIONS,
            ),
          );
          break;
        }
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 2));
      }
    })();
    await editAll(s).finally(() => {
      done = true;
    }); // today: 409 ORDER_LINKED
    await watcher;
    expect(counter).not.toBeNull(); // the edit really held the shared product while the counter sale came in
    await expect(counter).resolves.toBeDefined(); // wrong value: 55P03 lock timeout (503 LOCK_UNAVAILABLE)
    // 100 - 10 (create) + 2 (the edit) - 1 (the counter sale)
    expect(
      Number((await h.prisma.product.findUniqueOrThrow({ where: { id: shared } })).currentStock),
    ).toBe(91);
  }, 120_000);
});
