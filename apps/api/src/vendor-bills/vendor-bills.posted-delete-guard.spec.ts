/**
 * W-1504 PR-6 R15 (owner Q-A, 2026-12-16): a supplier bill that was ever posted is voided, never deleted.
 * `delete` and `bulkDelete` refuse a RECEIVED / PARTIAL / PAID bill, and a VOID bill that carries a receipt
 * (`receivedDate`), with 409 BILL_POSTED_USE_VOID. A DRAFT bill and a VOID bill that was never received still delete.
 * Mock-Prisma spec, same harness as the B288 cash-payments spec: "unchanged" is "no write call of any kind".
 */
import { Test, TestingModule } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { VendorBillsService } from "./vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { ProductAliasService } from "../import/product-alias.service";
import { StorageService } from "../storage/storage.service";
import { InventoryService } from "../inventory/inventory.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { API_ERROR_CODES } from "../common/api-error-codes";
import * as supplierAudit from "./supplier-audit";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn(() => ({})) }));
jest.mock("sharp", () => ({ __esModule: true, default: jest.fn(() => ({})) }));

const D = (n: number | string) => new Prisma.Decimal(n);

const bill = (overrides: Record<string, unknown> = {}) => ({
  id: "bill-1",
  billNumber: "BILL-2026-0001",
  supplierId: "sup-1",
  status: "RECEIVED",
  billDate: new Date("2026-05-01"),
  receivedDate: new Date("2026-05-02"),
  purchaseOrderId: null,
  totalOwed: D(100),
  totalPaid: D(0),
  items: [],
  payments: [],
  ...overrides,
});

describe("W-1504 PR-6: posted supplier bills are voided, not deleted", () => {
  let service: VendorBillsService;
  let prisma: ReturnType<typeof createMockPrisma>;

  const expectNothingWritten = () => {
    for (const fn of [
      prisma.billPayment.deleteMany,
      prisma.vendorBill.update,
      prisma.vendorBill.delete,
      prisma.vendorBill.deleteMany,
    ])
      expect(fn).not.toHaveBeenCalled();
  };

  const seed = (b: ReturnType<typeof bill>) => {
    prisma.vendorBill.findUnique.mockResolvedValue(b as any);
    prisma.vendorBill.findMany.mockResolvedValue([b] as any);
    prisma.billPayment.findMany.mockResolvedValue([] as any);
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    wireStockHelper(prisma);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VendorBillsService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: PlatformConfigService,
          useValue: {
            prepareAiCall: jest.fn(),
            requireAiTenant: jest.fn(),
            recordAiUsage: jest.fn(),
          },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: DuplicateMatchService, useValue: {} },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        {
          provide: InventoryService,
          useValue: { recomputeProductInTx: jest.fn(), lockProducts: jest.fn() },
        },
        ProductAliasService,
      ],
    }).compile();
    service = module.get(VendorBillsService);
  });

  const posted: [string, Record<string, unknown>][] = [
    ["RECEIVED", { status: "RECEIVED" }],
    ["PARTIAL (received)", { status: "PARTIAL" }],
    ["PAID", { status: "PAID", totalPaid: D(100) }],
    ["VOID after RECEIVED", { status: "VOID" }],
  ];

  describe.each(posted)("%s bill", (_label, overrides) => {
    it("delete is 409 BILL_POSTED_USE_VOID and writes nothing", async () => {
      seed(bill(overrides));
      const err: any = await service.delete("bill-1").catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.BILL_POSTED_USE_VOID });
      expectNothingWritten();
    });

    it("bulkDelete skips it with the code and deletes nothing", async () => {
      seed(bill(overrides));
      const result: any = await service.bulkDelete(["bill-1"]);
      expect(result.deleted).toBe(0);
      expect(result.skipped).toEqual([
        expect.objectContaining({
          id: "bill-1",
          billNumber: "BILL-2026-0001",
          code: API_ERROR_CODES.BILL_POSTED_USE_VOID,
        }),
      ]);
      expectNothingWritten();
    });
  });

  it("an already-VOID bill is told it is kept for the record, never to void it (single and bulk)", async () => {
    seed(bill({ status: "VOID" }));
    const err: any = await service.delete("bill-1").catch((e) => e);
    expect(err.getResponse().message).toBe(
      "This bill is void and is kept for the record, so it can't be deleted.",
    );
    const result: any = await service.bulkDelete(["bill-1"]);
    expect(result.skipped[0]).toMatchObject({ status: "VOID" });
    expect(result.skipped[0].reason).not.toMatch(/void it/i);
  });

  it("a RECEIVED bill is still told to void it", async () => {
    seed(bill({ status: "RECEIVED" }));
    const err: any = await service.delete("bill-1").catch((e) => e);
    expect(err.getResponse().message).toContain("Void it instead.");
  });

  it("bulkDelete reads the bill totals and the deleted-bill audit row's before carries them (R-3479)", async () => {
    const audit = jest.spyOn(supplierAudit, "auditBillEvent");
    prisma.vendorBill.findMany.mockResolvedValue([
      bill({ status: "DRAFT", receivedDate: null, totalOwed: D("125.50"), totalPaid: D(0) }),
    ] as any);
    prisma.billPayment.findMany.mockResolvedValue([] as any);
    await expect(service.bulkDelete(["bill-1"])).resolves.toEqual({ deleted: 1, skipped: [] });
    expect(prisma.vendorBill.findMany.mock.calls[0][0].select).toMatchObject({
      totalOwed: true,
      totalPaid: true,
    });
    const call = audit.mock.calls.find(([, ev]) => ev.action === "supplier-bill.deleted");
    expect(Number(call![1].before!.totalOwed)).toBe(125.5);
    expect(Number(call![1].before!.totalPaid)).toBe(0);
    audit.mockRestore();
  });

  it("a DRAFT bill still deletes", async () => {
    seed(bill({ status: "DRAFT", receivedDate: null }));
    await expect(service.delete("bill-1")).resolves.toEqual({ success: true });
    expect(prisma.vendorBill.delete).toHaveBeenCalledWith({ where: { id: "bill-1" } });
  });

  it("a VOID bill that was never received still deletes, single and bulk", async () => {
    seed(bill({ status: "VOID", receivedDate: null }));
    await expect(service.delete("bill-1")).resolves.toEqual({ success: true });
    seed(bill({ status: "VOID", receivedDate: null }));
    await expect(service.bulkDelete(["bill-1"])).resolves.toEqual({ deleted: 1, skipped: [] });
  });

  it("bulkDelete of a mix deletes the unposted and names the posted ones", async () => {
    prisma.vendorBill.findMany.mockResolvedValue([
      bill({ id: "draft", billNumber: "B-D", status: "DRAFT", receivedDate: null }),
      bill({ id: "void-posted", billNumber: "B-V", status: "VOID" }),
    ] as any);
    prisma.billPayment.findMany.mockResolvedValue([] as any);
    const result: any = await service.bulkDelete(["draft", "void-posted"]);
    expect(result.deleted).toBe(1);
    expect(result.skipped).toEqual([
      expect.objectContaining({ id: "void-posted", code: API_ERROR_CODES.BILL_POSTED_USE_VOID }),
    ]);
  });
});
