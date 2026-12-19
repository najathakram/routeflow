import type { PaymentRecorder } from "../invoices/payment-row-writer";
import "reflect-metadata";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CustomersService } from "./customers.service";
import { CustomersController } from "./customers.controller";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { MeterService } from "../billing/meter.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { EmailService } from "../email/email.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { createMockPrisma } from "../testing/prisma-mock";
import { tenantTimeZone } from "../common/tenant-time-zone";

jest.mock("../common/tenant-time-zone", () => ({
  tenantTimeZone: jest.fn().mockResolvedValue(null),
}));

// Same stand-in as the sibling customers.service specs: a real advisory lock needs a live DB
// connection, so this keeps only the property the apply path relies on (run the callback).
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn((_opts: any, fn: () => Promise<any>) =>
    fn().then((value) => ({ acquired: true, value })),
  ),
}));

type ApplyFn = (
  advancePaymentId: string,
  dto: { invoiceId: string; amount?: number },
  routeCustomerId: string,
  by: PaymentRecorder,
) => Promise<any>;

/** Advance payment apply checks the invoice's customer (B808): both rows must be one customer's. */
describe("CustomersService.applyAdvancePaymentToInvoice — customer match (B808)", () => {
  let service: CustomersService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let apply: (
    advancePaymentId: string,
    dto: { invoiceId: string; amount?: number },
    routeCustomerId: string,
  ) => Promise<any>;

  const advanceOf = (customerId: string, balance = 100) => ({
    id: "ap-1",
    customerId,
    balance,
  });
  const invoiceOf = (customerId: string, total = 60) => ({
    id: "inv-1",
    customerId,
    total,
    status: "SENT",
    dueDate: null,
    payments: [],
  });
  const expectNothingWritten = () => {
    expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
    expect(prisma.advancePayment.update).not.toHaveBeenCalled();
    expect(prisma.advancePayment.updateMany).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn(), syncInvoiceCommission: jest.fn() },
        },
        CustomersService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(null) } },
        {
          provide: StorageService,
          useValue: { upload: jest.fn(), delete: jest.fn(), presignedUrl: jest.fn() },
        },
        { provide: MeterService, useValue: { read: jest.fn() } },
        { provide: PlanCatalogService, useValue: { getPublishedVersion: jest.fn() } },
        { provide: EntitlementAuthority, useValue: { can: jest.fn() } },
        {
          provide: RegulatedLedgerService,
          useValue: {
            reverseInvoiceEntries: jest.fn(),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        { provide: EmailService, useValue: { send: jest.fn() } },
      ],
    }).compile();
    service = module.get(CustomersService);
    const target = service as unknown as { applyAdvancePaymentToInvoice: ApplyFn };
    apply = (apId, dto, routeCustomerId) =>
      target.applyAdvancePaymentToInvoice(apId, dto, routeCustomerId, TEST_RECORDER);
    // W-1556: the apply debits through one conditional write; by default it matches.
    prisma.advancePayment.updateMany.mockResolvedValue({ count: 1 });
  });

  it("refuses an invoice that belongs to another customer: 400 with the mismatch code, nothing written", async () => {
    prisma.advancePayment.findUnique.mockResolvedValue(advanceOf("cust-a"));
    prisma.invoice.findUnique.mockResolvedValue(invoiceOf("cust-b"));

    const err: any = await apply("ap-1", { invoiceId: "inv-1" }, "cust-a").catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toEqual(
      expect.objectContaining({ code: API_ERROR_CODES.ADVANCE_CUSTOMER_MISMATCH }),
    );
    // The advance balance is untouched and no InvoicePayment row exists.
    expectNothingWritten();
  });

  it("refuses when the route's customer is not the advance's customer: 404, nothing written", async () => {
    prisma.advancePayment.findUnique.mockResolvedValue(advanceOf("cust-a"));
    prisma.invoice.findUnique.mockResolvedValue(invoiceOf("cust-a"));

    // `:id` names customer B, but the advance belongs to customer A.
    await expect(apply("ap-1", { invoiceId: "inv-1" }, "cust-b")).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expectNothingWritten();
    expect(prisma.invoice.findUnique).not.toHaveBeenCalled();
  });

  it("applies the lesser of the advance balance and the invoice balance for the same customer ($100 advance, $60 invoice -> $60 applied, $40 left)", async () => {
    let balance = 100;
    prisma.advancePayment.findUnique.mockImplementation(async () => advanceOf("cust-a", balance));
    prisma.advancePayment.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (balance < where.balance.gte) return { count: 0 };
      balance = Math.round((balance - Number(data.balance.decrement)) * 100) / 100;
      return { count: 1 };
    });
    prisma.invoice.findUnique.mockResolvedValue(invoiceOf("cust-a", 60));

    const result = await apply("ap-1", { invoiceId: "inv-1" }, "cust-a");

    expect(result.appliedAmount).toBe(60);
    expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
    expect(prisma.invoicePayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoiceId: "inv-1",
          amount: 60,
          method: "ADVANCE",
          advancePaymentId: "ap-1",
        }),
      }),
    );
    expect(prisma.advancePayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { balance: { decrement: 60 } } }),
    );
    expect(balance).toBe(40);
    expect(prisma.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PAID" }) }),
    );
  });

  // W-1556 (SA-1552): the advance read above takes no row lock, so a run reversal (balance 0, :REVERSED) or another
  // draw can commit before the decrement. The decrement is ONE conditional write (not reversed, balance >= amount);
  // when it matches nothing the apply throws a coded 409 so its tx rolls back (the InvoicePayment row with it) and the
  // invoice status is never recomputed off money that was not drawn.
  it("REG-W1556 refuses (409 ADVANCE_BALANCE_CHANGED) when the conditional decrement matches nothing, and never recomputes the invoice", async () => {
    prisma.advancePayment.findUnique.mockResolvedValue(advanceOf("cust-a", 100));
    prisma.invoice.findUnique.mockResolvedValue(invoiceOf("cust-a", 60));
    prisma.advancePayment.updateMany.mockResolvedValue({ count: 0 }); // reversed (or drawn below 60) meanwhile

    const err: any = await apply("ap-1", { invoiceId: "inv-1" }, "cust-a").catch((e) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toEqual(
      expect.objectContaining({ code: API_ERROR_CODES.ADVANCE_BALANCE_CHANGED }),
    );
    expect(prisma.advancePayment.updateMany).toHaveBeenCalledWith({
      where: {
        id: "ap-1",
        balance: { gte: 60 },
        OR: [{ reference: null }, { NOT: { reference: { endsWith: ":REVERSED" } } }],
      },
      data: { balance: { decrement: 60 } },
    });
    expect(prisma.advancePayment.update).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  describe("SA-964 §3: a partial apply persists OVERDUE only once the due day ENDED in the tenant's zone", () => {
    afterEach(() => jest.useRealTimers());
    const dueOn25 = (status = "SENT") => ({
      ...invoiceOf("cust-a", 100),
      status,
      dueDate: new Date("2026-10-25T00:00:00Z"),
    });
    const partialApply = async (now: string, status = "SENT", zone = "America/Chicago") => {
      jest.useFakeTimers({
        now: new Date(now),
        doNotFake: ["setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask"],
      });
      (tenantTimeZone as jest.Mock).mockResolvedValue(zone);
      prisma.advancePayment.findUnique.mockResolvedValue(advanceOf("cust-a", 30));
      prisma.advancePayment.update.mockResolvedValue({ id: "ap-1", balance: 0 });
      prisma.invoice.findUnique.mockResolvedValue(dueOn25(status));
      await apply("ap-1", { invoiceId: "inv-1" }, "cust-a").catch(() => undefined);
      return prisma.invoice.update.mock.calls[0]?.[0]?.data?.status;
    };

    it("GUARD (green on master, SA-968): a $30 advance on a $100 invoice due today (22:00 CDT) leaves it PARTIAL: money was paid", async () => {
      expect(await partialApply("2026-10-26T03:00:00Z")).toBe("PARTIAL");
    });

    // W-1004: east of UTC the due day ends EARLIER than UTC midnight. A partial apply is PARTIAL on
    // both sides of that instant (money paid wins over overdue), so the zone cannot flip it; this pins
    // that no east-of-UTC zone, half-hour offsets included, turns a part-paid invoice OVERDUE.
    it.each([
      ["Asia/Tokyo", "2026-10-25T14:59:59Z", "2026-10-25T15:00:00Z"],
      ["Asia/Kolkata", "2026-10-25T18:29:59Z", "2026-10-25T18:30:00Z"],
      ["Pacific/Auckland", "2026-10-25T10:59:59Z", "2026-10-25T11:00:00Z"],
    ])(
      "W-1004 %s: a $30 apply stays PARTIAL on both sides of the instant the due day ends",
      async (zone, before, at) => {
        expect(await partialApply(before, "SENT", zone)).toBe("PARTIAL");
        prisma.invoice.update.mockClear();
        expect(await partialApply(at, "SENT", zone)).toBe("PARTIAL");
      },
    );

    it("the zone is read BEFORE the transaction opens, never after FOR UPDATE (SA-968)", async () => {
      await partialApply("2026-10-26T03:00:00Z");
      const zoneAt = (tenantTimeZone as jest.Mock).mock.invocationCallOrder[0];
      const txAt = prisma.tenantTransaction.mock.invocationCallOrder[0];
      expect(zoneAt).toBeLessThan(txAt);
    });

    it("the status comes from the ONE predicate with the tenant zone (statusFromPayments), not a hand-rolled ladder", () => {
      // The copy started from SENT and judged overdue by `new Date()`; its OVERDUE branch only fires at zero paid.
      const src = require("fs").readFileSync(
        require("path").join(__dirname, "customers.service.ts"),
        "utf8",
      );
      expect(src).toMatch(/statusFromPayments\(\s*newPaid/);
      expect(src).not.toMatch(/new Date\(inv\.dueDate\) < new Date\(\)/);
    });
  });
});

describe("CustomersController.applyAdvancePayment passes the route customer (B808)", () => {
  it("calls customersService.applyAdvancePaymentToInvoice(apId, dto, id)", () => {
    const controller = Object.create(CustomersController.prototype) as any;
    controller.customersService = { applyAdvancePaymentToInvoice: jest.fn().mockReturnValue("ok") };
    const dto = { invoiceId: "inv-1", amount: 10 };

    expect(controller.applyAdvancePayment("cust-a", "ap-1", dto, { sub: "u-1" })).toBe("ok");
    expect(controller.customersService.applyAdvancePaymentToInvoice).toHaveBeenCalledWith(
      "ap-1",
      dto,
      "cust-a",
      { via: "STAFF", userId: "u-1" },
      { seenBalance: undefined },
    );
  });

  it("W-1491 P3: passes the seen balance the client sent as the guard", () => {
    const controller = Object.create(CustomersController.prototype) as any;
    controller.customersService = { applyAdvancePaymentToInvoice: jest.fn() };
    controller.applyAdvancePayment(
      "cust-a",
      "ap-1",
      { invoiceId: "inv-1", seenBalance: 35 },
      { sub: "u-1" },
    );
    expect(controller.customersService.applyAdvancePaymentToInvoice.mock.calls[0][4]).toEqual({
      seenBalance: 35,
    });
  });
});
