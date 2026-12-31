import { ProductsService } from "./products.service";

/** W-3743: the question before a family price save names two flavors of one label apart. */
it("lists a complete name whole and an old short one by its flavor", async () => {
  const row = { parentProductId: "fam", pricePerUnit: 10, variantName: "Mint", nameIsWhole: true };
  const findMany = jest.fn().mockResolvedValue([
    { ...row, id: "a", name: "Acme Bar - China - Mint" },
    { ...row, id: "b", name: "Acme Bar - Mint" },
    { ...row, id: "c", name: "Lime", variantName: "Lime", nameIsWhole: false },
  ]);
  const db = { product: { findMany }, productTierUnit: { findMany: async () => [] } };
  const service = Object.assign(Object.create(ProductsService.prototype), {
    prisma: { getTenantId: () => "t", forTenant: () => db },
    findOne: async () => ({ pricePerUnit: 10 }),
  });
  const preview = await service.previewFamilyMove("fam", { pricePerUnit: 12 });
  expect(preview.variants.map((v: { name: string }) => v.name)).toEqual([
    "Acme Bar - China - Mint",
    "Acme Bar - Mint",
    "Lime",
  ]);
  expect(findMany.mock.calls[0][0].select).toMatchObject({ nameIsWhole: true });
});
