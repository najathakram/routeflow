import { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import { BulkSetCategoryDto, UndoSetCategoryDto } from "./dto/bulk-set-category.dto";
import { ListProductsDto } from "./dto/list-products.dto";
import { ProductFamiliesController } from "./product-families.controller";
import { ProductsController } from "./products.controller";

const guard = new RolesGuard(new Reflector());
const admits = (cls: { prototype: object }, handler: string) =>
  Object.values(UserRole).filter((role) =>
    guard.canActivate({
      getHandler: () => (cls.prototype as Record<string, () => void>)[handler],
      getClass: () => cls,
      switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    } as unknown as ExecutionContext),
  );

describe("W-4027: the routes of one category for many products", () => {
  it.each(["setCategory", "undoCategory"])(
    "%s admits who may edit a product, behind the same guards",
    (h) => {
      expect(admits(ProductFamiliesController, h)).toEqual(admits(ProductsController, "update"));
      expect(admits(ProductFamiliesController, h)).not.toContain(UserRole.DRIVER);
      expect(admits(ProductFamiliesController, h)).not.toContain(UserRole.CUSTOMER);
      const guards = Reflect.getMetadata("__guards__", ProductFamiliesController) ?? [];
      expect(guards.map((g: { name: string }) => g.name)).toEqual(["JwtAuthGuard", "RolesGuard"]);
    },
  );

  const ok = async (body: object) =>
    (await validate(plainToInstance(BulkSetCategoryDto, body))).length === 0;
  const body = { pressId: "p", ids: ["a"], category: "Snacks" };

  it("takes 1 to 1,000 different products and a category, trimmed", async () => {
    const ids = Array.from({ length: 1001 }, (_, i) => `p${i}`);
    expect(await ok(body)).toBe(true);
    expect(await ok({ ...body, ids: ids.slice(1) })).toBe(true);
    for (const bad of [
      { ids },
      { ids: [] },
      { ids: "a" },
      { ids: { 0: "a", length: 1 } },
      { ids: null },
      { ids: ["a", "a"] },
      { ids: [1] },
      { category: "  " },
      { category: null },
      { pressId: "" },
    ]) {
      expect(await ok({ ...body, ...bad })).toBe(false);
    }
    expect(plainToInstance(BulkSetCategoryDto, { ...body, category: " Mint " }).category).toBe(
      "Mint",
    );
    expect(await validate(plainToInstance(UndoSetCategoryDto, {}))).toHaveLength(1);
  });

  it("the list reads uncategorized=true, and nothing when it is absent", () => {
    expect(plainToInstance(ListProductsDto, { uncategorized: "true" }).uncategorized).toBe(true);
    expect(plainToInstance(ListProductsDto, {}).uncategorized).toBeUndefined();
  });
});
