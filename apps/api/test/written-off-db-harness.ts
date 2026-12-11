import { Logger } from "@nestjs/common";
import { randomUUID } from "crypto";
import type { PaymentMethod } from "@prisma/client";
import { PrismaService } from "../src/prisma/prisma.service";
import { TenantContextService } from "../src/tenant/tenant-context.service";
import { CreditNotesService } from "../src/credit-notes/credit-notes.service";
import { OrdersService } from "../src/orders/orders.service";
import { InvoicesService } from "../src/invoices/invoices.service";
import { NumberingService } from "../src/import/numbering.service";
import { requireLocalDatabaseUrl } from "../src/common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../scripts/lib/test-tenants.cjs");

/**
 * W-1797 (real Postgres): ONE place for the written-off DB specs' world. Real InvoicesService, CreditNotesService and
 * OrdersService on one connected PrismaService (Object.create bypasses Nest DI; collaborators that only react after a
 * write answer with a no-op), plus seeds that build every fixture through the REAL writers: `writeOff` for the
 * WRITTEN_OFF state, so the event ledger is the one the product writes. Every tenant is a throwaway `qa-w1797-*` slug.
 */
export const RUN = randomUUID().slice(0, 8);

export async function buildWrittenOffWorld(file: string) {
  requireLocalDatabaseUrl();
  const tenantCtx = new TenantContextService();
  const prisma = new PrismaService(tenantCtx);
  await prisma.$connect();
  const anyMethod = new Proxy(
    {},
    { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
  );
  const quiet = new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === "then" || typeof prop === "symbol" ? undefined : async () => undefined,
    },
  );
  const gateway = { emitInvoiceUpdated: jest.fn(), emitOrderStatusChanged: jest.fn() };
  const commissionEngine = { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) };
  const ledger = { settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0 }) };
  const creditNotes = new CreditNotesService(
    prisma,
    anyMethod as any,
    anyMethod as any,
    commissionEngine as any,
    anyMethod as any,
  );
  const invoices: InvoicesService = Object.assign(Object.create(InvoicesService.prototype), {
    prisma,
    creditNotes,
    ledger,
    gateway,
    commissionEngine,
    sellingRestrictions: { assertLinesSellable: async () => undefined },
    // W-1903: the bounce fee invoice reserves a real number and reads the default terms (null config = Net 30)
    numbering: new NumberingService(prisma),
    systemConfig: { get: async () => null },
    logger: new Logger("w1797-invoices"),
  });
  const orders: OrdersService = Object.assign(Object.create(OrdersService.prototype), {
    prisma,
    creditNotes,
    invoicesService: invoices,
    gateway: anyMethod,
    authGuard: anyMethod,
    sellingRestrictions: anyMethod,
    notifications: quiet,
    messaging: quiet,
    logger: new Logger("w1797-orders"),
  });
  const tenantIds: string[] = [];
  let seq = 0;

  async function cleanup() {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      for (const m of [
        "counterDayClose",
        "invoiceWriteOffEvent",
        "creditNoteApplyBlock",
        "stockMovement",
        "invoicePayment",
        "advancePayment",
        "auditLog",
        "creditNoteItem",
        "creditNote",
        "invoiceItem",
        "invoice",
        "orderItem",
        "order",
        "product",
        "customer",
        "numberingSequence",
        "systemConfig",
        "tenantConfig",
        "user",
      ] as const)
        await (prisma as any)[m].deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma.$disconnect();
  }

  /** A tenant, customer, operator and (optionally) an order with one stocked product line. */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(`qa-w1797-${RUN}-${seq}-${label}`, file);
    const tenant = await prisma.tenant.create({ data: { slug, name: `w1797 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const jwt = {
      sub: user.id,
      username: slug,
      role: "OPERATOR" as any,
      status: "ACTIVE" as any,
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    let n = 0;
    const run = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);

    /** An order with a product line, stock 10, and one invoice (`total`, `tax`). */
    async function invoiceWithOrder(total: number, tax = 0, status: any = "SENT") {
      n += 1;
      const product = await prisma.product.create({
        data: {
          tenantId,
          name: `P ${slug} ${n}`,
          unit: "each",
          pricePerUnit: 50,
          currentStock: 10,
        },
      });
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderNumber: `ORD-W1797-${RUN}-${seq}-${n}`,
          subtotal: total - tax,
          tax,
          total,
          status: "CONFIRMED",
        } as any,
      });
      const item = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          name: product.name,
          qty: 2,
          unitPrice: 50,
          subtotal: total - tax,
        } as any,
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-W1797-${RUN}-${seq}-${n}`,
          status,
          subtotal: total - tax,
          taxAmount: tax,
          total,
        },
      });
      return { order, item, product, invoice };
    }
    async function pay(
      invoiceId: string,
      amount: number,
      method: PaymentMethod = "CHECK",
      extra: Record<string, unknown> = {},
    ) {
      n += 1;
      return prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId,
          amount,
          method,
          status: "PAID",
          paymentNumber: `PAY-W1797-${RUN}-${seq}-${n}`,
          ...(method === "CHECK" ? { checkStatus: "RECORDED" } : {}),
          ...extra,
        } as any,
      });
    }
    /** A second customer of the tenant (a merge survivor, an other-customer payment row). */
    async function newCustomer(label: string) {
      n += 1;
      const u = await prisma.user.create({
        data: {
          email: `${slug}-${n}@example.invalid`,
          username: `${slug}-${n}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      return prisma.customer.create({
        data: { userId: u.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
      });
    }
    const writeOff = (invoiceId: string) =>
      run(() => invoices.writeOff(invoiceId, { reason: "uncollectable" }, user.id));
    const events = async (invoiceId: string) => {
      const rows = await prisma.invoiceWriteOffEvent.findMany({ where: { invoiceId } });
      return rows.reduce((s, r) => Math.round((s + Number(r.amount)) * 100) / 100, 0);
    };
    const refusal = async (p: Promise<unknown>) => {
      const e: any = await p.then(
        () => null,
        (x: unknown) => x,
      );
      return { status: e?.getStatus?.(), body: e?.getResponse?.(), raw: e };
    };
    return {
      tenantId,
      user,
      customer,
      jwt,
      run,
      invoiceWithOrder,
      newCustomer,
      pay,
      writeOff,
      events,
      refusal,
    };
  }
  return { prisma, tenantCtx, invoices, orders, creditNotes, gateway, seed, cleanup };
}
