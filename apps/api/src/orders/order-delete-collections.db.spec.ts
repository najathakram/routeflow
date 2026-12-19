/**
 * W-2358, real Postgres: `OrdersService.deleteOrder` hard-deletes the order's unpaid issued invoices through
 * `deleteOrderInvoice`. An invoice that was reminded carries a CONTACT entry and may carry a follow-up state, both RESTRICT
 * foreign keys to Invoice, so the delete died as a raw P2003 (500). The contact log is account history: the delete detaches
 * the entry (invoiceId null, still on the customer) and drops the invoice's follow-up state.
 * Rows are seeded through the real FollowUpService; the empty state row is a raw insert. Throwaway `qa-w2358o-*` tenant
 * (`assertTestTenant`), dummy data. Collected only by `jest.db.config.js`.
 */
jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { FollowUpService } from "../collections/follow-up.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { buildDbOrdersService } from "../common/testing/orders-service-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "W-2358: deleteOrder keeps a reminded invoice's contact log, detached (real Postgres)",
  () => {
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let orders: any;
    let followUp: FollowUpService;
    let tenantId = "";
    let userId = "";
    let customerId = "";
    const slug = assertTestTenant(`qa-w2358o-${RUN}`, "order-delete-collections.db.spec.ts");

    const operator = (): JwtPayload =>
      ({
        sub: userId,
        username: `op-${RUN}`,
        role: "OPERATOR",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as JwtPayload;

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      followUp = new FollowUpService(prisma);
      orders = buildDbOrdersService(prisma, tenantCtx);
      orders.creditNotes = { ...orders.creditNotes, previewOrderCreditRelease: async () => [] };
      orders.commissionEngine = { removeInvoiceCommission: async () => undefined };
      tenantId = (await prisma.tenant.create({ data: { slug, name: `w2358 ${slug}` } })).id;
      userId = (
        await prisma.user.create({
          data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
        })
      ).id;
      customerId = (
        await prisma.customer.create({
          data: { userId, businessName: `c ${slug}`, contactName: `c ${slug}`, tenantId },
        })
      ).id;
    }, 120_000);

    afterAll(async () => {
      const swallow = () => undefined;
      const where = { where: { tenantId } };
      await prisma.collectionEntry.deleteMany(where).catch(swallow);
      await prisma.invoiceFollowUpState.deleteMany(where).catch(swallow);
      await prisma.customerCollectionState.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } }).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      await prisma?.$disconnect();
    }, 120_000);

    it("deleting an order whose sent invoice was reminded keeps the contact, detached", async () => {
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId,
          orderNumber: `ORD-W2358-${RUN}`,
          subtotal: 100,
          tax: 0,
          total: 100,
          status: "DELIVERED",
        } as any,
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId: order.id,
          invoiceNumber: `INV-W2358O-${RUN}`,
          status: "SENT",
          subtotal: 100,
          taxAmount: 0,
          total: 100,
        },
      });
      await tenantCtx.run(tenantId, () =>
        followUp.logContact("staff-1", { customerId, invoiceId: invoice.id, channel: "EMAIL" }),
      );
      await prisma.invoiceFollowUpState.create({ data: { tenantId, invoiceId: invoice.id } });
      expect(await prisma.collectionEntry.count({ where: { invoiceId: invoice.id } })).toBe(1);
      expect(await prisma.invoiceFollowUpState.count({ where: { invoiceId: invoice.id } })).toBe(1);

      // Today (claim): invoice.delete trips the RESTRICT FKs -> a raw P2003 (500), the order and invoice stay.
      await tenantCtx.run(tenantId, () => orders.deleteOrder(order.id, operator()));

      expect(await prisma.order.findUnique({ where: { id: order.id } })).toBeNull();
      expect(await prisma.invoice.findUnique({ where: { id: invoice.id } })).toBeNull();
      const entries = await prisma.collectionEntry.findMany({ where: { tenantId } });
      expect(entries).toHaveLength(1);
      expect(entries[0].invoiceId).toBeNull();
      expect(entries[0].customerId).toBe(customerId);
      expect(await prisma.invoiceFollowUpState.count({ where: { tenantId } })).toBe(0);
    }, 120_000);
  },
);
