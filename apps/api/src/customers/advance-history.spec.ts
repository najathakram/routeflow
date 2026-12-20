/**
 * B1397: the staff "Advance payments" history card read the filtered apply list, so an advance whose source payment
 * is DRAFT, PENDING or VOID vanished from the history. Red at base: `getAdvancePaymentHistory` and the
 * `:id/advance-payments/history` route do not exist. The history lists EVERY advance with an `available` flag; the
 * filtered `getAdvancePayments` (the apply/offer pickers) is unchanged. Mocked at the module boundary.
 */
import "reflect-metadata";
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { UserRole } from "@prisma/client";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CustomersService } from "./customers.service";
import { loadAdvanceHistory } from "./advance-history";
import { CustomersController } from "./customers.controller";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { MeterService } from "../billing/meter.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { EmailService } from "../email/email.service";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { createMockPrisma } from "../testing/prisma-mock";

jest.mock("../common/tenant-time-zone", () => ({
  tenantTimeZone: jest.fn().mockResolvedValue(null),
}));
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn((_opts: any, fn: () => Promise<any>) =>
    fn().then((value) => ({ acquired: true, value })),
  ),
}));

/** A $200 excess of a $500 acme group: sourced to the group's first payment row. */
const sourced = (id = "ap-1", sourcePaymentId: string | null = "pay-src", balance = 200) => ({
  id,
  customerId: "cust-1",
  balance,
  sourcePaymentId,
  receivedAt: new Date("2026-11-01T12:00:00Z"),
});

describe("B1397: the advance history lists every advance with an available flag", () => {
  let service: CustomersService;
  let prisma: ReturnType<typeof createMockPrisma>;

  const sourceStatusIs = (status: string) =>
    prisma.invoicePayment.findMany.mockResolvedValue([{ id: "pay-src", status }]);

  beforeEach(async () => {
    prisma = createMockPrisma();
    prisma.customer.findFirst.mockResolvedValue({ id: "cust-1" });
    prisma.customer.findUnique.mockResolvedValue({ id: "cust-1" });
    const module = await Test.createTestingModule({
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
  });

  it("lists a DRAFT-sourced advance as available: false (the whole row plus the flag)", async () => {
    prisma.advancePayment.findMany.mockResolvedValue([sourced()]);
    sourceStatusIs("DRAFT");
    expect(await service.getAdvancePaymentHistory("cust-1")).toEqual([
      {
        ...sourced(),
        available: false,
        unavailableReason: "pending",
        refunds: [],
        uses: [],
        usesMore: 0,
        checkBounced: false,
        bounceable: false,
        paidOnline: false,
      },
    ]);
  });

  // W-1649: a CHECK kept whole as credit is offered the bounce; once reversed it reads as bounced.
  it("a row carries checkBounced and bounceable (a kept-whole check, live, then reversed)", async () => {
    const whole = (id: string, reference: string) => ({
      ...sourced(id, null, 500),
      method: "CHECK",
      reference,
      legacyDocumentId: null,
    });
    prisma.advancePayment.findMany.mockResolvedValue([
      whole("ap-live", "1234"),
      { ...whole("ap-gone", "1234:REVERSED"), balance: 0 },
      { ...whole("ap-typed", "1234:REVERSED"), balance: 500 }, // staff-typed suffix, balance left: not a bounce
      { ...whole("ap-cash", "1234"), method: "CASH" },
    ]);
    const rows: any[] = await service.getAdvancePaymentHistory("cust-1");
    expect(rows.map((r) => [r.id, r.checkBounced, r.bounceable])).toEqual([
      ["ap-live", false, true],
      ["ap-gone", true, false],
      ["ap-typed", false, false],
      ["ap-cash", false, false],
    ]);
  });

  // SA-C 7316766137: the row says WHY it is unavailable, so the card never tells staff to wait for a voided payment.
  it.each([
    ["PENDING", "pending"],
    ["VOID", "void"],
  ])("flags a %s-sourced advance available: false, reason %s", async (status, reason) => {
    prisma.advancePayment.findMany.mockResolvedValue([sourced()]);
    sourceStatusIs(status);
    const rows = await service.getAdvancePaymentHistory("cust-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ available: false, unavailableReason: reason });
  });

  it("a source payment that is gone never clears: reason void, never pending", async () => {
    prisma.advancePayment.findMany.mockResolvedValue([sourced()]);
    prisma.invoicePayment.findMany.mockResolvedValue([]);
    const rows = await service.getAdvancePaymentHistory("cust-1");
    expect(rows[0]).toMatchObject({ available: false, unavailableReason: "void" });
  });

  it("flags a PAID-sourced advance and an unsourced one available: true", async () => {
    prisma.advancePayment.findMany.mockResolvedValue([sourced(), sourced("ap-2", null)]);
    sourceStatusIs("PAID");
    const rows = await service.getAdvancePaymentHistory("cust-1");
    expect(rows.map((r: any) => [r.id, r.available, r.unavailableReason])).toEqual([
      ["ap-1", true, null],
      ["ap-2", true, null],
    ]);
  });

  it("still lists a spent (balance 0) advance from a DRAFT source", async () => {
    prisma.advancePayment.findMany.mockResolvedValue([sourced("ap-spent", "pay-src", 0)]);
    sourceStatusIs("DRAFT");
    const rows = await service.getAdvancePaymentHistory("cust-1");
    expect(rows).toEqual([
      {
        ...sourced("ap-spent", "pay-src", 0),
        available: false,
        unavailableReason: "pending",
        refunds: [],
        uses: [],
        usesMore: 0,
        checkBounced: false,
        bounceable: false,
        paidOnline: false,
      },
    ]);
  });

  it("reads every advance of the customer newest first and keeps the read's order", async () => {
    prisma.advancePayment.findMany.mockResolvedValue([
      sourced("ap-new", null),
      sourced("ap-old", null),
    ]);
    const rows = await service.getAdvancePaymentHistory("cust-1");
    expect(prisma.advancePayment.findMany).toHaveBeenCalledWith({
      where: { customerId: "cust-1" },
      orderBy: { receivedAt: "desc" },
    });
    expect(prisma.forTenant).toHaveBeenCalled(); // the read is tenant-scoped
    expect(rows.map((r: any) => r.id)).toEqual(["ap-new", "ap-old"]);
  });

  it("guard: the same DRAFT-sourced advance stays OUT of the filtered apply list", async () => {
    prisma.advancePayment.findMany.mockResolvedValue([sourced()]);
    sourceStatusIs("DRAFT");
    expect(await service.getAdvancePayments("cust-1")).toEqual([]);
  });

  it("with uses on, each row carries its uses; without, the row is unchanged", async () => {
    prisma.advancePayment.findMany.mockResolvedValue([sourced("ap-1", null)]);
    prisma.invoicePayment.findMany.mockImplementation(async (args: any) =>
      args.where?.advancePaymentId
        ? [
            {
              id: "u-1",
              advancePaymentId: "ap-1",
              invoiceId: "inv-9",
              invoice: { invoiceNumber: "INV-9" },
              amount: 20,
              status: "PAID",
              paidAt: new Date("2026-12-03T15:00:00Z"),
            },
          ]
        : [],
    );
    const [withUses]: any[] = await service.getAdvancePaymentHistory("cust-1");
    expect(withUses.uses).toEqual([
      {
        id: "u-1",
        invoiceId: "inv-9",
        invoiceNumber: "INV-9",
        amount: 20,
        status: "LIVE",
        at: "2026-12-03T15:00:00.000Z",
      },
    ]);
    expect(withUses.usesMore).toBe(0);
    const [plain]: any[] = await loadAdvanceHistory(prisma.forTenant(), "cust-1");
    expect(plain).not.toHaveProperty("uses");
  });

  describe("controller metadata", () => {
    const proto = CustomersController.prototype as any;
    const history = proto.getAdvancePaymentHistory;
    const filtered = proto.getAdvancePayments;

    it("is GET :id/advance-payments/history", () => {
      expect(history).toBeDefined();
      expect(Reflect.getMetadata("path", history)).toBe(":id/advance-payments/history");
      expect(Reflect.getMetadata("method", history)).toBe(Reflect.getMetadata("method", filtered));
      expect(Reflect.getMetadata("method", history)).toBe(0); // RequestMethod.GET
    });

    it("hands the request to the history service method, never the filtered one", async () => {
      const customersService = {
        getAdvancePaymentHistory: jest.fn().mockResolvedValue("HISTORY"),
        getAdvancePayments: jest.fn(),
      };
      expect(await history.call({ customersService }, "cust-1")).toBe("HISTORY");
      expect(customersService.getAdvancePaymentHistory).toHaveBeenCalledWith("cust-1");
      expect(customersService.getAdvancePayments).not.toHaveBeenCalled();
    });

    it("carries the same roles and permission groups as the filtered route", () => {
      expect(Reflect.getMetadata(ROLES_KEY, history)).toEqual([UserRole.OPERATOR]);
      expect(Reflect.getMetadata(ROLES_KEY, history)).toEqual(
        Reflect.getMetadata(ROLES_KEY, filtered),
      );
      expect(Reflect.getMetadata(PERMISSION_KEY, history)).toEqual(["FINANCE", "CUSTOMERS"]);
      expect(Reflect.getMetadata(PERMISSION_KEY, history)).toEqual(
        Reflect.getMetadata(PERMISSION_KEY, filtered),
      );
    });
  });
});
