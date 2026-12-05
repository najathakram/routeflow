import type { MockPrisma } from "./prisma-mock";

/**
 * B1567 PR-3 (C10): the products import reads the tenant's catalog once (a `product.findMany`
 * prefetch the resolver indexes), then the matched row by id (`product.findFirst({ where: { id } })`).
 * A spec states the products that exist; the import finds them by its own keys.
 */
export function stubProductCatalog(
  prisma: MockPrisma,
  rows: Record<string, unknown> | Record<string, unknown>[],
): void {
  const list = (Array.isArray(rows) ? rows : [rows]).map((r, i) => ({
    id: `prod-${i + 1}`,
    isActive: true,
    ...r,
  }));
  prisma.product.findMany.mockResolvedValue(list);
  prisma.product.findFirst.mockImplementation((a?: { where?: { id?: string } }) =>
    Promise.resolve(list.find((r) => r.id === a?.where?.id) ?? null),
  );
}
