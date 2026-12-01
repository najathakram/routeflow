/**
 * R-611 (B1530 LOW): the back-sync's settle takes product locks (`lockProductsForStock`, `SET LOCAL lock_timeout`)
 * inside the recompute transaction. A lock wait that gives up there (55P03) used to escape `withOrderRecomputeLock`
 * raw (it mapped only the advisory errors), so the invoice PATCH got an uncoded 500 after the invoice was saved.
 * Now the whole recompute transaction is re-run on a lock wait or write conflict (it re-reads everything, so a
 * re-run is safe), and when the attempts run out the caller gets the coded, retryable 503 the stock writers use,
 * with words that say the invoice WAS saved.
 */
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
}));

import { ServiceUnavailableException } from "@nestjs/common";
import { withOrderRecomputeLock } from "./finalize-order-recompute";
import { API_ERROR_CODES } from "../common/api-error-codes";

const lockWait = () =>
  Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });

type RecomputePrisma = Parameters<typeof withOrderRecomputeLock>[0];

function prismaFailing(failures: unknown[]) {
  const queue = [...failures];
  const tenantTransaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    const next = queue.shift();
    if (next) throw next;
    return fn({});
  });
  return { tenantTransaction } as unknown as RecomputePrisma & {
    tenantTransaction: typeof tenantTransaction;
  };
}

describe("R-611: withOrderRecomputeLock re-runs a product-lock wait, then maps it to the coded 503", () => {
  it("a 55P03 inside the recompute transaction is re-run, and the second attempt's result is returned", async () => {
    const prisma = prismaFailing([lockWait()]);
    await expect(withOrderRecomputeLock(prisma, "order-1", async () => "synced")).resolves.toBe(
      "synced",
    );
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(2);
  });

  it("when every attempt waits out, the caller gets LOCK_UNAVAILABLE (503) that says the invoice was saved, never a raw 500", async () => {
    const prisma = prismaFailing([lockWait(), lockWait(), lockWait()]);
    const err = await withOrderRecomputeLock(prisma, "order-1", async () => "synced").catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toEqual({
      code: API_ERROR_CODES.LOCK_UNAVAILABLE,
      message: expect.stringMatching(/invoice was saved/i),
    });
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(3);
  });

  it("any other error propagates untouched, with no re-run", async () => {
    const boom = new Error("boom");
    const prisma = prismaFailing([boom]);
    await expect(withOrderRecomputeLock(prisma, "order-1", async () => "synced")).rejects.toBe(
      boom,
    );
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
  });
});
