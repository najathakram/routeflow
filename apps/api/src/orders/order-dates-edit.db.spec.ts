/**
 * W-3627 on a real Postgres: PATCH /orders/:id/dates. The order day moves with every invoice that carries it, the delivery
 * day moves alone, and a refusal writes nothing. Clock fixed at Fri, Jan 1, 2027, 12:00Z; the business is in Chicago.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3627-<run>-<n>` tenants approved by `assertTestTenant`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { AuditService } from "../audit/audit.service";
import { INVOICES_ONLY } from "../auth/access/invoices-only";
import { runAs } from "../auth/access/testing/run-as";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { EntitlementsService } from "../billing/entitlements.service";
import { describeDb } from "../common/testing/db-spec";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "../invoices/correction/testing/invoice-led-db-harness";
import { PrismaService } from "../prisma/prisma.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { changeOrderDates, type OrderDatesDto } from "./order-dates-edit";

const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const at = (d: string) => new Date(d.length > 10 ? d : `${d}T00:00:00Z`);
const day = (d: Date | null | undefined) => d?.toISOString().slice(0, 10) ?? null;

interface Inv {
  issue?: string;
  due?: string | null;
  terms?: string | null;
  deposit?: string;
  total?: number;
  status?: string;
  paid?: boolean;
  /** SALE ledger row booked in this month */
  counted?: string;
}

describeDb("W-3627: a saved order's order day and delivery day, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let n = 0;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    h.orders.commissionEngine = { syncOrderInvoices: jest.fn().mockResolvedValue(undefined) };
  }, 120_000);
  beforeEach(() => {
    jest.useFakeTimers({
      now: at("2027-01-01T12:00:00Z"),
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
  });
  afterEach(() => jest.useRealTimers());
  afterAll(async () => {
    await deleteTestTenants(h.prisma, tenants);
    await h?.prisma.$disconnect();
  }, 120_000);

  async function seed(
    order: Record<string, unknown> = {},
    invoices: Inv[] = [{}],
    opts: { regulated?: boolean; locked?: string } = {},
  ) {
    const { prisma } = h;
    n += 1;
    const slug = assertTestTenant(`qa-w3627-${RUN}-${n}`, "order-dates-edit.db.spec.ts");
    const tenantId = (
      await prisma.tenant.create({
        data: { slug, name: slug, config: { create: { timezone: "America/Chicago" } } } as any,
      })
    ).id;
    tenants.push(tenantId);
    const person = (tag: string, role: string) =>
      prisma.user.create({
        data: {
          email: `${tag}-${slug}@example.invalid`,
          username: `${tag}-${slug}`,
          role: role as any,
          tenantId,
        },
      });
    const admin = await person("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: {
        userId: (await person("c", "CUSTOMER")).id,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
      },
    });
    const category = opts.regulated
      ? await prisma.trackedCategory.create({
          data: {
            tenantId,
            name: `Excise ${slug}`,
            taxType: "EXCISE_PER_UNIT",
            rate: 0,
            priceIncludesTax: false,
          } as any,
        })
      : null;
    const product = await prisma.product.create({
      data: {
        name: `Widget ${slug}`,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 100,
        tenantId,
        trackedCategoryId: category?.id,
      },
    });
    const row = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        status: "CONFIRMED",
        subtotal: 100,
        total: 100,
        orderDate: at("2026-12-30"),
        createdAt: at("2026-12-30T15:00:00Z"),
        ...order,
      } as any,
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: row.id,
        productId: product.id,
        status: "CONFIRMED",
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
      },
    });
    const ids: string[] = [];
    for (const [k, i] of invoices.entries()) {
      const total = i.total ?? 100;
      const issue = i.issue ?? "2026-12-30";
      const inv = await prisma.invoice.create({
        data: {
          id: `${k}${randomUUID().slice(1)}`, // the locks go by id, so the seeded order is the locked order
          tenantId,
          customerId: customer.id,
          orderId: row.id,
          invoiceNumber: `INV-W3627-${RUN}-${n}-${k + 1}`,
          status: (i.status ?? (i.paid ? "PAID" : "SENT")) as any,
          issueDate: at(issue),
          dueDate: i.due === null ? null : at(i.due ?? "2027-01-29"),
          paymentTermsLabel: i.terms === undefined ? "Net 30" : i.terms,
          depositDueDate: i.deposit ? at(i.deposit) : null,
          paidAt: i.paid ? at("2026-12-31") : null,
          pdfUrl: "stored.pdf",
          subtotal: total,
          total,
          items: {
            create: [
              {
                tenantId,
                orderItemId: line.id,
                productId: product.id,
                description: "Widget",
                qty: total / 10,
                unitPrice: 10,
                subtotal: total,
              },
            ],
          } as any,
        },
      });
      ids.push(inv.id);
      if (i.paid)
        await prisma.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: inv.id,
            amount: total,
            method: "CASH",
            status: "PAID",
            createdAt: at("2026-12-31T16:00:00Z"),
          } as any,
        });
      if (i.counted && category)
        await prisma.regulatedSalesLedger.create({
          data: {
            tenantId,
            trackedCategoryId: category.id,
            entryType: "SALE",
            orderId: row.id,
            orderItemId: line.id,
            invoiceId: inv.id,
            qty: total / 10,
            unitBasisQty: total / 10,
            netSales: total,
            categoryTax: 0,
            soldAt: at(issue),
            periodBucket: i.counted,
          } as any,
        });
    }
    if (opts.locked) {
      const cat =
        category ??
        (await prisma.trackedCategory.create({
          data: {
            tenantId,
            name: `Other ${slug}`,
            taxType: "EXCISE_PER_UNIT",
            rate: 0,
            priceIncludesTax: false,
          } as any,
        }));
      await prisma.regulatedFiling.create({
        data: {
          tenantId,
          trackedCategoryId: cat.id,
          reportTemplate: "GENERIC",
          cadence: "MONTHLY",
          periodKey: opts.locked,
          periodStart: at(`${opts.locked}-01`),
          periodEnd: at("2026-12-01"),
          status: "LOCKED",
          lockedAt: at("2026-12-05"),
          rows: [],
          csvKey: "k.csv",
          totalCategoryTax: 0,
        } as any,
      });
    }
    const user = {
      sub: admin.id,
      username: admin.username,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      tenantId,
      tenantSlug: slug,
    } as unknown as JwtPayload;
    return { tenantId, id: row.id, lineId: line.id, productId: product.id, ids, user, customer };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  const save = (s: Seeded, dto: OrderDatesDto) =>
    h.tenantCtx.run(s.tenantId, () => changeOrderDates(h.orders, s.id, dto, s.user));
  /** The same seeded order, asked by an employee of that business. */
  const asStaff = async (s: Seeded, row: Record<string, unknown> = {}, jwt: object = {}) => {
    const name = `s-${randomUUID().slice(0, 8)}`;
    const { id: sub } = await h.prisma.user.create({
      data: {
        email: `${name}@example.invalid`,
        username: name,
        role: "OPERATOR",
        tenantId: s.tenantId,
        ...row,
      } as any,
    });
    return {
      ...s,
      user: { ...s.user, sub, username: name, role: "OPERATOR", ...jwt } as JwtPayload,
    };
  };
  const financeMayEdit = (s: Seeded) =>
    h.prisma.policyValue.create({
      data: {
        tenantId: s.tenantId,
        key: "invoicing.issuedEditBy",
        scopeType: "TENANT",
        value: "admins-and-finance",
        reason: "W-3627 spec",
      },
    });
  const SENT_REFUSED = [403, "INVOICE_SALE_DETAIL_REFUSED"] as const;
  const orderOf = (s: Seeded) => h.prisma.order.findUniqueOrThrow({ where: { id: s.id } });
  const invoiceOf = (id: string) =>
    h.prisma.invoice.findUniqueOrThrow({ where: { id }, include: { payments: true } });
  const days = async (s: Seeded) => [
    day((await orderOf(s)).orderDate),
    ...(await Promise.all(s.ids.map(async (id) => day((await invoiceOf(id)).issueDate)))),
  ];
  const rows = (s: Seeded, action: string) =>
    h.prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action },
      orderBy: { createdAt: "asc" },
    });
  const ledger = (s: Seeded) =>
    h.prisma.regulatedSalesLedger.findMany({ where: { tenantId: s.tenantId } });
  const refused = async (s: Seeded, dto: OrderDatesDto, status: number, code: string) => {
    const before = [await orderOf(s), ...(await Promise.all(s.ids.map(invoiceOf)))];
    await expect(save(s, dto)).rejects.toMatchObject({ status, response: { code } });
    expect([await orderOf(s), ...(await Promise.all(s.ids.map(invoiceOf)))]).toEqual(before);
    expect(await rows(s, "order.dates_changed")).toEqual([]);
    expect(await rows(s, "invoice.revised")).toEqual([]);
  };

  // ── the order day and its invoices ────────────────────────────────────────────────────────────────────────────

  it("1. a sent Net 30 invoice moves with the order, its due date by the term; no amount moves", async () => {
    const s = await seed();
    const answer = await save(s, { orderDate: "2026-12-28" });
    const inv = await invoiceOf(s.ids[0]);
    expect([day(inv.issueDate), day(inv.dueDate), Number(inv.total), inv.status]).toEqual([
      "2026-12-28",
      "2027-01-27",
      100,
      "SENT",
    ]);
    expect(inv.payments).toEqual([]); // balance 100
    expect(inv.pdfUrl).toBeNull();
    expect(await rows(s, "invoice.revised")).toHaveLength(1);
    expect((await rows(s, "order.dates_changed"))[0].meta).toEqual({
      orderDate: { from: "2026-12-30", to: "2026-12-28" },
    });
    expect(day((await orderOf(s)).orderDate)).toBe("2026-12-28");
    expect(answer).toMatchObject({
      invoices: [
        {
          invoiceNumber: inv.invoiceNumber,
          issueDate: at("2026-12-28"),
          dueDate: at("2027-01-27"),
        },
      ],
    });
  }, 90_000);

  it("2 and 3. a typed due date and a typed deposit day stay; a deposit day equal to the invoice date follows", async () => {
    const s = await seed({}, [{ due: "2027-02-15", deposit: "2026-12-30" }]);
    await save(s, { orderDate: "2026-12-28" });
    const a = await invoiceOf(s.ids[0]);
    expect([day(a.issueDate), day(a.dueDate), day(a.depositDueDate)]).toEqual([
      "2026-12-28",
      "2027-02-15",
      "2026-12-28",
    ]);
    const t = await seed({}, [{ deposit: "2027-01-05" }]);
    await save(t, { orderDate: "2026-12-28" });
    expect(day((await invoiceOf(t.ids[0])).depositDueDate)).toBe("2027-01-05");
  }, 90_000);

  it("4. a paid invoice moves and stays paid: same payment, same paid day", async () => {
    const s = await seed({}, [{ paid: true }]);
    const before = await invoiceOf(s.ids[0]);
    await save(s, { orderDate: "2026-12-28" });
    const after = await invoiceOf(s.ids[0]);
    expect(day(after.issueDate)).toBe("2026-12-28");
    expect([after.status, after.paidAt, Number(after.total)]).toEqual(["PAID", before.paidAt, 100]);
    expect(after.payments).toEqual(before.payments);
  }, 90_000);

  it("5 and 6. an invoice on a day of its own stays, and so does a void one", async () => {
    const s = await seed({}, [
      { total: 60 },
      { total: 40, issue: "2026-12-31" },
      { status: "VOID" },
    ]);
    const others = [await invoiceOf(s.ids[1]), await invoiceOf(s.ids[2])];
    await save(s, { orderDate: "2026-12-28" });
    expect(await days(s)).toEqual(["2026-12-28", "2026-12-28", "2026-12-31", "2026-12-30"]);
    expect([await invoiceOf(s.ids[1]), await invoiceOf(s.ids[2])]).toEqual(others);
  }, 90_000);

  it("7. a draft invoice moves too, without an edit-history row, and delivering the order keeps the new day", async () => {
    const s = await seed({}, [{ status: "DRAFT", due: null, terms: null }]);
    await save(s, { orderDate: "2026-12-28" });
    expect(await days(s)).toEqual(["2026-12-28", "2026-12-28"]);
    expect((await invoiceOf(s.ids[0])).status).toBe("DRAFT");
    expect(await rows(s, "invoice.revised")).toEqual([]);
    await h.tenantCtx.run(s.tenantId, () =>
      h.orders.changeStatus(s.id, { status: "DELIVERED" }, s.user, { silent: true }),
    );
    expect((await orderOf(s)).status).toBe("DELIVERED");
    expect(await h.prisma.invoice.count({ where: { orderId: s.id } })).toBe(1);
    expect(await days(s)).toEqual(["2026-12-28", "2026-12-28"]);
  }, 90_000);

  it("8. a due date that moves into the past makes it overdue; moved forward it is not overdue any more", async () => {
    const s = await seed({ orderDate: at("2026-12-18") }, [
      { issue: "2026-12-18", due: "2027-01-02", terms: "Net 15" },
    ]);
    const read = async () => {
      const i = await invoiceOf(s.ids[0]);
      return [day(i.dueDate), i.status];
    };
    await save(s, { orderDate: "2026-12-08" });
    expect(await read()).toEqual(["2026-12-23", "OVERDUE"]);
    await save(s, { orderDate: "2026-12-30" });
    expect(await read()).toEqual(["2027-01-14", "SENT"]);
  }, 90_000);

  it("9. an order with no date of its own counts the day it was entered in the business's zone", async () => {
    const s = await seed({ orderDate: null, createdAt: at("2026-12-31T03:00:00Z") });
    await save(s, { orderDate: "2026-12-28" });
    expect(await days(s)).toEqual(["2026-12-28", "2026-12-28"]);
  }, 90_000);

  it("10. a day after today on an office order is refused, nothing written", async () => {
    await refused(await seed(), { orderDate: "2027-01-02" }, 400, "ORDER_DATE_OUT_OF_RANGE");
  }, 90_000);

  it("11. the same save twice: the second writes no column and no history row", async () => {
    const s = await seed();
    const dto = { orderDate: "2026-12-28", requestedDeliveryDate: "2027-01-07" };
    await save(s, dto);
    const before = [await orderOf(s), await invoiceOf(s.ids[0])];
    await save(s, dto);
    expect([await orderOf(s), await invoiceOf(s.ids[0])]).toEqual(before);
    expect(await rows(s, "order.dates_changed")).toHaveLength(1);
    expect(await rows(s, "invoice.revised")).toHaveLength(1);
  }, 90_000);

  it("12. two people at once: both saved, the order and its invoice end on the same day", async () => {
    const s = await seed();
    await Promise.all([save(s, { orderDate: "2026-12-28" }), save(s, { orderDate: "2026-12-27" })]);
    const [order, invoice] = await days(s);
    expect(invoice).toBe(order);
    expect(["2026-12-27", "2026-12-28"]).toContain(order);
    expect(await rows(s, "order.dates_changed")).toHaveLength(2);
  }, 90_000);

  // ── regulated goods ───────────────────────────────────────────────────────────────────────────────────────────

  it("13. regulated goods counted in December stay in December; the counted rows never change", async () => {
    const s = await seed({}, [{ counted: "2026-12" }], { regulated: true });
    const counted = await ledger(s);
    await refused(s, { orderDate: "2026-11-30" }, 400, "INVOICE_SALE_DETAIL_REFUSED");
    await save(s, { orderDate: "2026-12-02" });
    expect(await days(s)).toEqual(["2026-12-02", "2026-12-02"]);
    expect(await ledger(s)).toEqual(counted);
  }, 90_000);

  it("14. into a filed and locked month: refused for regulated goods not counted yet, saved for ordinary goods", async () => {
    const s = await seed({}, [], { regulated: true, locked: "2026-11" });
    await refused(s, { orderDate: "2026-11-30" }, 409, "ORDER_DATE_PERIOD_LOCKED");
    const t = await seed({}, [{}], { locked: "2026-11" });
    await save(t, { orderDate: "2026-11-30" });
    expect(await days(t)).toEqual(["2026-11-30", "2026-11-30"]);
  }, 90_000);

  it("15. two invoices, the second one refused: the first has not moved either", async () => {
    const s = await seed({}, [{ total: 60 }, { total: 40, counted: "2026-12" }], {
      regulated: true,
    });
    await refused(s, { orderDate: "2026-11-30" }, 400, "INVOICE_SALE_DETAIL_REFUSED");
  }, 90_000);

  // ── the delivery day ─────────────────────────────────────────────────────────────────────────────────────────

  const jan5 = { requestedDeliveryDate: at("2027-01-05") };

  it("16. the delivery day moves alone: the order day and the invoice stay", async () => {
    const s = await seed(jan5);
    await save(s, { requestedDeliveryDate: "2027-01-07" });
    expect(day((await orderOf(s)).requestedDeliveryDate)).toBe("2027-01-07");
    expect(await days(s)).toEqual(["2026-12-30", "2026-12-30"]);
    expect((await rows(s, "order.dates_changed"))[0].meta).toEqual({
      requestedDeliveryDate: { from: "2027-01-05", to: "2027-01-07" },
    });
  }, 90_000);

  it("19. a past delivery day is refused on an open order, saved on a delivered one, and null clears it", async () => {
    const s = await seed(jan5);
    await refused(s, { requestedDeliveryDate: "2026-12-20" }, 400, "DELIVERY_DATE_IN_PAST");
    const t = await seed({ ...jan5, status: "DELIVERED" });
    await save(t, { requestedDeliveryDate: "2026-12-20" });
    expect(day((await orderOf(t)).requestedDeliveryDate)).toBe("2026-12-20");
    await save(s, { requestedDeliveryDate: null });
    expect((await orderOf(s)).requestedDeliveryDate).toBeNull();
  }, 90_000);

  it("29. an order refused at the door is as done as a delivered one: a past delivery day saves, its invoice follows", async () => {
    const s = await seed({ ...jan5, status: "REFUSED" });
    await save(s, { orderDate: "2026-12-28", requestedDeliveryDate: "2026-12-20" });
    expect(day((await orderOf(s)).requestedDeliveryDate)).toBe("2026-12-20");
    expect(await days(s)).toEqual(["2026-12-28", "2026-12-28"]);
  }, 90_000);

  // ── what else reads the day ───────────────────────────────────────────────────────────────────────────────────

  it("20. a waiting order that is given a date is out of the hourly join", async () => {
    const s = await seed({ orderDate: null, status: "PENDING" }, []);
    expect((await orderOf(s)).skipAutoMerge).toBe(false);
    await save(s, { orderDate: "2026-12-28" });
    expect((await orderOf(s)).skipAutoMerge).toBe(true);
  }, 90_000);

  it("21. commission is counted by the new order day", async () => {
    const engine = (
      await Test.createTestingModule({
        providers: [
          CommissionEngineService,
          { provide: PrismaService, useValue: h.prisma },
          { provide: EntitlementsService, useValue: { hasFlag: async () => true } },
          { provide: AuditService, useValue: { log: async () => undefined } },
        ],
      }).compile()
    ).get(CommissionEngineService);
    const s = await seed({}, [{ paid: true }]);
    const { tenantId } = s;
    const agent = async (name: string, ratePct: number, from: string, to: string | null) => {
      const a = await h.prisma.salesAgent.create({ data: { name, status: "ACTIVE", tenantId } });
      await h.prisma.salesAgentRate.create({
        data: { tenantId, agentId: a.id, ratePct, effectiveFrom: at("2020-01-01") },
      });
      await h.prisma.agentAssignment.create({
        data: {
          tenantId,
          customerId: s.customer.id,
          agentId: a.id,
          effectiveFrom: at(from),
          effectiveTo: to ? at(to) : null,
        },
      });
      return a.id;
    };
    const before = await agent("Old agent", 10, "2020-01-01", "2026-12-29");
    const after = await agent("New agent", 4, "2026-12-29", null);
    const owed = async () =>
      (await h.prisma.commissionAccrual.findMany({ where: { tenantId } })).map((r) => [
        r.agentId,
        Number(r.payableAmount),
        day(r.basisDate),
      ]);
    const mocked = h.orders.commissionEngine;
    h.orders.commissionEngine = engine;
    try {
      await h.tenantCtx.run(tenantId, () => engine.syncInvoiceCommission(s.ids[0]));
      expect(await owed()).toEqual([[after, 4, "2026-12-30"]]);
      await save(s, { orderDate: "2026-12-28" });
      expect(await owed()).toEqual([[before, 10, "2026-12-28"]]);
    } finally {
      h.orders.commissionEngine = mocked;
      await h.prisma.commissionAdjustment.deleteMany({ where: { accrual: { tenantId } } });
      for (const model of [
        "commissionAccrual",
        "agentAssignment",
        "salesAgentRate",
        "salesAgent",
      ] as const)
        await (h.prisma as any)[model].deleteMany({ where: { tenantId } });
    }
  }, 90_000);

  it("22. a delivered stamp that was the order day follows it; a real hand-over time stays", async () => {
    const s = await seed({ status: "DELIVERED", deliveredAt: at("2026-12-30") }, []);
    await save(s, { orderDate: "2026-12-28" });
    expect((await orderOf(s)).deliveredAt).toEqual(at("2026-12-28"));
    const real = at("2026-12-30T15:12:00Z");
    const t = await seed({ status: "DELIVERED", deliveredAt: real }, []);
    await save(t, { orderDate: "2026-12-28" });
    expect((await orderOf(t)).deliveredAt).toEqual(real);
  }, 90_000);

  // ── who may move a sent invoice (`invoicing.issuedEditBy`) ─────────────────────────────────────────────────────

  it("24. an employee under the default setting: a sent or paid invoice holds the whole save, and the words name it", async () => {
    for (const inv of [{}, { paid: true }]) {
      const s = await asStaff(await seed({}, [inv])); // eslint-disable-line no-await-in-loop
      const both = { orderDate: "2026-12-28", requestedDeliveryDate: "2027-01-07" };
      await refused(s, both, ...SENT_REFUSED); // eslint-disable-line no-await-in-loop
      const { invoiceNumber } = await invoiceOf(s.ids[0]); // eslint-disable-line no-await-in-loop
      // eslint-disable-next-line no-await-in-loop
      await expect(save(s, both)).rejects.toThrow(
        `This order is on invoice ${invoiceNumber}, already sent. Ask an admin to change its date.`,
      );
    }
  }, 90_000);

  it("25. the same employee: a draft moves, a sent invoice that stays holds nothing, the delivery day alone saves", async () => {
    const draft = await asStaff(await seed({}, [{ status: "DRAFT" }, { status: "VOID" }]));
    await save(draft, { orderDate: "2026-12-28" });
    expect(await days(draft)).toEqual(["2026-12-28", "2026-12-28", "2026-12-30"]);
    const other = await asStaff(await seed({}, [{ issue: "2026-12-31" }]));
    await save(other, { orderDate: "2026-12-28" });
    expect(await days(other)).toEqual(["2026-12-28", "2026-12-31"]);
    const sent = await asStaff(await seed());
    await save(sent, { orderDate: "2026-12-30", requestedDeliveryDate: "2027-01-07" });
    expect(day((await orderOf(sent)).requestedDeliveryDate)).toBe("2027-01-07");
    expect(await days(sent)).toEqual(["2026-12-30", "2026-12-30"]);
  }, 90_000);

  it("26. a draft and a sent invoice on one order: the draft has not moved either", async () => {
    const s = await asStaff(await seed({}, [{ status: "DRAFT", total: 60 }, { total: 40 }]));
    await refused(s, { orderDate: "2026-12-28" }, ...SENT_REFUSED);
  }, 90_000);

  it("27. the setting opens it for an employee with Finance, not for one without", async () => {
    const s = await seed();
    await financeMayEdit(s);
    await refused(
      await asStaff(s, { deniedPermissionGroups: ["FINANCE"] }),
      { orderDate: "2026-12-28" },
      ...SENT_REFUSED,
    );
    await save(await asStaff(s), { orderDate: "2026-12-28" });
    expect(await days(s)).toEqual(["2026-12-28", "2026-12-28"]);
  }, 90_000);

  it("28. a ready-made access has no order page: closed with and without 'Can change any invoice', twice over", async () => {
    for (const grantedCapabilities of [[], ["EDIT_LINE_PRICE"]]) {
      const row = { deniedCapabilities: [INVOICES_ONLY], grantedCapabilities };
      const s = await asStaff(await seed(), row, { access: "INVOICES_ONLY" }); // eslint-disable-line no-await-in-loop
      const move = { orderDate: "2026-12-28" };
      const handler = jest.fn();
      // eslint-disable-next-line no-await-in-loop
      await expect(
        runAs(h.prisma, s.user, "OrdersController.changeDates", { body: move }, handler),
      ).rejects.toMatchObject({ status: 403, response: { code: "ACCESS_NOT_INCLUDED" } });
      expect(handler).not.toHaveBeenCalled();
      // behind the closed route: the rule for who may date an order
      await expect(save(s, move)).rejects.toMatchObject({ status: 403 }); // eslint-disable-line no-await-in-loop
      expect(await days(s)).toEqual(["2026-12-30", "2026-12-30"]); // eslint-disable-line no-await-in-loop
    }
  }, 90_000);
});
