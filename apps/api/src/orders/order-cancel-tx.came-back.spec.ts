import { ConflictException } from "@nestjs/common";
import { assertCameBackRestated } from "./order-cancel-tx";
import { deliveredBasisByLine } from "../invoices/delivered-basis-by-line";

/** IF-1S.5 PR 5b (B1): the driver-delivery refusal names exactly the refused lines. */
jest.mock("../invoices/delivered-basis-by-line", () => ({ deliveredBasisByLine: jest.fn() }));
const basis = deliveredBasisByLine as jest.Mock;

describe("assertCameBackRestated", () => {
  it("names only the lines a driver delivered", async () => {
    basis.mockResolvedValue({
      byLineId: new Map([
        ["a", 4],
        ["b", 0],
      ]),
    });
    const err = await assertCameBackRestated(
      {},
      "o1",
      new Map([
        ["a", 4],
        ["b", 3],
      ]),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      code: "LINE_ALREADY_DELIVERED",
      orderItemIds: ["a"],
    });
  });
  it("passes when no driver row is left", async () => {
    basis.mockResolvedValue({ byLineId: new Map([["a", 0]]) });
    await expect(assertCameBackRestated({}, "o1", new Map([["a", 4]]))).resolves.toBeUndefined();
  });
});
