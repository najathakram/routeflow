/* eslint-disable @typescript-eslint/no-explicit-any -- hand-wired services over a loose client */
import { randomUUID } from "crypto";
import { UserRole, type InvoiceStatus, type PaymentMethod } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { InvoicesService } from "../../invoices/invoices.service";
import { saveNotesAlone, type NotesEdit } from "../note-alone";
import { orderStockReference } from "../order-stock";
import { OrdersService } from "../orders.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

/**
 * One order with its invoice and payments, saved through the REAL OrdersService, InvoicesService and CreditNotesService
 * over `MemoryPrisma`. Acme figures only: a line of 10 at 10.00 = 100.00.
 * The caller jest.mock()s notifications.service, invoice-pdf.service and storage/compress.util first (ESM-only chains).
 */
export interface Pay {
  amount: number;
  method?: PaymentMethod;
  status?: "PAID" | "PENDING";
}
export interface WorldOptions {
  delivered?: boolean;
  payments?: Pay[];
  /** A deposit invoice (50%). */
  deposit?: boolean;
  /** The invoice's own status, when it isn't what its payments say. */
  invoiceStatus?: InvoiceStatus;
  /** A second, unpaid invoice on the order. */
  secondInvoice?: boolean;
  /** The invoice bills a delivery batch. */
  batch?: boolean;
  /** The line holds this discount. */
  less?: number;
  taxRate?: number;
  shippingFee?: number;
  /** On a driver's run in progress. */
  onRun?: boolean;
  /** The invoice-first switch. */
  led?: boolean;
}

const money = (v: unknown) => roundMoney(Number(v ?? 0));

export function saleWorlds(
  prisma: any,
  run: <T>(tenantId: string, fn: () => Promise<T>) => Promise<T>,
  /** The invoice-first switch's setting key, for a world with `led`. */
  ledKey?: string,
) {
  const anyMethod: any = new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : jest.fn().mockResolvedValue(undefined),
    },
  );
  const led = new Set<string>();
  const taxRates = new Map<string, number>();
  const tenants: string[] = [];
  const logged: string[] = [];
  const log = (m: unknown) => void logged.push(String(m));
  const logger = { log: () => undefined, debug: () => undefined, warn: log, error: log };
  const featureConfig = {
    getEffectiveMode: async (tenantId: string, key: string) =>
      key === ledKey && led.has(tenantId) ? "on" : "unset",
  };
  const systemConfig = {
    get: async (key: string) =>
      key === "settings.taxRate" ? (taxRates.get(prisma.getTenantId())?.toString() ?? null) : null,
    getAll: async () => ({}),
  };
  const commissionEngine = {
    syncInvoiceCommissionSafe: async () => undefined,
    syncOrderInvoices: async () => undefined,
    removeInvoiceCommission: async () => undefined,
  };
  const creditNotes = new CreditNotesService(
    ...([
      prisma,
      anyMethod,
      anyMethod,
      commissionEngine,
      anyMethod,
    ] as unknown as ConstructorParameters<typeof CreditNotesService>),
  );
  const ledger = {
    writeSaleEntries: async () => undefined,
    settleRegulatedLedger: async () => ({ written: 0, amendedPeriod: null }),
  };
  const invoicesService: any = Object.assign(Object.create(InvoicesService.prototype), {
    ...{ prisma, creditNotes, commissionEngine, ledger, featureConfig, systemConfig, logger },
    ...{ gateway: anyMethod, authority: { can: async () => false } },
  });
  const orders: any = Object.assign(Object.create(OrdersService.prototype), {
    ...{ prisma, creditNotes, commissionEngine, ledger, featureConfig, systemConfig, logger },
    ...{ gateway: anyMethod, notifications: anyMethod, messaging: anyMethod, invoicesService },
    entitlements: { hasFlag: async () => true },
    sellingRestrictions: {
      getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
      assertLinesSellable: async () => undefined,
    },
    authGuard: { assertAuthorizedOrThrow: async () => undefined },
    promotionsService: { activeForCatalog: async () => [] },
    tenantCtx: { run },
    saveNotesAlone: (edit: NotesEdit) => saveNotesAlone(prisma, edit),
    inlineReturns: {},
    oversellReader: { read: async () => false },
  });

  async function world(o: WorldOptions = {}) {
    const p = prisma;
    const add = (model: string, data: object) => p[model].create({ data });
    const slug = assertTestTenant(`qa-sale-${randomUUID().slice(0, 8)}`, "sale-world.ts");
    const tenantId: string = (await add("tenant", { slug, name: slug })).id;
    tenants.push(tenantId);
    if (o.led) led.add(tenantId);
    if (o.taxRate) taxRates.set(tenantId, o.taxRate);
    const users: Record<string, any> = {};
    for (const role of Object.values(UserRole)) {
      const username = `${role.toLowerCase()}-${slug}`;
      const data = { email: `${username}@example.invalid`, username, role, tenantId };
      const { id } = await p.user.create({ data });
      users[role] = { sub: id, username, role, tenantId, status: "ACTIVE", tenantSlug: slug };
    }
    const own = { tenantId };
    const customer = await add("customer", {
      ...own,
      userId: users.CUSTOMER.sub,
      ...{ businessName: "Acme Retail", contactName: "T" },
    });
    const product = await add("product", {
      ...own,
      name: "cola",
      unit: "ea",
      pricePerUnit: 10,
      currentStock: 500,
    });
    const delivered = !!o.delivered;
    const less = o.less ?? 0;
    const goods = money(100 - less);
    const taxOf = (n: number) => roundMoney((n * (o.taxRate ?? 0)) / 100);
    const fee = o.shippingFee ?? 0;
    let at: Record<string, string> = {};
    if (o.onRun) {
      const route = await add("route", { ...own, name: slug });
      const driver = await add("driver", { ...own, userId: users.DRIVER.sub });
      const data = { ...own, routeId: route.id, driverId: driver.id, status: "IN_PROGRESS" };
      const run = await add("routeRun", { ...data, scheduledDate: new Date() });
      const routeStop = await add("routeStop", {
        ...own,
        routeId: route.id,
        customerId: customer.id,
        stopNumber: 1,
      });
      const stop = await add("routeRunStop", {
        ...{ ...own, routeRunId: run.id, routeStopId: routeStop.id, customerId: customer.id },
        stopNumber: 1,
      });
      at = { routeRunId: run.id, routeRunStopId: stop.id };
    }
    const order = await add("order", {
      ...{ ...own, customerId: customer.id, ...at, subtotal: goods, tax: taxOf(goods) },
      ...{ shippingFee: fee, total: roundMoney(goods + taxOf(goods) + fee) },
      status: delivered ? "DELIVERED" : "PENDING",
    });
    const line = await add("orderItem", {
      ...{ ...own, orderId: order.id, productId: product.id, qty: 10, unitPrice: 10 },
      ...{ deliveredQty: delivered ? 10 : 0, invoicedQty: 10, subtotal: goods },
      ...{ lineDiscount: less, status: delivered ? "DELIVERED" : "PENDING" },
    });
    await add("stockMovement", {
      ...{ ...own, productId: product.id, type: "SALE", quantity: -10, notes: "CREATE" },
      ...{ reference: orderStockReference(order.id), stockAfter: 500 },
    });
    if (delivered)
      await add("deliveryMutation", {
        ...{ ...own, orderId: order.id, orderItemId: line.id, productId: product.id },
        ...{ type: "DELIVERED", quantityDelivered: 10, note: "OFFICE_MARKED" },
      });
    const payments = o.payments ?? [];
    const got = roundMoney(
      payments.filter((x) => (x.status ?? "PAID") === "PAID").reduce((n, x) => n + x.amount, 0),
    );
    const total = Number(order.total);
    const batch = o.batch ? await add("deliveryBatch", { ...own, customerId: customer.id }) : null;
    const invoice = await add("invoice", {
      ...{ ...own, customerId: customer.id, orderId: order.id },
      invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      status: o.invoiceStatus ?? (got <= 0 ? "SENT" : got >= total ? "PAID" : "PARTIAL"),
      ...{ subtotal: goods, taxAmount: taxOf(goods), shippingFee: fee, total },
      ...(o.deposit ? { depositPercent: 50 } : {}),
      ...(batch ? { deliveryBatchId: batch.id } : {}),
    });
    await add("invoiceItem", {
      ...{ ...own, invoiceId: invoice.id, orderItemId: line.id, productId: product.id },
      ...{ description: "cola", qty: 10, unitPrice: 10, subtotal: goods },
      taxRate: (o.taxRate ?? 0) / 100,
      ...(less ? { discount: less, lineDiscount: less } : {}),
    });
    const pay = (x: Pay) =>
      add("invoicePayment", {
        ...{ ...own, invoiceId: invoice.id, amount: x.amount, method: x.method ?? "CASH" },
        ...{ status: x.status ?? "PAID", paidAt: new Date("2026-10-05T09:00:00Z") },
      });
    for (const x of payments) await pay(x);
    if (o.secondInvoice)
      await add("invoice", {
        ...{ ...own, customerId: customer.id, orderId: order.id, status: "SENT" },
        ...{ invoiceNumber: `INV-${randomUUID().slice(0, 8)}`, subtotal: 5, total: 5 },
      });

    const as = (who: UserRole) => ({ ...users[who], forcePasswordChange: false });
    const shown = (v: unknown) => roundMoney(Number(v)).toFixed(2);
    /** Every money fact of the sale, as one line of text. */
    const facts = async () => {
      const now = await p.order.findUnique({ where: { id: order.id } });
      const text: string[] = [`order ${shown(now.total)}`];
      for (const inv of await p.invoice.findMany({ where: { orderId: order.id } })) {
        const rows = await p.invoicePayment.findMany({ where: { invoiceId: inv.id } });
        const paid = money(
          rows
            .filter((r: any) => r.status === "PAID")
            .reduce((n: number, r: any) => n + +r.amount, 0),
        );
        const owes = roundMoney(Number(inv.total) - paid);
        text.push(`${inv.status} ${shown(inv.total)} paid ${shown(paid)} owes ${shown(owes)}`);
      }
      return text.join(" | ");
    };
    /** Every row a save could write, to prove that nothing was written. */
    const rows = async () => {
      const own: Record<string, any[]> = {};
      for (const m of [
        ...["order", "orderItem", "invoice", "invoiceItem", "invoicePayment", "advancePayment"],
        ...["stockMovement", "product", "orderRevision", "auditLog", "orderCreditNote"],
      ])
        own[m] = await p[m].findMany({ where: { tenantId } });
      return own;
    };
    return { p, tenantId, order, line, product, invoice, customer, as, facts, rows, pay };
  }
  /** The business changes its tax rate. */
  const setTaxRate = (tenantId: string, rate: number) => void taxRates.set(tenantId, rate);
  return { world, orders, invoicesService, setTaxRate, tenants, logged };
}

/** What a save answered: "saved", or the refusal as a page reads it. */
export const answerOf = (saving: Promise<any>): Promise<{ said: string; body: any }> =>
  saving.then(
    (body) => ({ said: "saved", body }),
    (e) => {
      const body = e?.getResponse?.();
      if (!body) throw e;
      return { said: `${e.getStatus()} ${body.code ?? body.message}`, body };
    },
  );
