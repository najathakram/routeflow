/**
 * W-1854 customer-path proof, real Postgres, end to end on a test tenant (the customer's own case): create a New-sale
 * invoice (the invoice-first sale: draft, then finalize delivers it and sends the invoice), Revert to draft, then Change
 * customer. It ends 200 with Order.customerId and Invoice.customerId both moved and ONE `invoice.customer-changed` audit row.
 * On master the same move is refused 409 ORDER_LINKED.
 * Collected only by jest.db.config.js. Throwaway `qa-w1854n-<run>-<n>` tenant (`assertTestTenant`), acme dummy data.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "../orders/invoice-first-sale";
import { buildInvoiceLedHarness } from "./correction/testing/invoice-led-db-harness";
import { InvoiceCustomerMove } from "./invoice-customer-move";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "W-1854: a New-sale invoice, sent, reverted to draft, then moved to another customer",
  () => {
    let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
    let tenantId: string;

    beforeAll(async () => {
      h = await buildInvoiceLedHarness();
      await warmLockPool("order-merge", 2);
    }, 120_000);

    afterAll(async () => {
      const swallow = () => undefined;
      if (tenantId) {
        const w = { where: { tenantId } };
        const p = h.prisma;
        for (const t of [
          p.regulatedSalesLedger,
          p.auditLog,
          p.buyerPaymentRequest,
          p.systemConfig,
          p.stockMovement,
          p.deliveryMutation,
          p.invoicePayment,
          p.invoiceItem,
        ])
          await (t as any).deleteMany(w).catch(swallow);
        await p.invoice.updateMany({ ...w, data: { deliveryBatchId: null } }).catch(swallow);
        await p.deliveryBatch.deleteMany(w).catch(swallow);
        await p.invoice.deleteMany(w).catch(swallow);
        for (const t of [p.orderRevision, p.orderItem, p.order, p.customer, p.product, p.user])
          await (t as any).deleteMany(w).catch(swallow);
        await p.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
      await h?.prisma.$disconnect();
    }, 120_000);

    it("ends 200 with Order.customerId and Invoice.customerId both moved and one audit row", async () => {
      const { prisma } = h;
      const slug = assertTestTenant(
        `qa-w1854n-${RUN}-1`,
        "invoice-customer-move.new-sale.db.spec.ts",
      );
      tenantId = (await prisma.tenant.create({ data: { slug, name: `w1854n ${slug}` } })).id;
      h.switchOn.add(tenantId); // the invoice-first (New sale) switch
      const mkUser = async (tag: string, role: string) =>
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
      const mkCustomer = async (tag: string) =>
        (
          await prisma.customer.create({
            data: {
              userId: await mkUser(tag, "CUSTOMER"),
              businessName: `Acme ${tag}`,
              contactName: "Tester",
              tenantId,
            },
          })
        ).id;
      const a = await mkCustomer("a");
      const b = await mkCustomer("b");
      const operatorId = await mkUser("op", "OPERATOR");
      const product = await prisma.product.create({
        data: { name: `Widget ${slug}`, unit: "ea", pricePerUnit: 5, currentStock: 100, tenantId },
      });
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

      // create the New sale, deliver it, send it
      const key = `w1854-${randomUUID()}`;
      await inTenant(() =>
        draftInvoiceFirstSale(
          h.orders,
          {
            customerId: a,
            items: [{ productId: product.id, qty: 3 }],
            deliveredNow: false,
            idempotencyKey: key,
            asDraft: true,
          } as never,
          user,
        ),
      );
      const sent: any = await inTenant(() => finalizeInvoiceFirstSale(h.orders, user, key, {}));
      expect(sent.status).toBe("SENT");
      const invoiceId: string = sent.id;
      const orderId = (await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } }))
        .orderId!;
      expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
        "DELIVERED",
      );

      // Revert to draft, then Change customer
      await inTenant(() => h.invoicesService.revertInvoiceToDraft(invoiceId));
      const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      expect(row.status).toBe("DRAFT");
      const mover = new InvoiceCustomerMove(
        h.prisma,
        { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) } as never,
        { assertLinesSellable: jest.fn().mockResolvedValue(undefined) } as never,
        { can: async () => false } as never,
        { assertAuthorizedOrThrow: async () => undefined } as never,
      );
      const moved: any = await inTenant(() =>
        mover.move(
          invoiceId,
          {
            customerId: b,
            expectedUpdatedAt: row.updatedAt.toISOString(),
            reason: "wrong account",
          } as never,
          user,
        ),
      );
      expect(moved.customerId).toBe(b);
      expect(
        (await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).customerId,
      ).toBe(b);
      expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).customerId).toBe(b);
      expect(
        await prisma.auditLog.count({
          where: { tenantId, action: "invoice.customer-changed", entityId: invoiceId },
        }),
      ).toBe(1);
    }, 120_000);
  },
);
