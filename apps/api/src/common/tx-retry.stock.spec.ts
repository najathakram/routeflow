import { BadRequestException } from "@nestjs/common";
import { retryCreditTx, retryOnTxConflict, retryRouteTx, retryStockTx } from "./tx-retry";

/**
 * SA-767 r-note Nit 6: the stock-writer transactions (PO receive / edit, vendor-bill receive /
 * revert / void) retry a write conflict (40001/40P01, P2034) up to 3 times. Exhausting them used
 * to surface the raw error as an uncoded 500; it is now a coded, retryable 503 (nothing was saved),
 * the same shape as retryCreditTx / retryRouteTx.
 */
const conflict = (code: string) => Object.assign(new Error("write conflict"), { code });

describe("retryStockTx", () => {
  it("returns the value when a later attempt succeeds", async () => {
    let calls = 0;
    const run = jest.fn(async () => {
      calls += 1;
      if (calls === 1) throw conflict("40P01");
      return "ok";
    });
    await expect(retryStockTx("t", run)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each(["P2034", "40001", "40P01"])(
    "a %s on every attempt gives up after 3 with a coded 503 in stock wording",
    async (code) => {
      const run = jest.fn(async () => {
        throw conflict(code);
      });
      await expect(retryStockTx("t", run)).rejects.toMatchObject({
        status: 503,
        response: {
          code: "LOCK_UNAVAILABLE",
          message: expect.stringMatching(/stock change was in progress.*Nothing was saved/),
        },
      });
      expect(run).toHaveBeenCalledTimes(3);
    },
  );

  // SA-767 r-note 2 (c): the stock writers run with SET LOCAL lock_timeout, so a wait that gives up is
  // a lock_not_available (55P03), and Prisma's own interactive-tx budget can expire first (P2028).
  // Both mean "someone else holds the lock; nothing of this attempt committed": retry, then the
  // coded 503. Every shape Prisma 7 / the pg adapter / pg can carry the SQLSTATE in is recognised.
  const lockTimeoutShapes: Array<[string, () => Error]> = [
    [
      "pg code",
      () => Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }),
    ],
    [
      "raw-query meta.code",
      () =>
        Object.assign(new Error("raw query failed"), { code: "P2010", meta: { code: "55P03" } }),
    ],
    [
      "driver-adapter cause.originalCode",
      () =>
        Object.assign(new Error("lock timeout"), {
          meta: { driverAdapterError: { cause: { originalCode: "55P03" } } },
        }),
    ],
    [
      "err.cause.originalCode",
      () => Object.assign(new Error("lock timeout"), { cause: { originalCode: "55P03" } }),
    ],
    [
      "P2028 transaction timeout",
      () => Object.assign(new Error("Transaction API error: expired"), { code: "P2028" }),
    ],
  ];

  it.each(lockTimeoutShapes)("a %s is retried, then succeeds exactly once", async (_n, mk) => {
    let calls = 0;
    const run = jest.fn(async () => {
      calls += 1;
      if (calls === 1) throw mk();
      return "ok";
    });
    await expect(retryStockTx("t", run)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each(lockTimeoutShapes)(
    "a %s on every attempt is the coded 503 LOCK_UNAVAILABLE after 3 attempts",
    async (_n, mk) => {
      const run = jest.fn(async () => {
        throw mk();
      });
      await expect(retryStockTx("t", run)).rejects.toMatchObject({
        status: 503,
        response: { code: "LOCK_UNAVAILABLE" },
      });
      expect(run).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    ["retryOnTxConflict", retryOnTxConflict],
    ["retryRouteTx", retryRouteTx],
    ["retryCreditTx", retryCreditTx],
  ])("%s does NOT widen: a 55P03 / P2028 propagates raw after ONE attempt", async (_n, retry) => {
    for (const code of ["55P03", "P2028"]) {
      const err = conflict(code);
      const run = jest.fn(async () => {
        throw err;
      });
      // eslint-disable-next-line no-await-in-loop
      await expect(retry("t", run)).rejects.toBe(err);
      expect(run).toHaveBeenCalledTimes(1);
    }
  });

  it("a validated rejection (an HttpException) and a non-conflict error propagate once, untouched", async () => {
    const bad = new BadRequestException("Bill is already received (ref 40001)");
    const runBad = jest.fn(async () => {
      throw bad;
    });
    await expect(retryStockTx("t", runBad)).rejects.toBe(bad);
    expect(runBad).toHaveBeenCalledTimes(1);

    const unique = conflict("P2002");
    const runUnique = jest.fn(async () => {
      throw unique;
    });
    await expect(retryStockTx("t", runUnique)).rejects.toBe(unique);
    expect(runUnique).toHaveBeenCalledTimes(1);
  });
});

describe("retryStockTx busyMessage (W-2427)", () => {
  const SENTENCE =
    "Someone else is updating this purchase order. Nothing was saved. Try again in a moment.";

  it("busyMessage replaces the 503 text, code and status unchanged", async () => {
    const run = jest.fn(async () => {
      throw conflict("55P03");
    });
    await expect(retryStockTx("t", run, { busyMessage: SENTENCE })).rejects.toMatchObject({
      status: 503,
      response: { code: "LOCK_UNAVAILABLE", message: SENTENCE },
    });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("without busyMessage the stock wording stays", async () => {
    const run = jest.fn(async () => {
      throw conflict("55P03");
    });
    await expect(retryStockTx("t", run, { budgetMs: 15_000 })).rejects.toMatchObject({
      status: 503,
      response: {
        code: "LOCK_UNAVAILABLE",
        message: "Another stock change was in progress. Nothing was saved; please retry.",
      },
    });
  });
});

describe("retryStockTx keepTrying (W-2911)", () => {
  const busy = (times: number) => {
    let calls = 0;
    return jest.fn(async () => {
      calls += 1;
      if (calls <= times) throw conflict("40001");
      return "ok";
    });
  };

  it("goes past 3 tries while it says so", async () => {
    const run = busy(6);
    await expect(retryStockTx("t", run, { keepTrying: () => true })).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(7);
  });

  it("is asked only after the third try, and a no ends in the same coded 503", async () => {
    const run = busy(Infinity);
    const keepTrying = jest.fn().mockReturnValueOnce(true).mockReturnValue(false);
    await expect(retryStockTx("t", run, { keepTrying })).rejects.toMatchObject({
      status: 503,
      response: { code: "LOCK_UNAVAILABLE" },
    });
    expect(run).toHaveBeenCalledTimes(4);
    expect(keepTrying).toHaveBeenCalledTimes(2);
  });
});
