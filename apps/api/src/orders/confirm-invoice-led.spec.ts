import { confirmInvoiceLed } from "./delivered-line-facts";

/** W-2620: the plain void asks inside a Serializable transaction, so a write conflict there must reach the retry. */
const failing = (err: unknown) =>
  ({ tenantFeatureConfig: { findUnique: jest.fn().mockRejectedValue(err) } }) as never;

describe("confirmInvoiceLed", () => {
  it("lets a transaction write conflict through, so the void is run again", async () => {
    const conflict = Object.assign(new Error("write conflict"), { code: "P2034" });
    await expect(confirmInvoiceLed(failing(conflict), "t1")).rejects.toBe(conflict);
  });

  it("answers 503 'try again' for any other failed read", async () => {
    await expect(confirmInvoiceLed(failing(new Error("db down")), "t1")).rejects.toMatchObject({
      status: 503,
    });
  });
});
