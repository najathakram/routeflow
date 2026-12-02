import { BadRequestException } from "@nestjs/common";
import { buildGlobalValidationPipe } from "../../common/global-validation-pipe";
import { BulkSetCostBasisDto } from "./bulk-set-cost-basis.dto";

/**
 * R-660 F1: over HTTP a bulk Set cost naming one product twice is refused by the global pipe with the same coded 400
 * the service guard throws (SET_COST_DUPLICATE_PRODUCT), before the service runs. Distinct products pass.
 */
describe("BulkSetCostBasisDto: one entry per product (R-660)", () => {
  const pipe = buildGlobalValidationPipe();
  const meta = { type: "body" as const, metatype: BulkSetCostBasisDto };
  const P = "0b9d7f9e-5a64-4d0e-9a3c-2f1f6b1c7a11";
  const Q = "6c1e1a2b-3d4e-4f50-8a6b-7c8d9e0f1a22";

  it.each([
    ["[p 5, p 7]", [5, 7]],
    ["[p 5, p 3]", [5, 3]],
  ])("%s is the coded 400", async (_n, [a, b]) => {
    const err = await pipe
      .transform(
        {
          items: [
            { productId: P, unitCost: a },
            { productId: P, unitCost: b },
          ],
        },
        meta,
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      code: "SET_COST_DUPLICATE_PRODUCT",
    });
  });

  it("two different products pass", async () => {
    await expect(
      pipe.transform(
        {
          items: [
            { productId: P, unitCost: 5 },
            { productId: Q, unitCost: 3 },
          ],
        },
        meta,
      ),
    ).resolves.toBeInstanceOf(BulkSetCostBasisDto);
  });
});
