/**
 * W-3087: only a caller that passes `stillThere` gets a freed key. Every other create (expense, bill
 * from a route, payments) keeps 410 for a key whose saved row has been removed.
 */
import { GoneException } from "@nestjs/common";
import { createReplay } from "./create-replay";

const answer = (stillThere?: (tx: unknown, id: string) => Promise<number>) =>
  createReplay<{ id: string }>({
    prisma: { tenantTransaction: (fn) => fn({}), getTenantId: () => "t1" },
    idempotency: { check: async () => ({ fingerprint: "x", id: "gone" }) } as any,
    key: "k1",
    scope: "s",
    body: {},
    conflict: { code: "VENDOR_BILL_KEY_CONFLICT" as any, idField: "savedBillId", message: "m" },
    gone: { code: "VENDOR_BILL_REPLAY_TARGET_REMOVED" as any, message: "removed" },
    load: async () => null,
    stillThere,
  }).before();

describe("W-3087 createReplay and a removed row", () => {
  it("without stillThere: 410, as before", async () => {
    await expect(answer()).rejects.toThrow(GoneException);
  });
  it("with stillThere and the row gone: the key is free", async () => {
    await expect(answer(async () => 0)).resolves.toBeNull();
  });
  it("with stillThere and the row there: replayed as before", async () => {
    await expect(answer(async () => 1)).rejects.toThrow(GoneException);
  });
});
