import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { ProductsService } from "../products/products.service";
import { ExternalRefService } from "./external-ref.service";
import { DuplicateMatchService } from "./duplicate-match.service";
import { MigrationService } from "./migration.service";

/**
 * W-1437 A3 (SA-1295 T45 follow-on): a migration undo drops the external refs of ITS OWN source only. A history import's
 * binding of the same entity (another `externalSource`) must survive the undo of a product migration.
 */
describe("MigrationService.undoJob: external refs are removed by source", () => {
  let service: MigrationService;
  let prisma: ReturnType<typeof createMockPrisma>;

  const undoOf = async (source: string) => {
    prisma.migrationJob.findUnique.mockResolvedValue({
      id: "j1",
      source,
      status: "CONFIRMED",
      undoDeadline: new Date("2999-01-01"),
    });
    prisma.migrationStagingRecord.findMany.mockResolvedValue([
      { id: "r1", entityType: "PRODUCT", createdEntityId: "p1" },
      { id: "r2", entityType: "SUPPLIER", createdEntityId: "s1" },
    ]);
    await service.undoJob("j1");
    return prisma.importExternalRef.deleteMany.mock.calls.map((c) => c[0]);
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    const moduleRef = await Test.createTestingModule({
      providers: [
        MigrationService,
        { provide: PrismaService, useValue: prisma },
        { provide: ProductsService, useValue: { create: jest.fn() } },
        { provide: ExternalRefService, useValue: { findLocalId: jest.fn(), record: jest.fn() } },
        { provide: DuplicateMatchService, useValue: { findInvoiceDuplicate: jest.fn() } },
      ],
    }).compile();
    service = moduleRef.get(MigrationService);
  });

  it("filters every external-ref delete by the job's own source (lower case, as record() wrote it)", async () => {
    expect(await undoOf("ZOHO")).toEqual([
      { where: { entityType: "PRODUCT", entityId: "p1", externalSource: "zoho" } },
      { where: { entityType: "SUPPLIER", entityId: "s1", externalSource: "zoho" } },
    ]);
  });

  it("SA-1346 m1: a quickbooks ref of the same entity survives the undo of a zoho migration; the zoho ref is deleted", async () => {
    // an in-memory ref table behind deleteMany, so the outcome (not only the filter) is asserted
    let refs = [
      { entityType: "PRODUCT", entityId: "p1", externalSource: "zoho" },
      { entityType: "PRODUCT", entityId: "p1", externalSource: "quickbooks" },
      { entityType: "SUPPLIER", entityId: "s1", externalSource: "quickbooks" },
    ];
    prisma.importExternalRef.deleteMany.mockImplementation(async ({ where }: any) => {
      const hit = (r: (typeof refs)[number]) =>
        Object.entries(where).every(([k, v]) => (r as Record<string, unknown>)[k] === v);
      const before = refs.length;
      refs = refs.filter((r) => !hit(r));
      return { count: before - refs.length };
    });
    await undoOf("ZOHO");
    expect(refs).toEqual([
      { entityType: "PRODUCT", entityId: "p1", externalSource: "quickbooks" },
      { entityType: "SUPPLIER", entityId: "s1", externalSource: "quickbooks" },
    ]);
  });

  it("a different source filters by that source: the filter follows the job, it is not a constant", async () => {
    const calls = await undoOf("QUICKBOOKS");
    expect(calls.map((c) => c.where.externalSource)).toEqual(["quickbooks", "quickbooks"]);
  });
});
