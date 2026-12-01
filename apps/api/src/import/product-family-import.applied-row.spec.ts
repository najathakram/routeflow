import { ProductFamilyImportService } from "./product-family-import.service";

/** W-1504 R9 (#4702 R-560): the import.products.applied summary row names who impersonated, like every other audit row. */
describe("recordApplied: the summary row carries impersonatedBy", () => {
  const build = () => {
    const audit = { log: jest.fn(async () => undefined) };
    const prisma = { getTenantId: () => "t1" };
    const service = new ProductFamilyImportService(
      prisma as never,
      {} as never,
      {} as never,
      audit as never,
    );
    return { service, audit };
  };

  it("a support-run import: the row names the support user", async () => {
    const { service, audit } = build();
    await service.recordApplied({
      actorId: "user-1",
      impersonatedBy: "sa-1",
      counts: { created: 0, updated: 1, unchanged: 0, skipped: 0 },
    } as never);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "t1", userId: "user-1", impersonatedBy: "sa-1" }),
    );
  });

  it("a staff import: impersonatedBy is null", async () => {
    const { service, audit } = build();
    await service.recordApplied({ actorId: "user-1", counts: {} });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ impersonatedBy: null }));
  });
});
