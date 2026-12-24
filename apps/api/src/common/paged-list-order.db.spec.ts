/**
 * W-2952: paged lists ordered on a date that ties, so a row could be on two pages or on none. 60 tied rows are read 10 at
 * a time, and the rows just shown are rewritten between two reads, so a read with no tie-breaker does not come out right
 * by luck. DB lane only; throwaway `qa-w2952-*` tenants. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { randomUUID } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { BuyerController } from "../buyer/buyer.controller";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { EstimatesService } from "../estimates/estimates.service";
import { ReturnsService } from "../returns/returns.service";
import { RoutesService } from "../routes/routes.service";
import { SalesAgentsService } from "../sales-agents/sales-agents.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";
import { createPaymentSeeder } from "./testing/payment-db-harness";

const ROWS = 60;
const LIMIT = 10;
const DAY = new Date("2026-03-10T00:00:00.000Z");
// random ids, so no index or insert order can pass for the tie-breaker
const tied = () => ({ id: randomUUID(), createdAt: DAY });

interface Page {
  ids: string[];
  total: number;
}
/** One list: seed ROWS tied rows, read a page through the service, rewrite the rows of a page. */
interface List {
  name: string;
  setup: (
    tenantId: string,
    customerId: string,
  ) => Promise<{
    ids: string[];
    read: (page: number) => Promise<Page>;
    touch: (ids: string[]) => Promise<unknown>;
  }>;
}

describeDb("W-2952 tied rows are each on exactly one page", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;
  const none = {} as never;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "w2952", "paged-list-order.db.spec.ts");
  });

  // Rows stay in the throwaway database; the tenants are unique to this run.
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function rows(make: (i: number) => Promise<{ id: string }>) {
    const ids: string[] = [];
    for (let i = 0; i < ROWS; i += 1) ids.push((await make(i)).id);
    return ids;
  }
  const paged = (r: { data: { id: string }[]; meta: { total: number } }): Page => ({
    ids: r.data.map((d) => d.id),
    total: r.meta.total,
  });
  const rewrite = (model: string, data: object) => (ids: string[]) =>
    (prisma as any)[model].updateMany({ where: { id: { in: ids } }, data });

  const LISTS: List[] = [
    {
      name: "buyer portal payments",
      setup: async (tenantId, customerId) => {
        const invoiceId = await seed.invoice(tenantId, customerId, 1000);
        const ids = await rows(() =>
          prisma.invoicePayment.create({
            data: { tenantId, invoiceId, amount: 1, method: "CASH", paidAt: DAY, ...tied() },
          }),
        );
        const controller = Object.assign(Object.create(BuyerController.prototype), { prisma });
        return {
          ids,
          read: async (page) =>
            paged(await controller.getPayments({ customerId }, String(page), String(LIMIT))),
          touch: rewrite("invoicePayment", { checkDate: DAY }),
        };
      },
    },
    {
      name: "commission accruals",
      setup: async (tenantId, customerId) => {
        const agent = await prisma.salesAgent.create({ data: { tenantId, name: "acme agent" } });
        const ids = await rows(async () =>
          prisma.commissionAccrual.create({
            data: {
              tenantId,
              invoiceId: await seed.invoice(tenantId, customerId, 10),
              agentId: agent.id,
              customerId,
              basisDate: DAY,
              baseAmount: 10,
              ratePct: 1,
              rateSource: "AGENT_DEFAULT",
              accruedAmount: 0.1,
              payableAmount: 0.1,
              ...tied(),
            },
          }),
        );
        const service = new SalesAgentsService(prisma, none, none);
        return {
          ids,
          read: async (page) => {
            const r = await service.getAccruals(agent.id, { page, limit: LIMIT });
            return { ids: r.items.map((d: { id: string }) => d.id), total: r.total };
          },
          touch: rewrite("commissionAccrual", { status: "PAYABLE" }),
        };
      },
    },
    {
      name: "route runs",
      setup: async (tenantId) => {
        const route = await prisma.route.create({ data: { tenantId, name: "acme route" } });
        const ids = await rows(() =>
          prisma.routeRun.create({
            data: { tenantId, routeId: route.id, scheduledDate: DAY, ...tied() },
          }),
        );
        const service = new RoutesService(prisma, none, none, none, none, none, none, none);
        return {
          ids,
          read: async (page) =>
            paged(await service.findAllRuns({ page, limit: LIMIT }, { role: "ADMIN" } as never)),
          touch: rewrite("routeRun", { notes: "x" }),
        };
      },
    },
    {
      name: "vendor bills",
      setup: async (tenantId) => {
        const supplier = await prisma.supplier.create({ data: { tenantId, name: "acme supply" } });
        const ids = await rows((i) =>
          prisma.vendorBill.create({
            data: {
              tenantId,
              supplierId: supplier.id,
              billNumber: `B-${i}`,
              totalOwed: 1,
              ...tied(),
            },
          }),
        );
        const service = new VendorBillsService(prisma, none, none, none, none, none, none);
        return {
          ids,
          read: async (page) =>
            paged(
              await service.findAll(
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                page,
                LIMIT,
              ),
            ),
          touch: rewrite("vendorBill", { notes: "x" }),
        };
      },
    },
    {
      name: "credit notes",
      setup: async (tenantId, customerId) => {
        const ids = await rows((i) =>
          prisma.creditNote.create({
            data: { tenantId, customerId, creditNoteNumber: `CN-${i}`, amount: 1, ...tied() },
          }),
        );
        const service = new CreditNotesService(prisma, none, none, none, none);
        return {
          ids,
          read: async (page) =>
            paged(
              await service.findAll(
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                page,
                LIMIT,
              ),
            ),
          touch: rewrite("creditNote", { status: "APPLIED" }),
        };
      },
    },
    {
      name: "estimates",
      setup: async (tenantId, customerId) => {
        const ids = await rows((i) =>
          prisma.estimate.create({
            data: {
              tenantId,
              customerId,
              estimateNumber: `E-${i}`,
              subtotal: 1,
              total: 1,
              ...tied(),
            },
          }),
        );
        const service = new EstimatesService(prisma, none, none, none, none, none);
        return {
          ids,
          read: async (page) =>
            paged(
              await service.findAll(
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                page,
                LIMIT,
              ),
            ),
          touch: rewrite("estimate", { notes: "x" }),
        };
      },
    },
    {
      name: "returns",
      setup: async (tenantId, customerId) => {
        const orderId = await seed.order(tenantId, customerId, "DELIVERED", 10);
        const ids = await rows((i) =>
          prisma.return.create({
            data: {
              tenantId,
              orderId,
              customerId,
              reason: "DAMAGED",
              returnNumber: `R-${i}`,
              ...tied(),
            },
          }),
        );
        const service = new ReturnsService(prisma, none, none, none, none);
        return {
          ids,
          read: async (page) => paged(await service.findAll({ page, limit: LIMIT })),
          touch: rewrite("return", { notes: "x" }),
        };
      },
    },
  ];

  it.each(LISTS)("$name", async ({ name, setup }) => {
    const tenantId = await seed.tenant(name.replace(/\W+/g, "-"));
    const customerId = await seed.customer(tenantId);
    const { ids, read, touch } = await setup(tenantId, customerId);

    const shown: string[] = [];
    for (let page = 1; page <= ROWS / LIMIT; page += 1) {
      const res = await tenantCtx.run(tenantId, () => read(page));
      expect(res.total).toBe(ROWS);
      shown.push(...res.ids);
      await touch(res.ids);
    }

    // every row once, newest id first among the tied
    expect(shown).toEqual([...ids].sort().reverse());
  });
});
