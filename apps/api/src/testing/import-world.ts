import { ExternalRefService } from "../import/external-ref.service";
import { ImportService } from "../import/import.service";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { createMockPrisma } from "./prisma-mock";

export type Row = Record<string, any>;

/** The part of a Prisma `where` the importer uses. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === "OR") return want.some((w: Row) => matches(row, w));
    if (key === "AND") return want.every((w: Row) => matches(row, w));
    const have = row[key] ?? null;
    if (want === undefined) return true;
    if (want === null || typeof want !== "object" || want instanceof Date) return have === want;
    const text = String(have).toLowerCase();
    if ("contains" in want) return text.includes(want.contains.toLowerCase());
    if ("equals" in want) return text === want.equals.toLowerCase();
    if ("in" in want) return want.in.includes(have);
    if ("not" in want) return have !== want.not;
    return true;
  });
}

/** The importer over small in-memory tables, so a file can be uploaded twice. */
export function importWorld(
  start: { customers?: Row[]; invoices?: Row[]; payments?: Row[] } = {},
  Service: typeof ImportService = ImportService,
) {
  const prisma = createMockPrisma();
  const customers: Row[] = (start.customers ?? []).map((c) => ({ deletedAt: null, ...c }));
  const invoices: Row[] = (start.invoices ?? []).map((i) => ({
    customerId: "c1",
    status: "SENT",
    total: 100,
    issueDate: new Date("2026-09-15"),
    dueDate: null,
    paidAt: null,
    ...i,
  }));
  const payments: Row[] = (start.payments ?? []).map((p, n) => ({
    id: `old${n}`,
    method: "CHECK",
    status: "PAID",
    notes: null,
    recordedVia: "STAFF",
    ...p,
  }));
  const refs = new Map<string, string>();
  const withCustomer = (i: Row | undefined) =>
    i
      ? {
          ...i,
          customer: customers.find((c) => c.id === i.customerId),
          payments: payments.filter((p) => p.invoiceId === i.id),
        }
      : null;
  let made = 0;
  const table = (model: any, rows: Row[], prefix: string, view: (r?: Row) => any) => {
    model.findFirst.mockImplementation(async ({ where }: any) =>
      view(rows.find((r) => matches(r, where))),
    );
    model.findMany.mockImplementation(async (a?: any) =>
      rows.filter((r) => matches(r, a?.where)).map((r) => view(r)),
    );
    model.create.mockImplementation(async ({ data }: any) => {
      const row = { status: "PAID", deletedAt: null, ...data, id: `${prefix}${++made}` };
      rows.push(row);
      return row;
    });
    model.update.mockImplementation(async ({ where, data }: any) =>
      Object.assign(
        rows.find((r) => r.id === where.id)!,
        data,
      ),
    );
  };
  table(prisma.customer, customers, "newcust", (r) => (r ? { ...r } : null));
  table(prisma.invoice, invoices, "newinv", withCustomer);
  table(prisma.invoicePayment, payments, "newpay", (r) => (r ? { ...r } : null));
  prisma.expenseCategory.findFirst.mockResolvedValue({ id: "cat1" });
  prisma.expense.create.mockResolvedValue({ id: "exp1" });
  prisma.tenantTransaction.mockImplementation(async (fn: any) =>
    fn({ ...prisma.forTenant(), $executeRaw: jest.fn().mockResolvedValue(0) }),
  );
  (prisma.$transaction as jest.Mock).mockImplementation((steps: any) => Promise.all(steps));
  const customersService = {
    assertCustomerCapNotExceeded: jest.fn(async () => {}),
    maybeStartCustomerGrace: jest.fn(),
  };
  const service = new Service(
    prisma as any,
    { create: jest.fn() } as any,
    customersService as any,
    { reserveNext: jest.fn(async () => `INV-${++made}`) } as any,
    {
      findLocalId: async (_t: unknown, _s: unknown, ref: string) => refs.get(ref) ?? null,
      record: async (_t: unknown, id: string, _s: unknown, ref: string) => void refs.set(ref, id),
    } as unknown as ExternalRefService,
    {} as any,
    { judgeStaffWrite: jest.fn().mockResolvedValue({ outcome: "ALLOW", breaches: [] }) } as any,
  );
  const file = (header: string, lines: string[]) => Buffer.from([header, ...lines].join("\n"));
  return {
    prisma,
    service,
    customersService,
    customers,
    invoices,
    payments,
    refs,
    contactsFile: (opts: { dryRun?: boolean }, header: string, ...lines: string[]) =>
      service.importContacts(file(header, lines), "user-1", opts),
    invoicesFile: (header: string, ...lines: string[]) =>
      service.importInvoices(file(header, lines), "user-1", TEST_RECORDER),
    paymentsFile: (header: string, ...lines: string[]) =>
      service.importPayments(file(header, lines), "user-1", TEST_RECORDER),
    expensesFile: (header: string, ...lines: string[]) =>
      service.importExpenses(file(header, lines), "user-1"),
  };
}
