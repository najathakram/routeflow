import { createMockPrisma } from "../testing/prisma-mock";
import { ProductsService } from "./products.service";

/**
 * IF-9a: the paged products list orders by name THEN id. Equal names would otherwise tie in an order Postgres
 * may change between page queries, so offset paging could repeat or skip a row.
 */
describe("ProductsService.findAll paging order", () => {
  it("orders by name, then id, so equal names page deterministically", async () => {
    const prisma = createMockPrisma();
    const product = (prisma.forTenant() as any).product;
    product.findMany.mockResolvedValue([]);
    product.count.mockResolvedValue(0);
    const svc = Object.create(ProductsService.prototype) as ProductsService;
    Object.assign(svc, { prisma, storage: { presignedUrl: jest.fn() } });

    await svc.findAll({ page: 2, limit: 10 } as never);

    expect(product.findMany.mock.calls[0][0].orderBy).toEqual([{ name: "asc" }, { id: "asc" }]);
  });
});
