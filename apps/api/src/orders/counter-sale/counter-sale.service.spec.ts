// OrdersService / InvoicesService pull ESM-only modules (@react-pdf/renderer, expo-server-sdk)
// Jest's CommonJS parser cannot load; this spec drives them through mocks at the module boundary.
jest.mock("../orders.service", () => ({ OrdersService: class OrdersService {} }));
jest.mock("../../invoices/invoices.service", () => ({ InvoicesService: class InvoicesService {} }));

// The shared Postgres advisory lock is replaced by a per-key in-process mutex with the same contract
// (fn never runs without the lock; same key serialises, different keys do not), so a spec can
// interleave two calls and prove the section is actually serialised.
const mockLocks = new Map<string, Promise<unknown>>();
const mockLockCalls: Array<{ family: string; key: string; mode: string }> = [];
const mockLockFailure: { error: Error | null } = { error: null };
jest.mock("../../common/db-locks", () => ({
  ...jest.requireActual("../../common/db-locks"),
  withAdvisoryLock: async (opts: any, fn: () => Promise<unknown>) => {
    mockLockCalls.push({ family: opts.family, key: opts.key, mode: opts.mode });
    if (mockLockFailure.error) throw mockLockFailure.error;
    const prev = mockLocks.get(opts.key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    mockLocks.set(
      opts.key,
      prev.then(() => mine),
    );
    await prev;
    try {
      return { acquired: true, value: await fn() };
    } finally {
      release();
    }
  },
}));

import { ConflictException, BadRequestException, NotFoundException } from "@nestjs/common";
import { LockTimeoutError, LockUnavailableError } from "../../common/db-locks";
import { Test } from "@nestjs/testing";
import { CounterSaleService } from "./counter-sale.service";
import { WalkInCustomerService } from "./walk-in-customer";
import { FULFILMENT_CAPABILITY_READER } from "./fulfilment-capability-reader";
import type { FulfilmentCapability } from "@routeflow/types";
import { OrdersService } from "../orders.service";
import { InvoicesService } from "../../invoices/invoices.service";
import { PrismaService } from "../../prisma/prisma.service";
import { AuditService } from "../../audit/audit.service";
import { createMockPrisma } from "../../testing/prisma-mock";

/**
 * POST /orders/counter-sale orchestration (SA-655, item C step 2). Every collaborator is a mock:
 * `createSale` (the prod-proven create -> DELIVERED -> invoice -> send) and `recordPayment` are
 * spies, so the spec proves WHAT the counter-sale layer hands them and in what order. The money
 * itself (line math, tax, totals) stays in create()/@routeflow/pricing; no number is derived here
 * except the payment split and the change.
 *
 * (f) Staff oversell is allowed by policy (oversell-policy.ts: resolveOversellAllowed is true for
 * OPERATOR/TENANT_ADMIN), so there is deliberately NO staff stock-refusal case: the stock is
 * decremented once, inside create(), and this layer touches no stock.
 */

// The exact #3188 deriveFulfilmentCapability shape.
const cap = (counter: "always" | "optional" | "off", over: Partial<FulfilmentCapability> = {}) =>
  ({
    methods: counter === "always" ? ["PICKUP", "SHIP"] : ["ROUTE", "SHIP"],
    staffDefault: counter === "always" ? "PICKUP" : "ROUTE",
    staffOpensAs: counter === "always" ? "counter" : "order",
    portalMethods: [],
    portalDefault: null,
    counter,
    fleet: true,
    consistent: true,
    ...over,
  }) as FulfilmentCapability;

const staff = { sub: "op-1", role: "OPERATOR", tenantId: "t-1" } as never;
const item = { productId: "p1", qty: 2, unitPrice: 5 };

type Inv = { id: string; total: number; status: string; createdAt: Date; payments: any[] };

describe("CounterSaleService.ring", () => {
  let service: CounterSaleService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let createSale: jest.Mock;
  let findReplayCandidateByKey: jest.Mock;
  let recordPayment: jest.Mock;
  let walkIn: { getOrCreateWalkIn: jest.Mock };
  let audit: { log: jest.Mock };
  let reader: { get: jest.Mock };
  let invoices: Inv[];
  let replay: boolean;
  // SA-764: the Order.counterCashTendered column, which the CASH tender writes before paying and the read-back serves change from
  let storedTendered: number | null;
  let replayOrder: { id: string; counterSale?: boolean; orderDate?: Date | null };

  const inv = (id: string, total: number, payments: any[] = [], at = 1): Inv => ({
    id,
    total,
    status: "SENT",
    createdAt: new Date(2026, 9, 4, 12, 0, at),
    payments,
  });
  const errorOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as any;
    }
    throw new Error("expected a rejection");
  };
  const codeOf = async (p: Promise<unknown>) => (await errorOf(p)).getResponse().code;

  beforeEach(async () => {
    mockLocks.clear();
    mockLockCalls.length = 0;
    mockLockFailure.error = null;
    prisma = createMockPrisma();
    prisma.user.findFirst.mockResolvedValue({ deniedPermissionGroups: [], permissionsVersion: 1 }); // W-870: the operator holds every group
    invoices = [inv("inv-1", 37.25)];
    replay = false;
    storedTendered = null;
    replayOrder = { id: "ord-1", counterSale: true };
    createSale = jest.fn(async (_dto: any, _u: any, sale: any) => {
      if (replay) sale?.onReplay?.(replayOrder);
      return { id: "inv-1", orderId: "ord-1", invoiceNumber: "INV-1" };
    });
    findReplayCandidateByKey = jest.fn(async () => null);
    recordPayment = jest.fn(async (invoiceId: string, dto: any) => {
      const target = invoices.find((i) => i.id === invoiceId)!;
      if (target.payments.some((p) => p.status !== "VOID" && p.method !== "CREDIT_NOTE"))
        throw new BadRequestException("Invoice is already fully paid");
      target.payments.push({
        id: `pay-${invoiceId}`,
        amount: dto.amount,
        method: dto.method,
        status: "PAID",
      });
      return { id: invoiceId, createdPaymentId: `pay-${invoiceId}` };
    });
    walkIn = { getOrCreateWalkIn: jest.fn().mockResolvedValue("cust-walkin") };
    reader = { get: jest.fn().mockResolvedValue(cap("optional")) };
    audit = { log: jest.fn().mockResolvedValue(undefined) };

    prisma.customer.findFirst.mockResolvedValue({ id: "cust-1" });
    prisma.product.findMany.mockResolvedValue([{ id: "p1" }]);
    prisma.creditNote.findMany.mockResolvedValue([]);
    // SA-436: the tenant's send-time sweep switch. ON here so the open-credit guard specs mean something;
    // the OFF case is pinned on its own below.
    prisma.tenantConfig.findUnique.mockResolvedValue({ creditAutoApplyOnSend: true });
    prisma.order.findFirst.mockImplementation(async () => ({
      id: "ord-1",
      orderNumber: "ORD-1",
      counterCashTendered: storedTendered,
    }));
    prisma.order.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (where.counterCashTendered === null && storedTendered !== null) return { count: 0 };
      storedTendered = data.counterCashTendered;
      return { count: 1 };
    });
    prisma.invoice.findMany.mockImplementation(async ({ where }: any = {}) =>
      invoices
        .filter((i) => !where?.status?.notIn?.includes(i.status))
        .map((i) => ({ ...i, payments: [...i.payments], invoiceNumber: `N-${i.id}` })),
    );

    const mod = await Test.createTestingModule({
      providers: [
        CounterSaleService,
        { provide: OrdersService, useValue: { createSale, findReplayCandidateByKey } },
        { provide: InvoicesService, useValue: { recordPayment } },
        { provide: WalkInCustomerService, useValue: walkIn },
        { provide: PrismaService, useValue: prisma },
        { provide: FULFILMENT_CAPABILITY_READER, useValue: reader },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();
    service = mod.get(CounterSaleService);
  });

  const named = (payment: any, extra: any = {}) => ({
    customerId: "cust-1",
    items: [item],
    payment,
    ...extra,
  });

  // ── 1. gate ───────────────────────────────────────────────────────────────
  describe("gate", () => {
    it("counter off: 403 COUNTER_SALES_DISABLED and NOTHING is written or called", async () => {
      reader.get.mockResolvedValue(cap("off"));
      const e = await errorOf(service.ring(named({ method: "CASH" }) as never, staff));
      expect(e.getStatus()).toBe(403);
      expect(e.getResponse().code).toBe("COUNTER_SALES_DISABLED");
      // Approved copy: the switch is back-office controlled, so it never points users to settings.
      expect(e.getResponse().message).toBe("Counter sales are not turned on for this business.");
      expect(createSale).not.toHaveBeenCalled();
      expect(recordPayment).not.toHaveBeenCalled();
      expect(walkIn.getOrCreateWalkIn).not.toHaveBeenCalled();
      expect(prisma.customer.create).not.toHaveBeenCalled();
    });

    it("walk-in sale on a tenant with the counter off creates no walk-in customer", async () => {
      reader.get.mockResolvedValue(cap("off"));
      await expect(
        service.ring({ walkIn: true, items: [item], payment: { method: "CASH" } } as never, staff),
      ).rejects.toMatchObject({ status: 403 });
      expect(walkIn.getOrCreateWalkIn).not.toHaveBeenCalled();
    });

    it.each(["always", "optional"] as const)("counter %s is allowed", async (counter) => {
      reader.get.mockResolvedValue(cap(counter));
      await expect(service.ring(named({ method: "CASH" }) as never, staff)).resolves.toBeDefined();
      expect(reader.get).toHaveBeenCalledWith("test-tenant");
    });

    it("the counter POST marks the order as a counter sale (SA-672e: counterSale: true into createSale)", async () => {
      await service.ring(named({ method: "CASH" }) as never, staff);
      expect(createSale).toHaveBeenCalledWith(
        expect.anything(),
        staff,
        expect.objectContaining({ counterSale: true }),
      );
    });

    describe("W-1188: the sale's business day", () => {
      it("R1: a dated sale hands createSale the day (master: orderDate never reached createSale)", async () => {
        await service.ring(named({ method: "CASH" }, { orderDate: "2026-11-06" }) as never, staff);
        expect(createSale.mock.calls[0][0].orderDate).toBe("2026-11-06");
      });

      it("an undated sale hands createSale no orderDate key at all (the default path is byte-identical)", async () => {
        await service.ring(named({ method: "CASH" }) as never, staff);
        expect(createSale.mock.calls[0][0]).not.toHaveProperty("orderDate");
      });

      it("R18: the same key with a different day is 409 COUNTER_SALE_KEY_CONFLICT, nothing written", async () => {
        replay = true;
        replayOrder = {
          id: "ord-1",
          counterSale: true,
          orderDate: new Date("2026-11-06T00:00:00.000Z"),
        };
        const e = await errorOf(
          service.ring(
            named({ method: "CASH" }, { orderDate: "2026-11-05" }) as never,
            staff,
            "k-date",
          ),
        );
        expect(e.getStatus()).toBe(409);
        expect(e.getResponse().code).toBe("COUNTER_SALE_KEY_CONFLICT");
        expect(recordPayment).not.toHaveBeenCalled();
        // a replay that now sends NO day against a dated sale is a different sale too
        const e2 = await errorOf(service.ring(named({ method: "CASH" }) as never, staff, "k-date"));
        expect(e2.getResponse().code).toBe("COUNTER_SALE_KEY_CONFLICT");
      });

      it("the same key with the same day replays", async () => {
        replay = true;
        replayOrder = {
          id: "ord-1",
          counterSale: true,
          orderDate: new Date("2026-11-06T00:00:00.000Z"),
        };
        await expect(
          service.ring(
            named({ method: "CASH" }, { orderDate: "2026-11-06" }) as never,
            staff,
            "k-date",
          ),
        ).resolves.toBeDefined();
      });
    });

    it("a walk-in counter POST also marks the order as a counter sale", async () => {
      await service.ring(
        { walkIn: true, items: [item], payment: { method: "CASH" } } as never,
        staff,
      );
      expect(createSale).toHaveBeenCalledWith(
        expect.anything(),
        staff,
        expect.objectContaining({ counterSale: true }),
      );
    });

    describe("W-863: an inline return rides the sale (SA-945 PR-1)", () => {
      const inlineReturn = {
        returnKey: "rk-1",
        items: [{ productId: "p1", qty: 1, boxes: 0, pieces: 1 }],
      };

      it("hands the return to createSale unchanged: create() is the one return writer, there is no counter-side capture", async () => {
        await service.ring(named({ method: "CASH" }, { inlineReturn }) as never, staff, "k-ret");
        expect(createSale.mock.calls[0][0].inlineReturn).toBe(inlineReturn);
      });

      it("a sale with no return hands createSale no inlineReturn key at all", async () => {
        await service.ring(named({ method: "CASH" }) as never, staff, "k-noret");
        expect(createSale.mock.calls[0][0]).not.toHaveProperty("inlineReturn");
      });

      it("a walk-in sale with a return is refused 409 WALK_IN_STORE_CREDIT_REFUSED before ANY write (SA-932: never credited)", async () => {
        const body = {
          walkIn: true,
          items: [item],
          payment: { method: "CASH", amount: 50 },
          inlineReturn,
        };
        expect(await codeOf(service.ring(body as never, staff, "k-wi"))).toBe(
          "WALK_IN_STORE_CREDIT_REFUSED",
        );
        expect(createSale).not.toHaveBeenCalled();
        expect(walkIn.getOrCreateWalkIn).not.toHaveBeenCalled();
      });

      it("the kept walk-in RECORD named by customerId is a walk-in too: same refusal, nothing created", async () => {
        prisma.customer.findFirst.mockResolvedValue({ id: "cust-walk", isWalkIn: true });
        expect(
          await codeOf(
            service.ring(
              named({ method: "CASH", amount: 50 }, { inlineReturn }) as never,
              staff,
              "k-wi2",
            ),
          ),
        ).toBe("WALK_IN_STORE_CREDIT_REFUSED");
        expect(createSale).not.toHaveBeenCalled();
      });
    });

    // Row 510: the till's acknowledgement of a 409 RESTRICTION_WARNING rides the SAME request, with the SAME key.
    describe("restriction ack (row 510)", () => {
      const ackFields = {
        warningHash: "rw1:abc",
        restrictionOverrides: [{ lineKey: "n:0", reason: "Licensed buyer" }],
      };

      it("hands the ack to createSale untouched, with the counter-sale options (COUNTER path: the store's state judges)", async () => {
        await service.ring(named({ method: "CARD" }, ackFields) as never, staff, "k-ack");
        const [dto, user, sale] = createSale.mock.calls[0];
        expect(dto.warningHash).toBe("rw1:abc");
        expect(dto.restrictionOverrides).toEqual(ackFields.restrictionOverrides);
        expect(user).toBe(staff);
        // counterSale + PICKUP is exactly what saleFulfilmentKind maps to COUNTER (sale-fulfilment.ts), the store's state
        expect(sale).toMatchObject({ counterSale: true, fulfillPath: "PICKUP" });
      });

      it("the first press and the resubmit carry the SAME Idempotency-Key and the same cart; only the ack differs", async () => {
        await service.ring(named({ method: "CARD" }) as never, staff, "k-same");
        await service.ring(named({ method: "CARD" }, ackFields) as never, staff, "k-same");
        const [first, second] = createSale.mock.calls.map((c) => c[0]);
        expect(first.idempotencyKey).toBe("k-same");
        expect(second.idempotencyKey).toBe("k-same");
        expect(second.items).toEqual(first.items);
        expect(first.warningHash).toBeUndefined();
        expect(first.restrictionOverrides).toBeUndefined();
        expect(second.warningHash).toBe("rw1:abc");
      });

      it("the ack is never part of the replay's cart (a same-key replay with a different ack is still a replay, not a key conflict)", async () => {
        replay = true;
        await expect(
          service.ring(named({ method: "CARD" }, ackFields) as never, staff, "k-replay"),
        ).resolves.toBeDefined();
        const [dto] = createSale.mock.calls[0];
        // the cart the replay compares is the items; the ack fields are top-level and ignored by that comparison
        expect(Object.keys(dto.items[0])).not.toEqual(
          expect.arrayContaining(["warningHash", "restrictionOverrides"]),
        );
      });

      it("a 409 RESTRICTION_WARNING from create() propagates untouched: no tender, no audit", async () => {
        createSale.mockRejectedValue(
          new ConflictException({ code: "RESTRICTION_WARNING", warningHash: "rw1:abc", lines: [] }),
        );
        await expect(
          service.ring(named({ method: "CASH" }) as never, staff, "k-warn"),
        ).rejects.toMatchObject({ response: { code: "RESTRICTION_WARNING" } });
        expect(recordPayment).not.toHaveBeenCalled();
        expect(audit.log).not.toHaveBeenCalled();
      });
    });

    it("a key that belongs to a NON-counter order is 409 COUNTER_SALE_KEY_CONFLICT before any write", async () => {
      replay = true;
      replayOrder = { id: "ord-staff", counterSale: false };
      const e = await errorOf(service.ring(named({ method: "CASH" }) as never, staff, "k-staff"));
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse().code).toBe("COUNTER_SALE_KEY_CONFLICT");
      expect(recordPayment).not.toHaveBeenCalled();
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(prisma.invoice.create).not.toHaveBeenCalled();
    });

    it("control: a replay of a real counter sale still resumes", async () => {
      replay = true;
      await expect(
        service.ring(named({ method: "CASH" }) as never, staff, "k-ok"),
      ).resolves.toBeDefined();
    });

    it("a carrier tenant (no fleet, counter optional) still rings PICKUP counter sales", async () => {
      reader.get.mockResolvedValue(cap("optional", { fleet: false, methods: ["SHIP"] }));
      await service.ring(named({ method: "CASH" }) as never, staff);
      expect(createSale).toHaveBeenCalledWith(
        expect.anything(),
        staff,
        expect.objectContaining({ fulfillPath: "PICKUP" }),
      );
    });
  });

  // ── 2/3. selection, tenant scope, walk-in ──────────────────────────────────
  describe("customer selection", () => {
    it("customerId together with walkIn is 400 WALK_IN_WITH_CUSTOMER; neither is a 400", async () => {
      expect(
        await codeOf(service.ring(named({ method: "CASH" }, { walkIn: true }) as never, staff)),
      ).toBe("WALK_IN_WITH_CUSTOMER");
      await expect(
        service.ring({ items: [item], payment: { method: "CASH" } } as never, staff),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(createSale).not.toHaveBeenCalled();
    });

    it("walk-in + ON_ACCOUNT is 400 WALK_IN_NO_ACCOUNT and writes nothing (no walk-in row either)", async () => {
      const p = service.ring(
        { walkIn: true, items: [item], payment: { method: "ON_ACCOUNT" } } as never,
        staff,
      );
      expect(await codeOf(p)).toBe("WALK_IN_NO_ACCOUNT");
      expect(walkIn.getOrCreateWalkIn).not.toHaveBeenCalled();
      expect(createSale).not.toHaveBeenCalled();
    });

    it("the kept walk-in RECORD named by customerId (dto.walkIn false) + ON_ACCOUNT is 400 WALK_IN_NO_ACCOUNT, nothing written", async () => {
      prisma.customer.findFirst.mockResolvedValue({ id: "cust-w", isWalkIn: true });
      expect(await codeOf(service.ring(named({ method: "ON_ACCOUNT" }) as never, staff))).toBe(
        "WALK_IN_NO_ACCOUNT",
      );
      expect(createSale).not.toHaveBeenCalled();
    });

    it("W-913: the kept walk-in RECORD with a legacy open credit rings like dto.walkIn (auto-apply ON): the credit is never consulted", async () => {
      prisma.customer.findFirst.mockResolvedValue({ id: "cust-w", isWalkIn: true });
      prisma.tenantConfig.findUnique.mockResolvedValue({ creditAutoApplyOnSend: true });
      prisma.creditNote.findMany.mockResolvedValue([{ amount: 10, amountUsed: 4 }]);
      await service.ring(named({ method: "CASH" }) as never, staff);
      expect(createSale).toHaveBeenCalledTimes(1);
      expect(prisma.creditNote.findMany).not.toHaveBeenCalled();
    });

    it("the kept walk-in RECORD gets the walk-in tender rule: CASH $20 on $50 is COUNTER_TENDER_SHORT from beforeWrite, nothing recorded", async () => {
      prisma.customer.findFirst.mockResolvedValue({ id: "cust-w", isWalkIn: true });
      createSale.mockImplementation(async (_d: any, _u: any, sale: any) => {
        await sale.beforeWrite?.({ total: 50 });
        return { id: "inv-1", orderId: "ord-1", invoiceNumber: "INV-1" };
      });
      expect(
        await codeOf(service.ring(named({ method: "CASH", amount: 20 }) as never, staff)),
      ).toBe("COUNTER_TENDER_SHORT");
      expect(recordPayment).not.toHaveBeenCalled();
    });

    it("the kept walk-in RECORD suppresses the INVOICE_SENT email, like dto.walkIn", async () => {
      prisma.customer.findFirst.mockResolvedValue({ id: "cust-w", isWalkIn: true });
      await service.ring(named({ method: "CASH" }) as never, staff);
      expect(createSale.mock.calls[0][2].suppressInvoiceNotify).toBe(true);
      expect(typeof createSale.mock.calls[0][2].beforeWrite).toBe("function");
    });

    it("a normal account customer (isWalkIn false or null) may still ring ON_ACCOUNT", async () => {
      for (const isWalkIn of [false, null]) {
        prisma.customer.findFirst.mockResolvedValue({ id: "cust-1", isWalkIn });
        await service.ring(named({ method: "ON_ACCOUNT" }) as never, staff);
      }
      expect(createSale).toHaveBeenCalledTimes(2);
    });

    it("another tenant's customer id is a 404 (tenant-scoped lookup) before anything is created", async () => {
      prisma.customer.findFirst.mockResolvedValue(null);
      await expect(service.ring(named({ method: "CASH" }) as never, staff)).rejects.toMatchObject({
        status: 404,
      });
      expect(createSale).not.toHaveBeenCalled();
    });

    it("another tenant's / unknown product id is a 404 before anything is created", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      await expect(service.ring(named({ method: "CASH" }) as never, staff)).rejects.toMatchObject({
        status: 404,
      });
      expect(createSale).not.toHaveBeenCalled();
    });

    it("a walk-in sale sells to the tenant's walk-in customer and suppresses the INVOICE_SENT email", async () => {
      await service.ring(
        { walkIn: true, items: [item], payment: { method: "CASH" } } as never,
        staff,
      );
      expect(walkIn.getOrCreateWalkIn).toHaveBeenCalledTimes(1);
      expect(createSale.mock.calls[0][0].customerId).toBe("cust-walkin");
      expect(createSale.mock.calls[0][2].suppressInvoiceNotify).toBe(true);
    });

    it("a named customer's sale does NOT suppress the invoice email", async () => {
      await service.ring(named({ method: "CASH" }) as never, staff);
      expect(createSale.mock.calls[0][2].suppressInvoiceNotify).toBeFalsy();
    });

    // W-913 (SA-932 §A): the sweep predicate excludes the walk-in account, so a legacy open credit on it is never applied
    // and never a reason to refuse a sale. The WALK_IN_OPEN_CREDIT guard is retired; the code stays in the list for old clients.
    it("a walk-in sale with a legacy open credit on the account goes through (auto-apply ON): the credit is never consulted", async () => {
      prisma.tenantConfig.findUnique.mockResolvedValue({ creditAutoApplyOnSend: true });
      prisma.creditNote.findMany.mockResolvedValue([{ amount: 10, amountUsed: 4 }]);
      await expect(
        service.ring({ walkIn: true, items: [item], payment: { method: "CASH" } } as never, staff),
      ).resolves.toBeDefined();
      expect(createSale).toHaveBeenCalledTimes(1);
      expect(prisma.creditNote.findMany).not.toHaveBeenCalled();
    });
  });

  // ── 4. lines + 5. sequence ─────────────────────────────────────────────────
  describe("lines and sequence", () => {
    it("hands create() (via createSale) the lines as the writer stores them (qty always set); priceReason becomes overrideReason", async () => {
      prisma.product.findMany.mockResolvedValue([{ id: "p1", unitsPerBox: 4 }]);
      await service.ring(
        named(
          { method: "CASH" },
          {
            notes: "front desk",
            items: [
              { productId: "p1", boxes: 1, pieces: 3, unitPrice: 4.5, priceReason: "damaged box" },
              { productId: "p1", qty: 2 },
            ],
          },
        ) as never,
        staff,
        "key-1",
      );
      const dto = createSale.mock.calls[0][0];
      expect(dto).toMatchObject({
        customerId: "cust-1",
        notes: "front desk",
        deliveredNow: true,
        idempotencyKey: "key-1",
      });
      expect(dto.items).toEqual([
        {
          productId: "p1",
          qty: 7, // 1 box of 4 + 3 pieces: the integer the writer stores, so a same-key replay matches
          boxes: 1,
          pieces: 3,
          unitPrice: 4.5,
          overrideReason: "damaged box",
        },
        { productId: "p1", qty: 2 },
      ]);
    });

    it("create()'s existing 400 for an unreasoned price override surfaces untouched", async () => {
      const boom = new BadRequestException("A reason is required to change Widget");
      createSale.mockRejectedValue(boom);
      await expect(
        service.ring(
          named({ method: "CASH" }, { items: [{ ...item, unitPrice: 1 }] }) as never,
          staff,
        ),
      ).rejects.toBe(boom);
      expect(recordPayment).not.toHaveBeenCalled();
    });

    it("createSale is called as a PICKUP counter sale, THEN recordPayment runs; ON_ACCOUNT records none", async () => {
      await service.ring(named({ method: "CASH" }) as never, staff);
      expect(createSale).toHaveBeenCalledWith(
        expect.objectContaining({ deliveredNow: true }),
        staff,
        expect.objectContaining({ fulfillPath: "PICKUP" }),
      );
      expect(createSale.mock.invocationCallOrder[0]).toBeLessThan(
        recordPayment.mock.invocationCallOrder[0],
      );

      recordPayment.mockClear();
      invoices = [inv("inv-1", 37.25)];
      const r = await service.ring(named({ method: "ON_ACCOUNT" }) as never, staff);
      expect(recordPayment).not.toHaveBeenCalled();
      expect(r).toMatchObject({
        total: 37.25,
        paid: 0,
        balanceDue: 37.25,
        paymentRecorded: true,
      });
      expect(r.paymentId).toBeUndefined();
    });

    it("never touches stock itself: the only decrement is create()'s own (no inventory collaborator)", () => {
      expect(Object.keys(service as object).filter((k) => /stock|inventory/i.test(k))).toEqual([]);
    });
  });

  // ── 7. money ───────────────────────────────────────────────────────────────
  describe("money", () => {
    it("a VOID sibling invoice of the order is not read back: not the invoice id, not the total, not the balance", async () => {
      const voided = { ...inv("inv-void", 10, [], 0), status: "VOID" };
      invoices = [voided, inv("inv-1", 37.25, [], 1)];
      const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff);
      expect(recordPayment).toHaveBeenCalledTimes(1);
      expect(recordPayment).toHaveBeenCalledWith(
        "inv-1",
        expect.objectContaining({ amount: 37.25 }),
        {
          tillLockHeld: true,
          paymentAttempt: expect.anything(),
          by: { via: "COUNTER", userId: "op-1" },
          refDedupe: expect.anything(),
        },
      );
      expect(r).toMatchObject({
        invoiceId: "inv-1",
        total: 37.25,
        paid: 37.25,
        balanceDue: 0,
        change: 12.75,
      });
    });

    it("a WRITTEN_OFF sibling is excluded too (recordPayment refuses both statuses)", async () => {
      invoices = [
        { ...inv("inv-wo", 10, [], 0), status: "WRITTEN_OFF" },
        inv("inv-1", 37.25, [], 1),
      ];
      const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff);
      expect(r).toMatchObject({ invoiceId: "inv-1", total: 37.25, balanceDue: 0 });
    });

    it("CASH 50 on 37.25: pays 37.25, change 12.75, balance 0", async () => {
      const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff);
      expect(recordPayment).toHaveBeenCalledWith(
        "inv-1",
        {
          amount: 37.25,
          method: "CASH",
          reference: undefined,
          paidAt: expect.any(String), // SA-750r3: dated from the database clock
        },
        {
          tillLockHeld: true,
          paymentAttempt: expect.anything(),
          by: { via: "COUNTER", userId: "op-1" },
          refDedupe: expect.anything(),
        },
      );
      expect(r).toEqual({
        orderId: "ord-1",
        lines: [],
        orderNumber: "ORD-1",
        invoiceId: "inv-1",
        invoiceIds: ["inv-1"],
        invoiceNumber: "N-inv-1",
        total: 37.25,
        paid: 37.25,
        balanceDue: 0,
        change: 12.75,
        cashTendered: 50,
        paymentId: "pay-inv-1",
        method: "CASH",
        paymentRecorded: true,
        tenderPaid: 37.25,
        returnCredit: 0,
        tenderMethods: [{ method: "CASH", amount: 37.25 }],
        returnLines: { applied: 0, refunded: 0, kept: 0, used: 0, pending: false },
        toCollect: "NONE", // SA-1026: every sale reads its state back, NONE unless marked
      });
    });

    it("CARD exact: recorded as CREDIT_CARD with the reference; no change", async () => {
      const r = await service.ring(named({ method: "CARD", reference: "auth-77" }) as never, staff);
      expect(recordPayment).toHaveBeenCalledWith(
        "inv-1",
        {
          amount: 37.25,
          method: "CREDIT_CARD",
          reference: "auth-77",
          paidAt: expect.any(String), // SA-750r3: dated from the database clock
        },
        {
          tillLockHeld: true,
          paymentAttempt: expect.anything(),
          by: { via: "COUNTER", userId: "op-1" },
          refDedupe: expect.anything(),
        },
      );
      expect(r.change).toBeUndefined();
      expect(r.balanceDue).toBe(0);
    });

    it("CHECK without a number is 400 COUNTER_CHECK_NUMBER_REQUIRED BEFORE the sale is created", async () => {
      expect(await codeOf(service.ring(named({ method: "CHECK" }) as never, staff))).toBe(
        "COUNTER_CHECK_NUMBER_REQUIRED",
      );
      expect(createSale).not.toHaveBeenCalled();
    });

    describe("post-dated check (interim guard: a check dated after the TENANT's today is never tendered)", () => {
      const FAKE_ALL_BUT_DATE = [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ] as never;
      const at = (iso: string, timezone: string | null) => {
        jest.useFakeTimers({ now: new Date(iso), doNotFake: FAKE_ALL_BUT_DATE });
        prisma.tenantConfig.findUnique.mockResolvedValue({
          creditAutoApplyOnSend: true,
          timezone,
        });
      };
      afterEach(() => jest.useRealTimers());
      const check = (checkDate?: string) =>
        named({ method: "CHECK", reference: "1042", ...(checkDate ? { checkDate } : {}) });

      it("tenant tomorrow: 400 COUNTER_CHECK_POSTDATED and NOTHING is written", async () => {
        at("2026-10-22T15:00:00Z", "UTC");
        const e = await errorOf(service.ring(check("2026-10-23") as never, staff));
        expect(e).toBeInstanceOf(BadRequestException);
        expect(e.getResponse().code).toBe("COUNTER_CHECK_POSTDATED");
        expect(createSale).not.toHaveBeenCalled();
        expect(recordPayment).not.toHaveBeenCalled();
        expect(walkIn.getOrCreateWalkIn).not.toHaveBeenCalled();
        expect(prisma.order.updateMany).not.toHaveBeenCalled();
      });

      it("a walk-in sale with a post-dated check is refused the same way, before the walk-in row exists", async () => {
        at("2026-10-22T15:00:00Z", "UTC");
        const dto = {
          walkIn: true,
          items: [item],
          payment: { method: "CHECK", reference: "7", checkDate: "2026-12-01" },
        };
        expect(await codeOf(service.ring(dto as never, staff))).toBe("COUNTER_CHECK_POSTDATED");
        expect(walkIn.getOrCreateWalkIn).not.toHaveBeenCalled();
        expect(createSale).not.toHaveBeenCalled();
      });

      it.each([
        ["today", "2026-10-22"],
        ["yesterday", "2026-10-21"],
        ["a year ago", "2025-10-22"],
      ])("a check dated %s is tendered as before (201, paid)", async (_n, d) => {
        at("2026-10-22T15:00:00Z", "UTC");
        const r = await service.ring(check(d) as never, staff);
        expect(createSale).toHaveBeenCalledTimes(1);
        expect(recordPayment).toHaveBeenCalledWith(
          "inv-1",
          expect.objectContaining({ method: "CHECK", reference: "1042", amount: 37.25 }),
          {
            tillLockHeld: true,
            paymentAttempt: expect.anything(),
            by: { via: "COUNTER", userId: "op-1" },
            refDedupe: expect.anything(),
          },
        );
        expect(r.paymentRecorded).toBe(true);
      });

      it("no checkDate (older client): unchanged and tendered", async () => {
        at("2026-10-22T15:00:00Z", "UTC");
        const r = await service.ring(check() as never, staff);
        expect(r.paymentRecorded).toBe(true);
      });

      it("a future checkDate on a non-check method is ignored (CASH is not a dated instrument)", async () => {
        at("2026-10-22T15:00:00Z", "UTC");
        const r = await service.ring(
          named({ method: "CASH", checkDate: "2026-12-01" }) as never,
          staff,
        );
        expect(r.paymentRecorded).toBe(true);
      });

      it("west of UTC: it is already the 22nd in UTC but the tenant's day is the 21st, so the 22nd is TOMORROW (refused) and the 21st is today (tendered)", async () => {
        at("2026-10-22T03:00:00Z", "America/Los_Angeles");
        expect(await codeOf(service.ring(check("2026-10-22") as never, staff))).toBe(
          "COUNTER_CHECK_POSTDATED",
        );
        expect(createSale).not.toHaveBeenCalled();
        const r = await service.ring(check("2026-10-21") as never, staff);
        expect(r.paymentRecorded).toBe(true);
      });

      it("east of UTC: UTC is still the 22nd but the tenant's day is the 23rd, so the 23rd is today (NO false refusal) and the 24th is refused", async () => {
        at("2026-10-22T20:00:00Z", "Pacific/Auckland");
        const r = await service.ring(check("2026-10-23") as never, staff);
        expect(r.paymentRecorded).toBe(true);
        createSale.mockClear();
        expect(await codeOf(service.ring(check("2026-10-24") as never, staff))).toBe(
          "COUNTER_CHECK_POSTDATED",
        );
        expect(createSale).not.toHaveBeenCalled();
      });

      it("a tenant with no configured zone judges its day in UTC", async () => {
        at("2026-10-22T23:30:00Z", null);
        expect(await codeOf(service.ring(check("2026-10-23") as never, staff))).toBe(
          "COUNTER_CHECK_POSTDATED",
        );
      });
    });

    it("CASH 20 on a 37.25 sale: a PARTIAL payment of 20, paid 20, balanceDue read back from storage, no change", async () => {
      const r = await service.ring(named({ method: "CASH", amount: 20 }) as never, staff);
      expect(recordPayment).toHaveBeenCalledWith(
        "inv-1",
        {
          amount: 20,
          method: "CASH",
          reference: undefined,
          paidAt: expect.any(String), // SA-750r3: dated from the database clock
        },
        {
          tillLockHeld: true,
          paymentAttempt: expect.anything(),
          by: { via: "COUNTER", userId: "op-1" },
          refDedupe: expect.anything(),
        },
      );
      expect(r).toMatchObject({
        paid: 20,
        balanceDue: 17.25,
        paymentRecorded: true,
        paymentId: "pay-inv-1",
      });
      expect(r.change).toBeUndefined();
      expect(r.paymentErrorCode).toBeUndefined();
    });

    it("a zero CASH tender: the sale stands (open invoice), 201 paymentRecorded:false TENDER_SHORT, no payment", async () => {
      const r = await service.ring(named({ method: "CASH", amount: 0 }) as never, staff);
      expect(recordPayment).not.toHaveBeenCalled();
      expect(r).toMatchObject({
        paymentRecorded: false,
        paymentErrorCode: "COUNTER_TENDER_SHORT",
        paid: 0,
        balanceDue: 37.25,
      });
    });

    it("CARD above the total is COUNTER_PAYMENT_EXCEEDS_TOTAL, nothing recorded", async () => {
      const r = await service.ring(named({ method: "CARD", amount: 99 }) as never, staff);
      expect(recordPayment).not.toHaveBeenCalled();
      expect(r).toMatchObject({
        paymentRecorded: false,
        paymentErrorCode: "COUNTER_PAYMENT_EXCEEDS_TOTAL",
      });
    });

    it("the tender is judged against the POST-send balance (credit already applied by send)", async () => {
      invoices = [
        inv("inv-1", 40, [{ id: "cn-pay", amount: 10, method: "CREDIT_NOTE", status: "PAID" }]),
      ];
      const r = await service.ring(named({ method: "CASH", amount: 30 }) as never, staff);
      expect(recordPayment).toHaveBeenCalledWith("inv-1", expect.objectContaining({ amount: 30 }), {
        tillLockHeld: true,
        paymentAttempt: expect.anything(),
        by: { via: "COUNTER", userId: "op-1" },
        refDedupe: expect.anything(),
      });
      expect(r).toMatchObject({ total: 40, paid: 40, balanceDue: 0, paymentRecorded: true });
      // a 30 cash tender on the 30 left after the credit: nothing handed back
      expect(r.change).toBe(0);
    });

    it("mixed regulated order: sibling invoices are paid oldest-first from one tender", async () => {
      invoices = [inv("inv-1", 30, [], 1), inv("inv-2", 7.25, [], 2)];
      const r = await service.ring(named({ method: "CASH", amount: 40 }) as never, staff);
      expect(recordPayment.mock.calls.map((c) => [c[0], c[1].amount])).toEqual([
        ["inv-1", 30],
        ["inv-2", 7.25],
      ]);
      // W-2963: one payment, one Activity line; the rows themselves stay ungrouped
      const opts = recordPayment.mock.calls.map((c) => c[2]);
      expect(opts.map((o) => o.laterPart)).toEqual([false, true]);
      expect(opts[0].lineGroupId).toBeTruthy();
      expect(opts[1].lineGroupId).toBe(opts[0].lineGroupId);
      expect(opts[0].paymentGroupId).toBeUndefined();
      expect(r).toMatchObject({ total: 37.25, paid: 37.25, balanceDue: 0, change: 2.75 });
    });
  });

  // ── 8. refusals ────────────────────────────────────────────────────────────
  describe("refusals and partial failure", () => {
    it.each(["CREDIT_LIMIT_EXCEEDED", "REGULATED_AUTH_REQUIRED", "SELLING_RESTRICTED"])(
      "create()'s %s 409 propagates unchanged and no payment is attempted",
      async (code) => {
        const boom = new ConflictException({ code, message: "refused" });
        createSale.mockRejectedValue(boom);
        await expect(service.ring(named({ method: "CASH" }) as never, staff)).rejects.toBe(boom);
        expect(recordPayment).not.toHaveBeenCalled();
      },
    );

    it("recordPayment failing AFTER the sale committed: 201, paymentRecorded:false, the invoice stays open", async () => {
      recordPayment.mockRejectedValue(new Error("db went away"));
      const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff);
      expect(r).toMatchObject({
        invoiceId: "inv-1",
        total: 37.25,
        paid: 0,
        balanceDue: 37.25,
        paymentRecorded: false,
        paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
      });
      expect(r.change).toBeUndefined(); // no money moved, so no change is owed
    });
  });

  // ── 9. idempotency ─────────────────────────────────────────────────────────
  describe("Idempotency-Key", () => {
    it("the same key twice: createSale replays, exactly ONE payment, identical response + replayed:true", async () => {
      const first = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      replay = true;
      const second = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      expect(recordPayment).toHaveBeenCalledTimes(1);
      expect(second).toEqual({ ...first, replayed: true });
      expect(first.replayed).toBeUndefined();
    });

    it("a replay after a refused (zero) tender finishes the sale when retried with a corrected payment", async () => {
      await service.ring(named({ method: "CASH", amount: 0 }) as never, staff, "k");
      expect(recordPayment).not.toHaveBeenCalled();
      replay = true;
      const retry = await service.ring(named({ method: "CASH", amount: 40 }) as never, staff, "k");
      expect(recordPayment).toHaveBeenCalledTimes(1);
      expect(retry).toMatchObject({ paymentRecorded: true, paid: 37.25, replayed: true });
    });

    it("a replay after a PARTIAL payment records nothing more and reports what is stored", async () => {
      await service.ring(named({ method: "CASH", amount: 20 }) as never, staff, "k");
      replay = true;
      const again = await service.ring(named({ method: "CASH", amount: 20 }) as never, staff, "k");
      expect(recordPayment).toHaveBeenCalledTimes(1);
      expect(again).toMatchObject({
        paid: 20,
        balanceDue: 17.25,
        paymentRecorded: true,
        replayed: true,
      });
    });

    it("paymentRecorded on a replay comes from what is STORED, not from this call", async () => {
      invoices = [
        inv("inv-1", 37.25, [{ id: "p0", amount: 37.25, method: "CASH", status: "PAID" }]),
      ];
      replay = true;
      const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      expect(recordPayment).not.toHaveBeenCalled();
      expect(r).toMatchObject({ paymentRecorded: true, paid: 37.25, paymentId: "p0" });
    });

    it("a VOID payment does not count: the replay records a fresh one", async () => {
      invoices = [
        inv("inv-1", 37.25, [{ id: "p0", amount: 37.25, method: "CASH", status: "VOID" }]),
      ];
      replay = true;
      await service.ring(named({ method: "CASH" }) as never, staff, "k");
      expect(recordPayment).toHaveBeenCalledTimes(1);
    });

    it("a concurrent double submit: the loser's payment is refused by the invoice lock, the stored payment makes it paymentRecorded:true, one payment exists", async () => {
      // Both requests read the invoice before either paid (the stale first read of the loser).
      const stale = invoices.map((i) => ({
        ...i,
        payments: [] as any[],
        invoiceNumber: "N-inv-1",
      }));
      await service.ring(named({ method: "CASH" }) as never, staff, "k");
      replay = true;
      prisma.invoice.findMany.mockResolvedValueOnce(stale);
      const loser = await service.ring(named({ method: "CASH" }) as never, staff, "k");
      expect(recordPayment).toHaveBeenCalledTimes(2); // the loser tried; the invoice row lock said no
      expect(invoices[0].payments).toHaveLength(1);
      expect(loser).toMatchObject({ paymentRecorded: true, replayed: true, paid: 37.25 });
    });
  });

  describe("serialised tender (SA-672 M1) and a failing sibling allocation (M2)", () => {
    const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

    it("the payment step runs inside the shared counter-tender advisory lock keyed on the order", async () => {
      await service.ring(named({ method: "CASH", amount: 20 }) as never, staff, "k");
      expect(mockLockCalls).toEqual([{ family: "counter-tender", key: "ord-1", mode: "wait" }]);
    });

    it("two concurrent same-key SHORT tenders record exactly ONE payment", async () => {
      // A slow recordPayment holds the race window open: without the lock both calls read 'no tender yet'.
      recordPayment.mockImplementation(async (invoiceId: string, dto: any) => {
        await tick();
        invoices
          .find((i) => i.id === invoiceId)!
          .payments.push({
            id: `pay-${invoiceId}`,
            amount: dto.amount,
            method: dto.method,
            status: "PAID",
          });
        return { id: invoiceId, createdPaymentId: `pay-${invoiceId}` };
      });
      const [a, b] = await Promise.all([
        service.ring(named({ method: "CASH", amount: 20 }) as never, staff, "k"),
        service.ring(named({ method: "CASH", amount: 20 }) as never, staff, "k"),
      ]);
      expect(recordPayment).toHaveBeenCalledTimes(1);
      expect(invoices[0].payments).toHaveLength(1);
      expect(a).toMatchObject({ paid: 20, balanceDue: 17.25, paymentRecorded: true });
      expect(b).toMatchObject({ paid: 20, balanceDue: 17.25, paymentRecorded: true });
    });

    it.each([
      ["a lock timeout", () => new LockTimeoutError("counter-tender", "ord-1", 20000)],
      ["an unavailable lock connection", () => new LockUnavailableError(new Error("pool"))],
    ])(
      "%s AFTER the sale committed => 201 paymentRecorded:false + a code, never a 500",
      async (_n, mk) => {
        mockLockFailure.error = mk();
        const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
        expect(recordPayment).not.toHaveBeenCalled();
        expect(r).toMatchObject({
          orderId: "ord-1",
          invoiceId: "inv-1",
          total: 37.25,
          paid: 0,
          balanceDue: 37.25,
          paymentRecorded: false,
          paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
        });
        expect(r.change).toBeUndefined();
      },
    );

    it("a non-lock failure inside the locked section still propagates (only the lock errors are mapped)", async () => {
      mockLockFailure.error = new Error("boom");
      await expect(
        service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k"),
      ).rejects.toThrow("boom");
    });

    it("a replay after a failed sibling allocation RESUMES: only the missing part is recorded, paid = total", async () => {
      invoices = [inv("inv-1", 30, [], 1), inv("inv-2", 20, [], 2)];
      let failSibling = true;
      recordPayment.mockImplementation(async (invoiceId: string, dto: any) => {
        if (invoiceId === "inv-2" && failSibling)
          throw new BadRequestException("regulated refused");
        invoices
          .find((i) => i.id === invoiceId)!
          .payments.push({
            id: `pay-${invoiceId}`,
            amount: dto.amount,
            method: dto.method,
            status: "PAID",
          });
        return { id: invoiceId, createdPaymentId: `pay-${invoiceId}` };
      });
      const first = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      expect(first).toMatchObject({ paid: 30, balanceDue: 20, paymentRecorded: false });

      failSibling = false;
      replay = true;
      recordPayment.mockClear();
      const second = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      expect(recordPayment).toHaveBeenCalledTimes(1);
      expect(recordPayment).toHaveBeenCalledWith("inv-2", expect.objectContaining({ amount: 20 }), {
        tillLockHeld: true,
        paymentAttempt: expect.anything(),
        by: { via: "COUNTER", userId: "op-1" },
        refDedupe: expect.anything(),
      });
      expect(second).toMatchObject({
        total: 50,
        paid: 50,
        balanceDue: 0,
        paymentRecorded: true,
        replayed: true,
      });
      expect(invoices[0].payments).toHaveLength(1); // sibling 1 is never charged twice
      // Row 498: the resumed call's attempt is seeded with the sale's stored tender rows, so the shortfall payment
      // never collides with sibling 1's payment under the same reference.
      expect([...recordPayment.mock.calls[0][2].paymentAttempt.ids]).toContain("pay-inv-1");
    });

    it("row 498: the sibling payments of one sale share ONE payment attempt (they never collide on the reference)", async () => {
      invoices = [inv("inv-1", 30, [], 1), inv("inv-2", 30, [], 2)];
      recordPayment.mockImplementation(async (invoiceId: string) => ({ id: invoiceId }));
      await service.ring(named({ method: "CASH", amount: 60 }) as never, staff, "k");
      expect(recordPayment).toHaveBeenCalledTimes(2);
      const [a, b] = recordPayment.mock.calls.map((c) => c[2].paymentAttempt);
      expect(a).toBeDefined();
      expect(a).toBe(b);
    });

    it("a replay whose planned allocation is already fully stored records nothing", async () => {
      invoices = [
        inv("inv-1", 30, [{ id: "p1", amount: 30, method: "CASH", status: "PAID" }], 1),
        inv("inv-2", 20, [{ id: "p2", amount: 20, method: "CASH", status: "PAID" }], 2),
      ];
      replay = true;
      const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      expect(recordPayment).not.toHaveBeenCalled();
      expect(r).toMatchObject({ paid: 50, paymentRecorded: true });
    });

    it("a resume never over-collects: a tender above the plan on one invoice is not topped up elsewhere", async () => {
      // 20 tendered, sibling 1 already holds 20 (its whole planned share): nothing more is due.
      invoices = [
        inv("inv-1", 30, [{ id: "p1", amount: 20, method: "CASH", status: "PAID" }], 1),
        inv("inv-2", 20, [], 2),
      ];
      replay = true;
      const r = await service.ring(named({ method: "CASH", amount: 20 }) as never, staff, "k");
      expect(recordPayment).not.toHaveBeenCalled();
      expect(r).toMatchObject({ paid: 20, balanceDue: 30, paymentRecorded: true });
    });

    it("a replay whose resume still cannot record: paymentRecorded:false, NO change, balanceDue stays 20", async () => {
      invoices = [inv("inv-1", 30, [], 1), inv("inv-2", 20, [], 2)];
      recordPayment.mockImplementation(async (invoiceId: string, dto: any) => {
        if (invoiceId === "inv-2") throw new BadRequestException("regulated refused");
        invoices
          .find((i) => i.id === invoiceId)!
          .payments.push({
            id: `pay-${invoiceId}`,
            amount: dto.amount,
            method: dto.method,
            status: "PAID",
          });
        return { id: invoiceId, createdPaymentId: `pay-${invoiceId}` };
      });
      await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      replay = true;
      const again = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      expect(again).toMatchObject({
        paid: 30,
        balanceDue: 20,
        paymentRecorded: false,
        paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
      });
      expect(again.change).toBeUndefined();
    });

    it("change comes ONLY from a fully covered STORED balance, never from this call's tender against stored cash", async () => {
      // Sibling 1 holds its 30 of cash; sibling 2's recordPayment answers OK but nothing is stored for it
      // (the stored balance is still 20). This call's tender (50) minus the stored cash (30) is 20, which
      // is money still OWED, not change to hand back.
      invoices = [
        inv("inv-1", 30, [{ id: "p1", amount: 30, method: "CASH", status: "PAID" }], 1),
        inv("inv-2", 20, [], 2),
      ];
      recordPayment.mockResolvedValue({ id: "inv-2", createdPaymentId: "x" });
      replay = true;
      const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      expect(r.balanceDue).toBe(20);
      expect(r.change).toBeUndefined();
    });

    it("a fully covered stored balance returns change from the tender (CASH 60 on a 50 sale = 10)", async () => {
      invoices = [inv("inv-1", 30, [], 1), inv("inv-2", 20, [], 2)];
      const r = await service.ring(named({ method: "CASH", amount: 60 }) as never, staff, "k");
      expect(r).toMatchObject({ paid: 50, balanceDue: 0, change: 10, paymentRecorded: true });
    });

    it("a sibling-invoice allocation that throws reports paymentRecorded:false + a code, never a 500 or a silent true; paid/balance come from storage", async () => {
      invoices = [inv("inv-1", 30, [], 1), inv("inv-2", 20, [], 2)];
      recordPayment.mockImplementation(async (invoiceId: string, dto: any) => {
        if (invoiceId === "inv-2") throw new BadRequestException("regulated line refused");
        invoices
          .find((i) => i.id === invoiceId)!
          .payments.push({
            id: `pay-${invoiceId}`,
            amount: dto.amount,
            method: dto.method,
            status: "PAID",
          });
        return { id: invoiceId, createdPaymentId: `pay-${invoiceId}` };
      });
      const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      expect(r).toMatchObject({
        total: 50,
        paid: 30,
        balanceDue: 20,
        paymentRecorded: false,
        paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
      });
      expect(r.change).toBeUndefined();
    });
  });

  describe("byKey (GET /orders/counter-sale/by-key/:key): a definitive answer about a key", () => {
    // SA-672e: a counter sale is recognised by the durable Order.counterSale marker (set only by the counter
    // POST), not by its shape: skipAutoMerge/PICKUP are written by other paths too.
    const sale = {
      id: "ord-1",
      orderNumber: "ORD-1",
      fulfillPath: "PICKUP",
      skipAutoMerge: true,
      counterSale: true,
      status: "DELIVERED",
      customerId: "cust-1",
    };

    it("found: the same body a replay would return, read back from storage, replayed:true, nothing written", async () => {
      findReplayCandidateByKey.mockResolvedValue(sale);
      invoices = [
        inv("inv-1", 37.25, [{ id: "p0", amount: 37.25, method: "CASH", status: "PAID" }]),
      ];
      const r = await service.byKey("k1");
      expect(r).toEqual({
        orderId: "ord-1",
        lines: [],
        orderNumber: "ORD-1",
        invoiceId: "inv-1",
        invoiceIds: ["inv-1"],
        invoiceNumber: "N-inv-1",
        total: 37.25,
        paid: 37.25,
        balanceDue: 0,
        paymentId: "p0",
        method: "CASH",
        paymentRecorded: true,
        replayed: true,
        tenderPaid: 37.25,
        returnCredit: 0,
        tenderMethods: [{ method: "CASH", amount: 37.25 }],
        returnLines: { applied: 0, refunded: 0, kept: 0, used: 0, pending: false },
        toCollect: "NONE", // SA-1026
      });
      expect(findReplayCandidateByKey).toHaveBeenCalledWith("k1", expect.any(String));
      expect(createSale).not.toHaveBeenCalled();
      expect(recordPayment).not.toHaveBeenCalled();
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(walkIn.getOrCreateWalkIn).not.toHaveBeenCalled();
    });

    it("matches what the POST replay returns for the same stored sale (change included: both serve it from storage)", async () => {
      invoices = [inv("inv-1", 37.25)];
      const first = await service.ring(
        named({ method: "CASH", amount: 37.25 }) as never,
        staff,
        "k",
      );
      findReplayCandidateByKey.mockResolvedValue({ ...sale, counterCashTendered: storedTendered });
      expect(await service.byKey("k")).toEqual({ ...first, replayed: true });
    });

    it("a PARTIAL stored tender (balance still owing) is NOT paymentRecorded: storage cannot tell an intended partial from an interrupted allocation, so the till must see money is owed", async () => {
      findReplayCandidateByKey.mockResolvedValue(sale);
      invoices = [inv("inv-1", 37.25, [{ id: "p0", amount: 20, method: "CASH", status: "PAID" }])];
      expect(await service.byKey("k1")).toMatchObject({
        paid: 20,
        balanceDue: 17.25,
        method: "CASH",
        paymentRecorded: false,
        paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
      });
    });

    it("recovered ON ACCOUNT: no tender, balance owing => method ON_ACCOUNT, recorded, no error (on account, not 'payment not recorded')", async () => {
      findReplayCandidateByKey.mockResolvedValue(sale);
      const r = await service.byKey("k1");
      expect(r).toMatchObject({
        paid: 0,
        balanceDue: 37.25,
        method: "ON_ACCOUNT",
        paymentRecorded: true,
      });
      expect(r.paymentErrorCode).toBeUndefined();
      expect(r.change).toBeUndefined();
    });

    // L-167: ONE read-back builds both bodies, so a recovered sale reads exactly like the POST that rang it.
    describe.each([
      ["ON_ACCOUNT", { method: "ON_ACCOUNT" }, undefined],
      ["CASH", { method: "CASH", amount: 37.25 }, undefined],
      ["CARD", { method: "CARD" }, "CREDIT_CARD"],
      ["CHECK", { method: "CHECK", reference: "1042" }, "CHECK"],
    ])("a recovered %s sale", (label, payment, _prisma) => {
      it("byKey body equals the POST body (except replayed:true)", async () => {
        invoices = [inv("inv-1", 37.25)];
        const posted = await service.ring(
          { customerId: "cust-1", items: [item], payment } as never,
          staff,
          `k-${label}`,
        );
        findReplayCandidateByKey.mockResolvedValue({
          ...sale,
          counterCashTendered: storedTendered,
        });
        const { replayed: _r, ...expected } = posted as any;
        const recovered = await service.byKey(`k-${label}`);
        expect(recovered).toEqual({ ...expected, replayed: true });
        expect(recovered.method).toBe(label);
      });
    });

    // S2: the till says which method it rang (?method=); POST's EXACT paymentRecorded rule then applies to it.
    describe("byKey(key, method): the till's own method decides, by POST's rule", () => {
      it.each(["CASH", "CARD", "CHECK"] as const)(
        "a %s sale whose tender failed completely: paymentRecorded:false + COUNTER_PAYMENT_NOT_RECORDED, never ON_ACCOUNT/true",
        async (method) => {
          findReplayCandidateByKey.mockResolvedValue(sale);
          invoices = [inv("inv-1", 37.25)];
          const r = await service.byKey("k1", method);
          expect(r).toMatchObject({
            method,
            paid: 0,
            balanceDue: 37.25,
            paymentRecorded: false,
            paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
          });
          expect(r.method).not.toBe("ON_ACCOUNT");
        },
      );

      it("ON_ACCOUNT: recorded with the balance owing (nothing was asked of the till)", async () => {
        findReplayCandidateByKey.mockResolvedValue(sale);
        invoices = [inv("inv-1", 37.25)];
        expect(await service.byKey("k1", "ON_ACCOUNT")).toMatchObject({
          method: "ON_ACCOUNT",
          balanceDue: 37.25,
          paymentRecorded: true,
        });
      });

      it.each([
        ["CASH", "CASH"],
        ["CARD", "CREDIT_CARD"],
        ["CHECK", "CHECK"],
      ] as const)("a %s sale with its tender stored is recorded", async (method, stored) => {
        findReplayCandidateByKey.mockResolvedValue(sale);
        invoices = [
          inv("inv-1", 37.25, [{ id: "p0", amount: 37.25, method: stored, status: "PAID" }]),
        ];
        expect(await service.byKey("k1", method)).toMatchObject({
          method,
          paid: 37.25,
          balanceDue: 0,
          paymentRecorded: true,
        });
      });

      it("the rule is POST's: a stored partial tender reads recorded when the till rang that method", async () => {
        findReplayCandidateByKey.mockResolvedValue(sale);
        invoices = [
          inv("inv-1", 37.25, [{ id: "p0", amount: 20, method: "CASH", status: "PAID" }]),
        ];
        expect(await service.byKey("k1", "CASH")).toMatchObject({
          paid: 20,
          balanceDue: 17.25,
          paymentRecorded: true,
        });
      });

      it("byKey with ?method equals the POST body that rang it (except replayed:true and change)", async () => {
        invoices = [inv("inv-1", 37.25)];
        const posted = await service.ring(named({ method: "CARD" }) as never, staff, "k-card");
        findReplayCandidateByKey.mockResolvedValue(sale);
        const { replayed: _r, change: _c, ...expected } = posted as any;
        expect(await service.byKey("k-card", "CARD")).toEqual({ ...expected, replayed: true });
      });

      it("without ?method today's behaviour is kept (derived from storage)", async () => {
        findReplayCandidateByKey.mockResolvedValue(sale);
        invoices = [inv("inv-1", 37.25)];
        expect(await service.byKey("k1")).toMatchObject({
          method: "ON_ACCOUNT",
          paymentRecorded: true,
        });
      });
    });

    it("the tender method maps Prisma CREDIT_CARD back to CARD", async () => {
      findReplayCandidateByKey.mockResolvedValue(sale);
      invoices = [
        inv("inv-1", 37.25, [{ id: "p0", amount: 37.25, method: "CREDIT_CARD", status: "PAID" }]),
      ];
      expect((await service.byKey("k1")).method).toBe("CARD");
    });

    it("a buyer's PICKUP order (no counterSale, no skipAutoMerge) is a 404", async () => {
      findReplayCandidateByKey.mockResolvedValue({
        ...sale,
        skipAutoMerge: false,
        counterSale: false,
      });
      const e = await service.byKey("k1").then(
        () => null,
        (err) => err,
      );
      expect(e.getResponse()).toMatchObject({ code: "COUNTER_SALE_NOT_FOUND" });
    });

    it("no invoice rows at all on a PENDING or DELIVERED order: COUNTER_SALE_INCOMPLETE (re-POST finishes it)", async () => {
      for (const status of ["PENDING", "DELIVERED"]) {
        findReplayCandidateByKey.mockResolvedValue({ ...sale, status });
        invoices = [];
        const e = await service.byKey("k1").then(
          () => null,
          (err) => err,
        );
        expect(e.getStatus()).toBe(409);
        expect(e.getResponse()).toMatchObject({
          code: "COUNTER_SALE_INCOMPLETE",
          message: expect.stringMatching(/re-POST with the same key/i),
        });
      }
    });

    // SA-672c: a voided or cancelled sale must never read as "finish it": a re-POST would invoice and charge again.
    it("ring then VOID the invoice: by-key says COUNTER_SALE_VOIDED (definitive), never INCOMPLETE", async () => {
      invoices = [inv("inv-1", 37.25)];
      await service.ring(named({ method: "CASH", amount: 40 }) as never, staff, "k-void");
      invoices[0].status = "VOID"; // the invoice was voided after the sale was rung
      findReplayCandidateByKey.mockResolvedValue({ ...sale, status: "DELIVERED" });
      const e = await service.byKey("k-void").then(
        () => null,
        (err) => err,
      );
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse()).toMatchObject({
        code: "COUNTER_SALE_VOIDED",
        message: "This sale was voided after it was rung — start a new sale.",
      });
    });

    it("only VOID / WRITTEN_OFF invoices exist: COUNTER_SALE_VOIDED", async () => {
      findReplayCandidateByKey.mockResolvedValue({ ...sale, status: "DELIVERED" });
      invoices = [
        { ...inv("inv-v", 10, [], 0), status: "VOID" },
        { ...inv("inv-w", 10, [], 1), status: "WRITTEN_OFF" },
      ];
      const e = await service.byKey("k1").then(
        () => null,
        (err) => err,
      );
      expect(e.getResponse()).toMatchObject({ code: "COUNTER_SALE_VOIDED" });
    });

    it("a CANCELLED order is COUNTER_SALE_VOIDED, even with a live invoice", async () => {
      findReplayCandidateByKey.mockResolvedValue({ ...sale, status: "CANCELLED" });
      invoices = [inv("inv-1", 37.25)];
      const e = await service.byKey("k1").then(
        () => null,
        (err) => err,
      );
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse()).toMatchObject({ code: "COUNTER_SALE_VOIDED" });
    });

    // SA-672d: a PAID sale that staff moved on is still a live sale, never "voided" (a new ring would charge twice).
    it.each(["CONFIRMED", "PARTIALLY_DELIVERED", "OUT_FOR_DELIVERY"])(
      "ring (paid) then staff move it to %s: by-key is the live read-back, not VOIDED",
      async (status) => {
        invoices = [inv("inv-1", 37.25)];
        await service.ring(named({ method: "CASH", amount: 40 }) as never, staff, "k-moved");
        findReplayCandidateByKey.mockResolvedValue({ ...sale, status });
        const r = await service.byKey("k-moved", "CASH");
        expect(r).toMatchObject({
          orderId: "ord-1",
          paid: 37.25,
          balanceDue: 0,
          paymentRecorded: true,
          replayed: true,
        });
      },
    );

    it.each(["CONFIRMED", "PARTIALLY_DELIVERED", "OUT_FOR_DELIVERY"])(
      "an order moved to %s with NO invoice rows is a definitive 409 COUNTER_SALE_CHANGED (neither VOIDED nor ORDER_CHANGED)",
      async (status) => {
        findReplayCandidateByKey.mockResolvedValue({ ...sale, status });
        invoices = [];
        const e = await service.byKey("k1").then(
          () => null,
          (err) => err,
        );
        expect(e.getStatus()).toBe(409);
        expect(e.getResponse()).toEqual({
          code: "COUNTER_SALE_CHANGED",
          message: "This sale was changed after it was rung — check with the office.",
        });
      },
    );

    it("a moved order whose invoices are all VOID is still VOIDED", async () => {
      findReplayCandidateByKey.mockResolvedValue({ ...sale, status: "CONFIRMED" });
      invoices = [{ ...inv("inv-v", 10, [], 0), status: "VOID" }];
      const e = await service.byKey("k1").then(
        () => null,
        (err) => err,
      );
      expect(e.getResponse()).toMatchObject({ code: "COUNTER_SALE_VOIDED" });
    });

    it("ring then cancel the order: by-key is VOIDED", async () => {
      invoices = [inv("inv-1", 37.25)];
      await service.ring(named({ method: "CASH", amount: 40 }) as never, staff, "k-cancel");
      findReplayCandidateByKey.mockResolvedValue({ ...sale, status: "CANCELLED" });
      const e = await service.byKey("k-cancel").then(
        () => null,
        (err) => err,
      );
      expect(e.getResponse()).toMatchObject({ code: "COUNTER_SALE_VOIDED" });
    });

    it("not found: 404 with the coded COUNTER_SALE_NOT_FOUND (a definitive 'no sale for this key')", async () => {
      const e = await service.byKey("nope").then(
        () => null,
        (err) => err,
      );
      expect(e.getStatus()).toBe(404);
      expect(e.getResponse()).toMatchObject({ code: "COUNTER_SALE_NOT_FOUND" });
    });

    it("an ordinary PICKUP + skipAutoMerge order (counterSale false) found by the key is not a sale: coded 404", async () => {
      findReplayCandidateByKey.mockResolvedValue({ ...sale, counterSale: false });
      const e = await service.byKey("k1").then(
        () => null,
        (err) => err,
      );
      expect(e).toBeInstanceOf(NotFoundException);
      expect(e.getResponse()).toMatchObject({ code: "COUNTER_SALE_NOT_FOUND" });
    });

    it("an order with no counterSale field at all (an older shape) is not a sale: coded 404", async () => {
      const { counterSale: _c, ...bare } = sale;
      findReplayCandidateByKey.mockResolvedValue(bare);
      const e = await service.byKey("k1").then(
        () => null,
        (err) => err,
      );
      expect(e).toBeInstanceOf(NotFoundException);
      expect(e.getResponse()).toMatchObject({ code: "COUNTER_SALE_NOT_FOUND" });
    });

    it("a counter sale whose fulfillPath later moved off PICKUP is still a live sale (the marker, not the shape)", async () => {
      findReplayCandidateByKey.mockResolvedValue({ ...sale, fulfillPath: "SHIP" });
      invoices = [inv("inv-1", 37.25)];
      await expect(service.byKey("k1")).resolves.toMatchObject({
        orderId: "ord-1",
        replayed: true,
      });
    });

    it("is NOT gated by the counter capability: it answers even when the counter is off", async () => {
      reader.get.mockResolvedValue(cap("off"));
      findReplayCandidateByKey.mockResolvedValue(sale);
      await expect(service.byKey("k1")).resolves.toMatchObject({ orderId: "ord-1" });
      expect(reader.get).not.toHaveBeenCalled();
    });

    it("a caller with no tenant scope is refused (the lookup would otherwise span every tenant)", async () => {
      prisma.getTenantId.mockReturnValue(null);
      findReplayCandidateByKey.mockResolvedValue(sale);
      await expect(service.byKey("k1")).rejects.toMatchObject({ status: 403 });
      expect(findReplayCandidateByKey).not.toHaveBeenCalled();
    });
  });
  // ── POS-5: price edit behind canEditPrices ────────────────────────────────
  describe("price edit (POS-5)", () => {
    const admin = { sub: "adm-1", role: "TENANT_ADMIN", tenantId: "t-1" } as never;
    const superAdmin = { sub: "sa-1", role: "SUPER_ADMIN", tenantId: "t-1" } as never;
    const priced = { productId: "p1", qty: 2, unitPrice: 9, priceReason: "damaged box" };
    const storedLine = {
      productId: "p1",
      unitPrice: 9,
      originalPrice: 10,
      priceType: "DISCOUNTED",
      overrideReason: "damaged box",
      overriddenBy: "adm-1",
    };
    const sendOpts = () => createSale.mock.calls[0][2];

    // SA-762r Ruling A: the gate is staffMay(role, "EDIT_LINE_PRICE"). Owner ruling 10-07: an operator may reprice
    // (F4: SUPER_ADMIN is not in the row until the other price paths move onto staffMay).
    const driver = { sub: "drv-1", role: "DRIVER", tenantId: "t-1" } as never;
    it.each([
      ["OPERATOR", staff, true],
      ["TENANT_ADMIN", admin, true],
      ["SUPER_ADMIN", superAdmin, false],
      ["DRIVER", driver, false],
    ])("%s: create() is told priceEditAllowed = %s", async (_r, user, allowed) => {
      await service.ring(named({ method: "CASH" }) as never, user);
      expect(sendOpts().priceEditAllowed).toBe(allowed);
    });

    it("T-R1 (counter half): an OPERATOR denied PRICING is told priceEditAllowed = false, whatever the permissions mode", async () => {
      prisma.user.findFirst.mockResolvedValue({
        deniedPermissionGroups: ["PRICING"],
        permissionsVersion: 1,
      });
      await service.ring(named({ method: "CASH" }) as never, staff);
      expect(sendOpts().priceEditAllowed).toBe(false);
    });

    it("an OPERATOR rings a sale with a changed price: rung (not 403 PRICE_EDIT_NOT_PERMITTED), price applied, ONE price-edited audit row", async () => {
      // createSale stands in for create()'s own gate (pinned in orders.counter-price-edit.spec.ts): it refuses a
      // real price change exactly when the counter passed priceEditAllowed === false.
      createSale.mockImplementation(async (_dto: any, _u: any, sale: any) => {
        if (sale.priceEditAllowed === false) {
          const { ForbiddenException } = jest.requireActual("@nestjs/common");
          throw new ForbiddenException({ code: "PRICE_EDIT_NOT_PERMITTED", message: "no" });
        }
        return { id: "inv-1", orderId: "ord-1", invoiceNumber: "INV-1" };
      });
      prisma.order.findFirst.mockResolvedValue({
        id: "ord-1",
        orderNumber: "ORD-1",
        lineItems: [{ ...storedLine, overriddenBy: "op-1" }],
      });
      const res = await service.ring(
        named({ method: "CASH" }, { items: [priced] }) as never,
        staff,
        "k-1",
      );
      expect(res).toMatchObject({ orderId: "ord-1" });
      expect(sendOpts().priceEditAllowed).toBe(true);
      expect(audit.log).toHaveBeenCalledTimes(1);
      expect(audit.log.mock.calls[0][0]).toMatchObject({
        userId: "op-1",
        action: "counter-sale.price-edited",
        entityId: "ord-1",
        meta: {
          lines: [{ productId: "p1", originalPrice: 10, unitPrice: 9, reason: "damaged box" }],
        },
      });
    });

    it("a refusal from create() (403 PRICE_EDIT_NOT_PERMITTED) leaves everything unwritten: no payment, no audit row", async () => {
      const { ForbiddenException } = jest.requireActual("@nestjs/common");
      createSale.mockRejectedValue(
        new ForbiddenException({ code: "PRICE_EDIT_NOT_PERMITTED", message: "no" }),
      );
      const e = await errorOf(
        service.ring(named({ method: "CASH" }, { items: [priced] }) as never, staff, "k-1"),
      );
      expect(e.getStatus()).toBe(403);
      expect(e.getResponse().code).toBe("PRICE_EDIT_NOT_PERMITTED");
      expect(recordPayment).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
      expect(mockLockCalls).toHaveLength(0);
    });

    it("an admin sale with an edited line writes exactly ONE counter-sale.price-edited row, from STORED values", async () => {
      prisma.order.findFirst.mockResolvedValue({
        id: "ord-1",
        orderNumber: "ORD-1",
        lineItems: [storedLine],
      });
      prisma.product.findMany.mockResolvedValue([{ id: "p1", pricePerUnit: 10, priceTier2: 9.5 }]);
      prisma.customer.findFirst.mockResolvedValue({ id: "cust-1", pricingTier: 2 });
      const imp = { ...(admin as object), impersonatedBy: "plat-1" } as never;
      await service.ring(named({ method: "CASH" }, { items: [priced] }) as never, imp, "k-1");
      expect(audit.log).toHaveBeenCalledTimes(1);
      expect(audit.log).toHaveBeenCalledWith({
        tenantId: "test-tenant",
        userId: "adm-1",
        impersonatedBy: "plat-1",
        action: "counter-sale.price-edited",
        entityType: "Order",
        entityId: "ord-1",
        meta: {
          orderNumber: "ORD-1",
          lines: [
            {
              productId: "p1",
              originalPrice: 10,
              tierPrice: 9.5,
              unitPrice: 9,
              priceType: "DISCOUNTED",
              reason: "damaged box",
            },
          ],
        },
      });
    });

    it("the audit row records the TIER price the edit started from, next to the LIST price (customer tier, per-product override, null when unresolved)", async () => {
      prisma.order.findFirst.mockResolvedValue({
        id: "ord-1",
        orderNumber: "ORD-1",
        lineItems: [
          { ...storedLine, productId: "p1" },
          { ...storedLine, productId: "p2", originalPrice: 20, unitPrice: 15 },
          { ...storedLine, productId: "p3", originalPrice: 5, unitPrice: 4 },
          { ...storedLine, productId: null, originalPrice: null, unitPrice: 3 },
        ],
      });
      prisma.customer.findFirst.mockResolvedValue({ id: "cust-1", pricingTier: 3 });
      // p2 carries a per-product tier override (tier 2); p1 follows the customer's default tier 3.
      prisma.customerPrice.findMany.mockResolvedValue([{ productId: "p2", pricingTier: 2 }]);
      // the first product read is the sale's own existence check (the one item); the second is the tier lookup
      prisma.product.findMany.mockResolvedValueOnce([{ id: "p1", pricePerUnit: 10 }]);
      prisma.product.findMany.mockResolvedValue([
        { id: "p1", pricePerUnit: 10, priceTier2: 9.5, priceTier3: 9.25 },
        { id: "p2", pricePerUnit: 20, priceTier2: 18, priceTier3: 17 },
      ]);
      await service.ring(named({ method: "CASH" }, { items: [priced] }) as never, admin, "k-1");
      const lines = audit.log.mock.calls[0][0].meta.lines;
      expect(lines.map((l: any) => [l.productId, l.originalPrice, l.tierPrice])).toEqual([
        ["p1", 10, 9.25],
        ["p2", 20, 18],
        ["p3", 5, null],
        [null, null, null],
      ]);
    });

    it("a failed tier-price lookup still writes the audit row, with a null tier price", async () => {
      prisma.order.findFirst.mockResolvedValue({
        id: "ord-1",
        orderNumber: "ORD-1",
        lineItems: [storedLine],
      });
      prisma.customerPrice.findMany.mockRejectedValue(new Error("db down"));
      await service.ring(named({ method: "CASH" }, { items: [priced] }) as never, admin, "k-1");
      expect(audit.log).toHaveBeenCalledTimes(1);
      expect(audit.log.mock.calls[0][0].meta.lines[0]).toMatchObject({
        originalPrice: 10,
        tierPrice: null,
      });
    });

    it("a sale with no edited line writes no audit row", async () => {
      prisma.order.findFirst.mockResolvedValue({
        id: "ord-1",
        orderNumber: "ORD-1",
        lineItems: [],
      });
      await service.ring(named({ method: "CASH" }) as never, admin, "k-1");
      expect(audit.log).not.toHaveBeenCalled();
    });

    it("a replayed sale writes no second audit row", async () => {
      replay = true;
      prisma.order.findFirst.mockResolvedValue({
        id: "ord-1",
        orderNumber: "ORD-1",
        lineItems: [storedLine],
      });
      await service.ring(named({ method: "CASH" }, { items: [priced] }) as never, admin, "k-1");
      expect(audit.log).not.toHaveBeenCalled();
    });

    it("an audit failure never fails the sale", async () => {
      prisma.order.findFirst.mockResolvedValue({
        id: "ord-1",
        orderNumber: "ORD-1",
        lineItems: [storedLine],
      });
      audit.log.mockRejectedValue(new Error("db down"));
      await expect(
        service.ring(named({ method: "CASH" }, { items: [priced] }) as never, admin, "k-1"),
      ).resolves.toMatchObject({ orderId: "ord-1" });
    });

    describe("replay compares price and discount like any other cart change", () => {
      const stored = (over: any = {}) => ({
        id: "ord-1",
        counterSale: true,
        lineItems: [
          {
            productId: "p1",
            position: 0,
            status: "ACTIVE",
            unitPrice: 9,
            overriddenBy: "adm-1",
            ...over,
          },
        ],
      });
      const ringWith = (item: any, order: any) => {
        replay = true;
        replayOrder = order;
        return service.ring(named({ method: "CASH" }, { items: [item] }) as never, admin, "k-1");
      };

      it("the same priced body replays (same order, replayed:true)", async () => {
        await expect(ringWith(priced, stored())).resolves.toMatchObject({
          orderId: "ord-1",
          replayed: true,
        });
      });

      it("a different price under the same key is 409 IDEMPOTENCY_KEY_CART_MISMATCH carrying the holding order id", async () => {
        const e = await errorOf(ringWith({ ...priced, unitPrice: 8 }, stored()));
        expect(e.getStatus()).toBe(409);
        expect(e.getResponse()).toMatchObject({
          code: "IDEMPOTENCY_KEY_CART_MISMATCH",
          orderId: "ord-1",
        });
        expect(recordPayment).not.toHaveBeenCalled();
      });

      it("a price within 1/2 cent of the stored one is the same price (3.335 stores 3.34)", async () => {
        await expect(
          ringWith({ ...priced, unitPrice: 3.335 }, stored({ unitPrice: 3.34 })),
        ).resolves.toMatchObject({ replayed: true });
      });

      it("an unpriced body against a stored override is a changed cart", async () => {
        const e = await errorOf(ringWith({ productId: "p1", qty: 2 }, stored()));
        expect(e.getResponse().code).toBe("IDEMPOTENCY_KEY_CART_MISMATCH");
      });

      it("an unpriced body against an unpriced stored line is the plain replay of today", async () => {
        await expect(
          ringWith({ productId: "p1", qty: 2 }, stored({ unitPrice: 10, overriddenBy: null })),
        ).resolves.toMatchObject({ replayed: true });
      });

      it("an order that carries no line detail (older fixture) is not judged", async () => {
        await expect(ringWith(priced, { id: "ord-1", counterSale: true })).resolves.toBeDefined();
      });
    });
  });
  // Row 322a: the read-back serves the stored lines in the SCAN order (the order lines' `position`), whatever order the
  // rows come back in: two lines of one product keep their order across the POST, a replay and GET .../by-key, so the web's
  // "first unused stored line" fallback is the line the clerk scanned first, not an arbitrary one.
  describe("the stored lines are served in scan order", () => {
    const row = (id: string, productId: string, position: number | null, createdAt: string) => ({
      id,
      productId,
      taxRate: "0.08",
      unitPrice: "5.00",
      originalPrice: null,
      priceType: "STANDARD",
      createdAt: new Date(createdAt),
      orderItem: position === null ? null : { position },
    });
    const SAME = "2026-10-11T10:00:00.000Z";
    const ringWithItems = async (items: any[]) => {
      invoices = [{ ...inv("inv-1", 37.25), items } as any];
      return service.ring(named({ method: "ON_ACCOUNT" }) as never, staff);
    };

    it("sorts shuffled rows by position, whatever order the database returned them in", async () => {
      const res = await ringWithItems([
        row("z", "p-third", 2, SAME),
        row("a", "p-first", 0, SAME),
        row("m", "p-second", 1, SAME),
      ]);
      expect(res.lines!.map((l) => l.productId)).toEqual(["p-first", "p-second", "p-third"]);
    });

    it("lines that share a createdAt (one transaction) keep position order, never the random id order", async () => {
      const res = await ringWithItems([
        row("a-id", "p-late", 5, SAME),
        row("b-id", "p-early", 1, SAME),
      ]);
      expect(res.lines!.map((l) => l.productId)).toEqual(["p-early", "p-late"]);
    });

    it("a line with no position (a legacy row) comes after the positioned ones, then by createdAt", async () => {
      const res = await ringWithItems([
        row("n2", "p-legacy-2", null, "2026-10-11T10:00:02.000Z"),
        row("n1", "p-legacy-1", null, "2026-10-11T10:00:01.000Z"),
        row("p", "p-scanned", 3, SAME),
      ]);
      expect(res.lines!.map((l) => l.productId)).toEqual(["p-scanned", "p-legacy-1", "p-legacy-2"]);
    });

    it("still asks the database for a deterministic order and the position it sorts by", async () => {
      await ringWithItems([row("a", "p1", 0, SAME)]);
      const reads = prisma.invoice.findMany.mock.calls.map(([a]: [any]) => a);
      for (const a of reads) {
        expect(a.include.items.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
        expect(a.include.items.select.orderItem).toEqual({ select: { position: true } });
        expect(a.include.items.select.createdAt).toBe(true);
        expect(a.include.items.select.id).toBe(true);
      }
    });
  });

  // ── SA-837b: the till's escape from a duplicate payment reference ─────────────────────────────
  describe("SA-837b: DUPLICATE_PAYMENT_REF reaches the till, and Record anyway resends through the generic flag", () => {
    const existingPayment = {
      id: "pay-old",
      paymentNumber: "PAY-A-0001",
      paidAt: "2026-10-01T12:00:00.000Z",
      amount: 37.25,
      invoiceId: "inv-9",
      invoiceNumber: "INV-0009",
    };
    const dupConflict = () =>
      new ConflictException({
        code: "DUPLICATE_PAYMENT_REF",
        message: "dup",
        existingPayment,
      });

    it("a refused duplicate keeps the sale unpaid and carries the cause + the existing payment through the response", async () => {
      recordPayment.mockRejectedValueOnce(dupConflict());
      const r = await service.ring(
        named({ method: "CARD", reference: "4242" }) as never,
        staff,
        "k",
      );
      expect(r).toMatchObject({
        paymentRecorded: false,
        paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
        paymentCauseCode: "DUPLICATE_PAYMENT_REF",
        existingPayment,
      });
    });

    it("any other tender failure carries no duplicate cause", async () => {
      recordPayment.mockRejectedValueOnce(new BadRequestException("nope"));
      const r: any = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff, "k");
      expect(r.paymentRecorded).toBe(false);
      expect(r.paymentCauseCode).toBeUndefined();
      expect(r.existingPayment).toBeUndefined();
    });

    it("the staff cashier's payment.recordAnyway is the generic refDedupe flag on every recordPayment (actor + role from the signed-in user)", async () => {
      await service.ring(
        named({ method: "CARD", reference: "4242", recordAnyway: true }) as never,
        staff,
        "k",
      );
      expect(recordPayment).toHaveBeenCalledWith(
        "inv-1",
        expect.any(Object),
        expect.objectContaining({
          refDedupe: { actor: "op-1", role: "OPERATOR", recordAnyway: true },
        }),
      );
    });

    it("without the flag the call still names the user, so the writer can judge the role", async () => {
      await service.ring(named({ method: "CARD", reference: "4242" }) as never, staff, "k");
      expect(recordPayment.mock.calls[0][2].refDedupe).toEqual({
        actor: "op-1",
        role: "OPERATOR",
        recordAnyway: false,
      });
    });
  });
  // ── SA-1077 / W-1090: the till response carries the tender split ──────────────────────────
  describe("SA-1077 / W-1090: the tender split on the response (the reprint's and the email's, one derivation)", () => {
    // T1: a $16.00 sale, $10.00 of store credit from a return of an OLDER sale applied, $6.00 cash
    const credit = {
      id: "pc",
      amount: 10,
      method: "CREDIT_NOTE",
      status: "PAID",
      creditNoteId: "cn-1",
    };
    const cash6 = { id: "p0", amount: 6, method: "CASH", status: "PAID" };
    const olderReturn = {
      id: "r-older",
      creditNoteId: "cn-1",
      orderId: "ord-b",
      kind: "INLINE",
      status: "REFUNDED",
      refundMethod: "CREDIT_NOTE",
      refundedAt: null,
      items: [{ sourceOrderId: "ord-a", subtotal: "10.00", taxAmount: "0", categoryTax: null }],
    };
    const seedT1 = () => {
      prisma.return.findMany.mockImplementation(async ({ where }: any) =>
        where.orderId === "ord-1" ? [] : [olderReturn],
      );
      prisma.creditNote.findMany.mockResolvedValue([
        {
          id: "cn-1",
          status: "APPLIED",
          invoiceId: "inv-1",
          invoicePayments: [{ amount: 10, invoiceId: "inv-1" }],
        },
      ]);
    };
    const expectedT1 = {
      tenderPaid: 16,
      returnCredit: 0,
      tenderMethods: [
        { method: "CASH", amount: 6 },
        { method: "STORE_CREDIT", amount: 10 },
      ],
      returnLines: { applied: 0, refunded: 0, kept: 0, used: 0, pending: false },
    };

    it("R10: a plain new sale reads no return and no credit note (it gains no query)", async () => {
      prisma.return.findMany.mockClear();
      prisma.creditNote.findMany.mockClear();
      const r = await service.ring(named({ method: "CASH", amount: 50 }) as never, staff);
      expect(r).toMatchObject({ tenderPaid: 37.25, returnCredit: 0 });
      expect(prisma.return.findMany).not.toHaveBeenCalled();
      expect(prisma.creditNote.findMany).not.toHaveBeenCalled();
    });

    it("R9: a read that throws is a warning and NO split: the POST is still 200 with the stored Tendered", async () => {
      invoices = [inv("inv-1", 16, [{ ...credit }])];
      storedTendered = null;
      prisma.return.findMany.mockRejectedValue(new Error("read down"));
      const warn = jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
      const r = await service.ring(named({ method: "CASH", amount: 6 }) as never, staff);
      expect(r.invoiceId).toBe("inv-1");
      expect(r.paymentRecorded).toBe(true);
      expect(r.cashTendered).toBe(6);
      expect(r.tenderPaid).toBeUndefined();
      expect(r.tenderMethods).toBeUndefined();
      expect(r.returnLines).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("tender split not read (read down)"),
      );
    });

    it("R11: by-key on T1 serves the split the POST serves", async () => {
      seedT1();
      findReplayCandidateByKey.mockResolvedValue({
        id: "ord-1",
        orderNumber: "ORD-1",
        fulfillPath: "PICKUP",
        skipAutoMerge: true,
        counterSale: true,
        status: "DELIVERED",
        customerId: "cust-1",
      });
      invoices = [inv("inv-1", 16, [{ ...cash6 }, { ...credit }])];
      const byKey = await service.byKey("k1");
      expect(byKey).toMatchObject(expectedT1);
      // the POST, replayed over the same stored rows, reads the same
      replay = true;
      findReplayCandidateByKey.mockResolvedValue({ id: "ord-1", counterSale: true });
      const posted = await service.ring(named({ method: "CASH", amount: 6 }) as never, staff, "k1");
      expect(posted).toMatchObject(expectedT1);
    });

    // ── SA-1231: the returned-items list on the split ──
    const byKeyOnT1 = async () => {
      findReplayCandidateByKey.mockResolvedValue({
        id: "ord-1",
        orderNumber: "ORD-1",
        fulfillPath: "PICKUP",
        skipAutoMerge: true,
        counterSale: true,
        status: "DELIVERED",
        customerId: "cust-1",
      });
      invoices = [inv("inv-1", 16, [{ ...cash6 }, { ...credit }])];
      return service.byKey("k1");
    };
    const caseItem = {
      qty: "24.000",
      reason: "DAMAGED",
      sourceOrderItemId: "oi-1",
      product: { name: "Acme Case" },
      return: { kind: "INLINE" },
    };
    const ownReturn = { ...olderReturn, id: "r-own", orderId: "ord-1" };
    const seedOwn = () => {
      prisma.return.findMany.mockImplementation(async ({ where }: any) =>
        where.orderId === "ord-1" ? [ownReturn] : [],
      );
      prisma.creditNote.findMany.mockResolvedValue([
        {
          id: "cn-1",
          status: "APPLIED",
          invoiceId: "inv-1",
          invoicePayments: [{ amount: 10, invoiceId: "inv-1" }],
        },
      ]);
      prisma.returnItem.findMany.mockResolvedValue([caseItem]);
      prisma.orderItem.findMany.mockResolvedValue([
        {
          id: "oi-1",
          productId: "p1",
          qty: "1.000",
          unitLabel: null,
          unitsPerBox: 24,
          boxes: 1,
          pieces: 0,
        },
      ]);
    };

    it("SA-1231 M2: an OLDER return's credit applied as a tender lists none of that return's goods", async () => {
      seedT1();
      prisma.returnItem.findMany.mockResolvedValue([caseItem]);
      const r = await byKeyOnT1();
      expect(r).toMatchObject(expectedT1);
      expect(r.returnItems).toBeUndefined();
    });

    it("SA-1231 pin: the return rung on THIS sale is listed, with its kind and the sold line's snapshot", async () => {
      seedOwn();
      const r = await byKeyOnT1();
      expect(r.returnItems).toEqual([
        {
          name: "Acme Case",
          qty: 24,
          reason: "DAMAGED",
          kind: "INLINE",
          line: { unitLabel: null, unitsPerBox: 24, boxes: 1, pieces: 0, qty: 1 },
        },
      ]);
    });

    it("SA-1231 F15: a failed items read is a warning, and the money fields are still served", async () => {
      seedOwn();
      prisma.returnItem.findMany.mockRejectedValue(new Error("items down"));
      const warn = jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
      const r = await byKeyOnT1();
      expect(r.tenderPaid).toBe(16);
      expect(r.tenderMethods).toBeDefined();
      expect(r.returnLines).toBeDefined();
      expect(r.returnItems).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("returned items not read (items down)"),
      );
    });
  });
});

describe("CounterSaleService.ring: S1 credit gate sees only what stays owed", () => {
  it("hands createSale a creditPaidNow that clears CASH/CARD at the server total and nothing for ON_ACCOUNT; a same-day CHECK counts like cash", async () => {
    const paidNow = async (payment: any) => {
      const prisma = createMockPrisma();
      prisma.user.findFirst.mockResolvedValue({
        deniedPermissionGroups: [],
        permissionsVersion: 1,
      }); // W-870: the operator holds every group
      const createSale = jest.fn(async () => ({ id: "inv-1", orderId: "ord-1" }));
      prisma.customer.findFirst.mockResolvedValue({ id: "cust-1" });
      prisma.product.findMany.mockResolvedValue([{ id: "p1" }]);
      prisma.order.findFirst.mockResolvedValue({ id: "ord-1", orderNumber: "ORD-1" });
      prisma.invoice.findMany.mockResolvedValue([]);
      const mod = await Test.createTestingModule({
        providers: [
          CounterSaleService,
          { provide: OrdersService, useValue: { createSale } },
          { provide: InvoicesService, useValue: { recordPayment: jest.fn() } },
          { provide: WalkInCustomerService, useValue: {} },
          { provide: PrismaService, useValue: prisma },
          {
            provide: FULFILMENT_CAPABILITY_READER,
            useValue: { get: jest.fn().mockResolvedValue(cap("optional")) },
          },
          { provide: AuditService, useValue: { log: jest.fn() } },
        ],
      }).compile();
      await mod
        .get(CounterSaleService)
        .ring({ customerId: "cust-1", items: [item], payment } as never, staff)
        .catch(() => undefined);
      const sale = (createSale.mock.calls[0] as any[])[2];
      expect(typeof sale.creditPaidNow).toBe("function");
      return sale.creditPaidNow(50) as number;
    };
    expect(await paidNow({ method: "CASH", amount: 50 })).toBe(50);
    expect(await paidNow({ method: "CARD", amount: 50 })).toBe(50);
    expect(await paidNow({ method: "CASH", amount: 20 })).toBe(20);
    expect(await paidNow({ method: "CASH", amount: 100 })).toBe(50);
    expect(await paidNow({ method: "CHECK", amount: 50, reference: "12" })).toBe(50);
    expect(
      await paidNow({ method: "CHECK", amount: 50, reference: "12", checkDate: "2000-01-01" }),
    ).toBe(50);
    // A post-dated CHECK never reaches createSale since the till guard (PR-A) refuses it first; its 0 is
    // pinned on counterCreditPaidNow itself (credit-limit-counter-tender.spec.ts).
    expect(await paidNow({ method: "ON_ACCOUNT" })).toBe(0);
  });
});
