import { randomUUID } from "crypto";
import type { PrismaService } from "../../prisma/prisma.service";
import { CustomersService } from "../../customers/customers.service";
import { BookkeepingService } from "../../bookkeeping/bookkeeping.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

/**
 * P5 (AUDIT-7 F4): the payment writers on a REAL Postgres connection, for DB-lane specs (`*.db.spec.ts`). The orders
 * harness (`orders-service-db-harness.ts`) is the pattern: the service's own methods run for real (the advisory lock,
 * the row locks, the transaction, the rounding and the status rule), and only collaborators a payment touches AFTER
 * its money write are stand-ins. The commission hook is the caller's spy, so a spec can see that the hook ran inside
 * the write.
 *
 * The two payment writers live outside InvoicesService: `CustomersService.applyAdvancePaymentToInvoice` (an advance
 * applied to an invoice) and `BookkeepingService.recordPayment` (`writeLedgerPayment`, a payment recorded from the
 * ledger). InvoicesService itself is not built here.
 *
 * The caller jest.mock()s `../invoices/invoice-pdf.service` and `../vendor-bills/vendor-bills.service` (ESM-only
 * chains) before importing this file, as `bookkeeping/ar-aging-deposit-1529.db.spec.ts` does. ONE place for the payment
 * harness: new payment DB specs use this, not a copy.
 */
export function buildDbPaymentServices(
  prisma: PrismaService,
  over: { commissionSync?: (...a: unknown[]) => Promise<unknown> } = {},
): {
  customers: CustomersService;
  bookkeeping: BookkeepingService;
  commissionSync: jest.Mock;
} {
  const commissionSync = jest.fn(over.commissionSync ?? (async () => undefined));
  const commissionEngine = { syncInvoiceCommissionSafe: commissionSync };
  const customers = Object.assign(Object.create(CustomersService.prototype), {
    prisma,
    commissionEngine,
  }) as CustomersService;
  const bookkeeping = Object.assign(Object.create(BookkeepingService.prototype), {
    prisma,
    commissionEngine,
  }) as BookkeepingService;
  return { customers, bookkeeping, commissionSync };
}

/** How long a transaction waits at a barrier for its partner before going on alone. */
export const BARRIER_MS = 1_500;

/** A two-party barrier with a timeout: `arrive()` resolves when both have arrived, or after `ms`. */
export function makeBarrier(ms = BARRIER_MS) {
  let arrived = 0;
  let release!: () => void;
  const both = new Promise<void>((r) => (release = r));
  return {
    get arrived() {
      return arrived;
    },
    async arrive() {
      arrived += 1;
      if (arrived >= 2) release();
      await Promise.race([both, new Promise((r) => setTimeout(r, ms))]);
    },
  };
}

/**
 * `prisma`, except that inside every `tenantTransaction` the FIRST `<model>.<verb>` read waits at `barrier` right after it
 * returns. Two writers racing through this client both read before either writes UNLESS a lock taken before that read
 * makes the second one wait: with the lock, the first one's barrier times out, it commits, and the second reads the
 * committed row. A race spec asserts the money afterwards, so a writer that lost its lock goes red on the wrong amount.
 */
export function prismaPausingAfterFirstRead(
  prisma: PrismaService,
  model: string,
  verb: string,
  barrier: ReturnType<typeof makeBarrier>,
): PrismaService {
  const pauseTx = (tx: any) => {
    let waited = false;
    const delegate = tx[model];
    const paused = new Proxy(delegate, {
      get(target, prop) {
        const value = target[prop];
        if (prop === verb) {
          return async (args: unknown) => {
            const row = await value.call(target, args);
            if (!waited) {
              waited = true;
              await barrier.arrive();
            }
            return row;
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return new Proxy(tx, {
      get(target, prop) {
        if (prop === model) return paused;
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return new Proxy(prisma, {
    get(target: any, prop) {
      if (prop === "tenantTransaction") {
        return (fn: (tx: any) => unknown, opts?: unknown) =>
          target.tenantTransaction((tx: any) => fn(pauseTx(tx)), opts);
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PrismaService;
}

/**
 * Seeds throwaway `qa-<prefix>-<run>-<n>-<label>` tenants (each slug checked by `assertTestTenant` before any write) and
 * the rows a payment needs, and deletes exactly the tenants it created, in FK order. Dummy data only.
 */
export function createPaymentSeeder(prisma: PrismaService, prefix: string, file: string) {
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let seq = 0;

  async function tenant(label: string) {
    seq += 1;
    const slug = assertTestTenant(`qa-${prefix}-${run}-${seq}-${label}`, file) as string;
    const t = await prisma.tenant.create({ data: { slug, name: `P5 ${slug}` } });
    tenantIds.push(t.id);
    return t.id as string;
  }

  async function customer(tenantId: string, label = "acme") {
    seq += 1;
    const handle = `${prefix}-${run}-${seq}`;
    const user = await prisma.user.create({
      data: { email: `${handle}@example.invalid`, username: handle, role: "CUSTOMER", tenantId },
    });
    const c = await prisma.customer.create({
      data: { userId: user.id, businessName: `${label} ${seq}`, contactName: label, tenantId },
    });
    return c.id as string;
  }

  async function order(tenantId: string, customerId: string, status: string, total: number) {
    const o = await prisma.order.create({
      data: { tenantId, customerId, status: status as any, total },
    });
    return o.id as string;
  }

  async function invoice(
    tenantId: string,
    customerId: string,
    total: number,
    opts: { status?: string; orderId?: string; dueDate?: Date } = {},
  ) {
    seq += 1;
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: opts.orderId,
        invoiceNumber: `INV-${prefix.toUpperCase()}-${run}-${seq}`,
        status: (opts.status ?? "SENT") as any,
        subtotal: total,
        total,
        dueDate: opts.dueDate,
      },
    });
    return inv.id as string;
  }

  async function payment(
    tenantId: string,
    invoiceId: string,
    amount: number,
    status: "PAID" | "DRAFT" | "VOID" = "PAID",
  ) {
    const p = await prisma.invoicePayment.create({
      data: { tenantId, invoiceId, amount, method: "CASH" as any, status: status as any },
    });
    return p.id as string;
  }

  async function advance(tenantId: string, customerId: string, amount: number) {
    const ap = await prisma.advancePayment.create({
      data: { tenantId, customerId, amount, balance: amount, method: "CASH" as any },
    });
    return ap.id as string;
  }

  async function cleanup() {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
  }

  return { tenant, customer, order, invoice, payment, advance, cleanup };
}

/** One invoice's money as the database holds it: status, and the sum of each payment status's rows. */
export async function invoiceMoney(prisma: PrismaService, invoiceId: string) {
  const inv = await prisma.invoice.findUniqueOrThrow({
    where: { id: invoiceId },
    include: { payments: true },
  });
  const sum = (status: string) =>
    Math.round(
      inv.payments
        .filter((p) => p.status === status)
        .reduce((s, p) => s + Number(p.amount) * 100, 0),
    ) / 100;
  return {
    status: inv.status as string,
    paid: sum("PAID"),
    rows: inv.payments.length,
    amounts: inv.payments.map((p) => Number(p.amount)).sort((a, b) => a - b),
  };
}
