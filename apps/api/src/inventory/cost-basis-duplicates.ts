import { BadRequestException } from "@nestjs/common";
import { arrayUnique, registerDecorator, type ValidationOptions } from "class-validator";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * W-1504 R-660 F1: a bulk Set cost naming one product twice is refused, never applied. The batch reads each product's
 * locked row once, so a second entry would take its audit "before" from a cost the first entry already replaced, and
 * `[p 5, p 3]` from 3 would leave a trail ending at 5 while the stored cost is 3. Which entry the person meant is
 * ambiguous, so the whole request is a 400 and nothing is written.
 */
export const COST_BASIS_UNIQUE_PRODUCT_CONSTRAINT = "costBasisUniqueProduct";

const productIdOf = (item: unknown): unknown => (item as { productId?: unknown } | null)?.productId;

/** The coded 400, the same body over HTTP (global pipe) and from the service guard. */
export function setCostDuplicateProduct(): BadRequestException {
  return new BadRequestException({
    code: API_ERROR_CODES.SET_COST_DUPLICATE_PRODUCT,
    message: "A product appears more than once. Set each product's cost once.",
  });
}

/** The service guard, for callers that do not come through the HTTP pipe. Payload-only: call it before any read. */
export function assertUniqueCostBasisProducts(items: ReadonlyArray<{ productId: string }>): void {
  if (!arrayUnique([...items], productIdOf)) throw setCostDuplicateProduct();
}

/**
 * DTO decorator for bulk Set cost `items` (class-validator's `arrayUnique` on `productId`). The global pipe
 * (`common/global-validation-pipe.ts`) turns this constraint into the coded 400 SET_COST_DUPLICATE_PRODUCT.
 */
export function UniqueCostBasisProducts(options?: ValidationOptions): PropertyDecorator {
  return (object: object, propertyName: string | symbol) => {
    registerDecorator({
      name: COST_BASIS_UNIQUE_PRODUCT_CONSTRAINT,
      target: object.constructor,
      propertyName: propertyName as string,
      options: { message: "items must name each product once", ...options },
      validator: {
        validate: (value: unknown) => !Array.isArray(value) || arrayUnique(value, productIdOf),
      },
    });
  };
}
