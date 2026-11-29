import { ConflictException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { ExternalRefService } from "./external-ref.service";

/**
 * SA-1343 (e): the refusal to rebind a confirmed binding is part of the WRITE, never a read followed by a write (a confirm
 * could land between the two). `record()` does a conditional `updateMany` (matches only an unconfirmed row, or the row
 * already on this entity), then a `create`; nothing is read.
 */
describe("ExternalRefService.record: conditional write, no read (SA-1343 e)", () => {
  let service: ExternalRefService;
  let prisma: ReturnType<typeof createMockPrisma>;
  const KEY = {
    tenantId: "test-tenant",
    externalSource: "quickbooks",
    externalId: "acme-1",
    entityType: "CUSTOMER",
  };
  const p2002 = () => Object.assign(new Error("Unique constraint failed"), { code: "P2002" });

  beforeEach(async () => {
    prisma = createMockPrisma();
    const moduleRef = await Test.createTestingModule({
      providers: [ExternalRefService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = moduleRef.get(ExternalRefService);
  });

  const reads = () =>
    [
      "findUnique",
      "findFirst",
      "findMany",
      "findUniqueOrThrow",
      "findFirstOrThrow",
      "count",
    ].flatMap((m) => (prisma.importExternalRef as any)[m].mock.calls);

  it("an existing unconfirmed (or same-entity) row is updated by one conditional updateMany, with no read", async () => {
    prisma.importExternalRef.updateMany.mockResolvedValue({ count: 1 });
    await service.record("CUSTOMER", "cust-2", "quickbooks", "acme-1");
    expect(prisma.importExternalRef.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.importExternalRef.updateMany).toHaveBeenCalledWith({
      where: { ...KEY, OR: [{ confirmedAt: null }, { entityId: "cust-2" }] },
      data: { entityId: "cust-2" },
    });
    expect(prisma.importExternalRef.create).not.toHaveBeenCalled();
    expect(reads()).toEqual([]);
  });

  it("a missing row is created after the conditional update matched nothing", async () => {
    prisma.importExternalRef.updateMany.mockResolvedValue({ count: 0 });
    prisma.importExternalRef.create.mockResolvedValue({});
    await service.record("CUSTOMER", "cust-2", "quickbooks", "acme-1");
    expect(prisma.importExternalRef.create).toHaveBeenCalledWith({
      data: {
        tenantId: "test-tenant",
        entityType: "CUSTOMER",
        entityId: "cust-2",
        externalSource: "quickbooks",
        externalId: "acme-1",
      },
    });
    expect(reads()).toEqual([]);
  });

  it("a confirmed row on another record: the update matches nothing, the create hits the unique key, the retry matches nothing, so the coded 409", async () => {
    prisma.importExternalRef.updateMany.mockResolvedValue({ count: 0 });
    prisma.importExternalRef.create.mockRejectedValue(p2002());
    const attempt = service.record("CUSTOMER", "cust-2", "quickbooks", "acme-1");
    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toMatchObject({
      response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_COMMITTED_REF }),
    });
    expect(prisma.importExternalRef.updateMany).toHaveBeenCalledTimes(2);
    expect(reads()).toEqual([]);
  });

  it("a parallel first write that wins the create: the retry updates it, no error", async () => {
    prisma.importExternalRef.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    prisma.importExternalRef.create.mockRejectedValue(p2002());
    await expect(
      service.record("CUSTOMER", "cust-2", "quickbooks", "acme-1"),
    ).resolves.toBeUndefined();
    expect(prisma.importExternalRef.updateMany).toHaveBeenCalledTimes(2);
  });

  it("any other create error passes through unchanged", async () => {
    prisma.importExternalRef.updateMany.mockResolvedValue({ count: 0 });
    const boom = new Error("connection reset");
    prisma.importExternalRef.create.mockRejectedValue(boom);
    await expect(service.record("CUSTOMER", "cust-2", "quickbooks", "acme-1")).rejects.toBe(boom);
  });
});
