import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { INLINE_RETURN_KEY_TAKEN } from "../returns/inline-returns.service";
import {
  applyInlineReturnInTx,
  assertReplayCarriesReturn,
  assertReplayCarriesReturnKey,
  reserveEditReturnNumber,
  runEditTx,
  preflightInlineReturn,
  emitInlineReturnCredit,
  lockInlineReturnCustomer,
  prepareInlineReturn,
  reserveInlineReturnNumber,
} from "./order-inline-return";

/**
 * #2094: the order-side glue. The service behind it is stubbed; what is pinned here is WHEN each
 * call happens and what the client can and cannot choose (customer/order are derived).
 */
const LINES = { returnKey: "k1", items: [{ productId: "p1", boxes: 0, pieces: 2 }] } as any;
const STAFF = { sub: "u1", role: "OPERATOR", tenantId: "t1" } as any;

const svcStub = () => ({
  assertInlineReturnAllowed: jest.fn().mockResolvedValue(undefined),
  reserveCreditNoteNumber: jest.fn().mockResolvedValue("CN-2026-0001"),
  lockCustomerInTx: jest.fn().mockResolvedValue(undefined),
  captureAndIssueInTx: jest.fn().mockResolvedValue({ minted: { id: "cn-1" } }),
  emitCreditIssued: jest.fn(),
  preflightNewOrderReturn: jest.fn().mockResolvedValue(30),
});

describe("prepareInlineReturn", () => {
  it("no inlineReturn: null, and the service is never touched (every existing caller is unchanged)", async () => {
    const svc = svcStub();
    expect(await prepareInlineReturn(svc as any, undefined, STAFF)).toBeNull();
    expect(svc.assertInlineReturnAllowed).not.toHaveBeenCalled();
  });

  it("a call without a user is refused", async () => {
    await expect(prepareInlineReturn(svcStub() as any, LINES, undefined)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it("a missing provider fails closed (503), never a silent skip", async () => {
    await expect(prepareInlineReturn(undefined, LINES, STAFF)).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it("the service's guard runs (buyer / add-on) and its refusal propagates untouched", async () => {
    const svc = svcStub();
    svc.assertInlineReturnAllowed.mockRejectedValue(new ForbiddenException("Buyers cannot"));
    await expect(prepareInlineReturn(svc as any, LINES, STAFF)).rejects.toThrow(ForbiddenException);
    expect(svc.reserveCreditNoteNumber).not.toHaveBeenCalled();
  });

  it("a granted staff call returns the prepared handle with no number reserved yet", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    expect(p).toMatchObject({ lines: LINES });
    expect(p!.creditNoteNumber).toBeUndefined();
    expect(svc.reserveCreditNoteNumber).not.toHaveBeenCalled();
  });
});

describe("reserveInlineReturnNumber / lockInlineReturnCustomer", () => {
  it("reserves the credit-note number once and stores it on the handle", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    await reserveInlineReturnNumber(p, "c1", STAFF);
    expect(p!.creditNoteNumber).toBe("CN-2026-0001");
    expect(svc.reserveCreditNoteNumber).toHaveBeenCalledTimes(1);
  });

  it("validates BEFORE it reserves: a refused return burns no number (N1)", async () => {
    const svc = svcStub();
    svc.preflightNewOrderReturn.mockRejectedValue(new ConflictException("stale quote"));
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    await expect(reserveInlineReturnNumber(p, "c1", STAFF)).rejects.toThrow(ConflictException);
    expect(svc.reserveCreditNoteNumber).not.toHaveBeenCalled();
    expect(svc.preflightNewOrderReturn).toHaveBeenCalledWith(LINES, "c1", STAFF);
  });

  it("a return that dry-runs to $0 reserves no number", async () => {
    const svc = svcStub();
    svc.preflightNewOrderReturn.mockResolvedValue(0);
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    await reserveInlineReturnNumber(p, "c1", STAFF);
    expect(svc.reserveCreditNoteNumber).not.toHaveBeenCalled();
    expect(p!.creditNoteNumber).toBeUndefined();
  });

  describe("a returnKey already taken (Opus R1: a concurrent twin is a replay, not a false 409)", () => {
    const taken = () =>
      new ConflictException({ code: INLINE_RETURN_KEY_TAKEN, message: "key already used" });
    const host = (db: any, order: any) => ({
      prisma: { forTenant: () => db },
      findReplayCandidateByKey: jest.fn().mockResolvedValue(order),
    });
    const setup = async () => {
      const svc = svcStub();
      svc.preflightNewOrderReturn.mockRejectedValue(taken());
      const p = await prepareInlineReturn(svc as any, LINES, STAFF);
      return { svc, p };
    };

    it("the pre-check missed, the preflight hits, this key's order carries the returnKey: the result is that order (the replay), no number reserved", async () => {
      const { svc, p } = await setup();
      const twin = { id: "ord-A", customerId: "c1" };
      const db = { return: { findFirst: jest.fn().mockResolvedValue({ id: "ret-A" }) } };
      const out = await reserveInlineReturnNumber(p, "c1", STAFF, "idem-1", host(db, twin));
      expect(out).toBe(twin);
      expect(db.return.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ orderId: "ord-A", returnKey: "k1" }),
        }),
      );
      expect(svc.reserveCreditNoteNumber).not.toHaveBeenCalled();
    });

    it("the key's order does NOT carry this returnKey: 409 (a different return)", async () => {
      const { p } = await setup();
      const db = { return: { findFirst: jest.fn().mockResolvedValue(null) } };
      await expect(
        reserveInlineReturnNumber(
          p,
          "c1",
          STAFF,
          "idem-1",
          host(db, { id: "ord-A", customerId: "c1" }),
        ),
      ).rejects.toThrow(ConflictException);
    });

    it("no Idempotency-Key, no order for it, or another customer's order: the 409 stands", async () => {
      for (const [key, h] of [
        [undefined, host({}, { id: "o", customerId: "c1" })], // no Idempotency-Key
        ["idem-1", host({}, null)], // no order for it
        ["idem-1", host({}, { id: "o", customerId: "OTHER" })], // another customer's order
        ["idem-1", undefined],
      ] as const) {
        const { p } = await setup();
        await expect(reserveInlineReturnNumber(p, "c1", STAFF, key, h as any)).rejects.toThrow(
          ConflictException,
        );
      }
    });

    it("a stale-quote 409 (no key code) is never mistaken for a replay", async () => {
      const svc = svcStub();
      svc.preflightNewOrderReturn.mockRejectedValue(new ConflictException("stale quote"));
      const p = await prepareInlineReturn(svc as any, LINES, STAFF);
      const h = host({}, { id: "o", customerId: "c1" });
      await expect(reserveInlineReturnNumber(p, "c1", STAFF, "idem-1", h)).rejects.toThrow(
        ConflictException,
      );
      expect(h.findReplayCandidateByKey).not.toHaveBeenCalled();
    });
  });

  it("both are no-ops without an inline return", async () => {
    await expect(reserveInlineReturnNumber(null, "c1", STAFF)).resolves.toBeNull();
    await expect(lockInlineReturnCustomer({}, null, "c1")).resolves.toBeUndefined();
  });

  it("the lock is taken on the caller's tx for the document's customer", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    const tx = { id: "tx" };
    await lockInlineReturnCustomer(tx, p, "cust-9");
    expect(svc.lockCustomerInTx).toHaveBeenCalledWith(tx, "cust-9");
  });
});

describe("applyInlineReturnInTx", () => {
  it("derives customer and order from the document and passes the reserved number and driver run", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    await reserveInlineReturnNumber(p, "c1", STAFF);
    const tx = {};
    const minted = await applyInlineReturnInTx(tx, p, {
      customerId: "cust-1",
      orderId: "ord-1",
      user: STAFF,
      orderRouteRunId: "run-1",
    });
    expect(minted).toEqual({ id: "cn-1" });
    expect(svc.captureAndIssueInTx).toHaveBeenCalledWith(
      tx,
      { ...LINES, customerId: "cust-1", orderId: "ord-1" },
      STAFF,
      { creditNoteNumber: "CN-2026-0001", orderRouteRunId: "run-1" },
    );
  });

  it("a client-supplied customer/order in the lines can never win: the document's own ids overwrite them", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(
      svc as any,
      { ...LINES, customerId: "evil", orderId: "evil" },
      STAFF,
    );
    await applyInlineReturnInTx({}, p, { customerId: "cust-1", orderId: "ord-1", user: STAFF });
    const passed = svc.captureAndIssueInTx.mock.calls[0][1];
    expect([passed.customerId, passed.orderId]).toEqual(["cust-1", "ord-1"]);
  });

  it("null when there is no inline return", async () => {
    expect(
      await applyInlineReturnInTx({}, null, { customerId: "c", orderId: "o", user: STAFF }),
    ).toBeNull();
  });
});

describe("emitInlineReturnCredit", () => {
  it("emits only when a credit note was minted, and only through the after-commit hook", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    emitInlineReturnCredit(p, "t1", null);
    expect(svc.emitCreditIssued).not.toHaveBeenCalled();
    emitInlineReturnCredit(p, "t1", { id: "cn-1" });
    expect(svc.emitCreditIssued).toHaveBeenCalledWith("t1", { id: "cn-1" });
    emitInlineReturnCredit(null, "t1", { id: "cn-1" });
    expect(svc.emitCreditIssued).toHaveBeenCalledTimes(1);
  });
});

describe("reserveInlineReturnNumber for a DRIVER (SA-261)", () => {
  it("reserves ahead like every role: a DRIVER_CAP hold mints no credit note and burns the number", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, LINES, { ...STAFF, role: "DRIVER" });
    await reserveInlineReturnNumber(p, "c1", STAFF);
    expect(svc.reserveCreditNoteNumber).toHaveBeenCalledTimes(1);
    expect(p!.creditNoteNumber).toBeDefined();
  });
});

describe("assertReplayCarriesReturn (#2094 R1)", () => {
  const db = (found: boolean) => ({
    return: { findFirst: jest.fn().mockResolvedValue(found ? { id: "ret-1" } : null) },
  });

  it("no inline return on the request and none on the order: a plain replay is unchanged", async () => {
    const d = db(false);
    await expect(assertReplayCarriesReturn(d, null, "ord-1")).resolves.toBeUndefined();
    expect(d.return.findFirst).toHaveBeenCalledWith({
      where: { orderId: "ord-1", kind: "INLINE" },
      select: { id: true },
    });
  });

  it("a replay WITHOUT a return of an order created WITH one: 409, never a silent 201 (W)", async () => {
    await expect(assertReplayCarriesReturn(db(true), null, "ord-1")).rejects.toThrow(
      ConflictException,
    );
  });

  it("the replayed order carries THIS returnKey: a true replay, allowed", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    const d = db(true);
    await expect(assertReplayCarriesReturn(d, p, "ord-1")).resolves.toBeUndefined();
    expect(d.return.findFirst).toHaveBeenCalledWith({
      where: { returnKey: "k1", orderId: "ord-1", kind: "INLINE" },
      // #2424: the replay also compares the items against the stored capture fingerprint
      select: { id: true, returnNumber: true, capturePayload: true },
    });
  });

  it("the replayed order does NOT carry it (the return was edited, new nonce): 409, never a silent 201", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, { ...LINES, returnKey: "k2" }, STAFF);
    await expect(assertReplayCarriesReturn(db(false), p, "ord-1")).rejects.toThrow(
      ConflictException,
    );
  });
});

describe("runEditTx (SA-340, SA-767 r-note 3)", () => {
  const adapter40001 = () =>
    Object.assign(new Error("write conflict"), {
      name: "DriverAdapterError",
      cause: { kind: "TransactionWriteConflict", originalCode: "40001" },
    });
  /** `run` stands in for `prisma.tenantTransaction`: runEditTx calls it once per attempt. */
  const prismaOf = (run: jest.Mock) => ({ tenantTransaction: run });
  const body = async () => "unused";

  it("an adapter-shaped 40001 retries the whole tx for a request carrying a return, with the number reserved once", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    p!.preflightTotal = 10;
    await reserveEditReturnNumber(p);
    const seen: Array<string | undefined> = [];
    const run = jest.fn(async () => {
      seen.push(p!.creditNoteNumber);
      if (seen.length === 1) throw adapter40001();
      return "ok";
    });
    await expect(runEditTx(prismaOf(run), body)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(["CN-2026-0001", "CN-2026-0001"]); // the SAME number on the retry
    expect(svc.reserveCreditNoteNumber).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "P2034 wrapping a 40P01 adapter error",
      {
        code: "P2034",
        meta: {
          driverAdapterError: {
            name: "DriverAdapterError",
            cause: { kind: "TransactionWriteConflict", originalCode: "40P01" },
          },
        },
      },
    ],
    ["P2010 (raw query) carrying 40P01", { code: "P2010", meta: { code: "40P01" } }],
    ["a 55P03 lock timeout (SA-767 r-note 2 (c))", { code: "55P03" }],
    ["a P2028 expired tx budget", { code: "P2028" }],
  ])("%s retries the whole tx (at READ COMMITTED, 40P01 is the real conflict)", async (_n, err) => {
    const run = jest.fn().mockRejectedValueOnce(err).mockResolvedValue("ok");
    await expect(runEditTx(prismaOf(run), body)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("a plain edit (no return) retries too, and passes the tx options through unchanged", async () => {
    const run = jest.fn().mockRejectedValueOnce(adapter40001()).mockResolvedValue("ok");
    const opts = { isolationLevel: "Serializable", timeout: 15_000 };
    await expect(runEditTx(prismaOf(run), body, opts)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    // the callback is wrapped (the lock bound is its first statement); the caller's options are kept
    expect(run).toHaveBeenLastCalledWith(expect.any(Function), opts);
    const exec = jest.fn().mockResolvedValue(0);
    const bodySpy = jest.fn().mockResolvedValue("ran");
    await runEditTx(prismaOf(jest.fn((fn: any) => fn({ $executeRaw: exec }))), bodySpy, opts);
    expect(exec).toHaveBeenCalledTimes(1); // the bound, before the body
    expect(exec.mock.invocationCallOrder[0]).toBeLessThan(bodySpy.mock.invocationCallOrder[0]);
  });

  it("a conflict on every attempt is the coded 503 LOCK_UNAVAILABLE after 3 attempts", async () => {
    const run = jest.fn().mockRejectedValue(adapter40001());
    await expect(runEditTx(prismaOf(run), body)).rejects.toMatchObject({
      status: 503,
      response: { code: "LOCK_UNAVAILABLE" },
    });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("W-3803: an edit that asks for another attempt each time stops after the third, with its refusal", async () => {
    const refusal = Object.assign(new Error("refused"), { status: 409 });
    const run = jest.fn().mockRejectedValue(refusal);
    const again = jest.fn(() => run.mock.calls.length < 10); // a limit of the test's own
    await expect(runEditTx(prismaOf(run), body, { timeout: 15_000, again })).rejects.toBe(refusal);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("#2590: a returnKey P2002 on the edit is a 409 INLINE_RETURN_KEY_TAKEN, never retried, not a raw 500", async () => {
    const p2002 = Object.assign(new Error("unique"), {
      code: "P2002",
      meta: { target: "Return_tenantId_returnKey_key" },
    });
    const run = jest.fn().mockRejectedValue(p2002);
    await expect(runEditTx(prismaOf(run), body)).rejects.toMatchObject({
      status: 409,
      response: { code: INLINE_RETURN_KEY_TAKEN },
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("#2590: a P2002 on another constraint stays as it was", async () => {
    const other = Object.assign(new Error("unique"), {
      code: "P2002",
      meta: { target: ["tenantId", "orderNumber"] },
    });
    await expect(runEditTx(prismaOf(jest.fn().mockRejectedValue(other)), body)).rejects.toBe(other);
  });

  it("a non-conflict error is never retried", async () => {
    const run = jest.fn().mockRejectedValue(new Error("boom"));
    await expect(runEditTx(prismaOf(run), body)).rejects.toThrow("boom");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("assertReplayCarriesReturnKey / edit reserve / retry (#2094 A2)", () => {
  const db = (found: boolean) => ({
    return: { findFirst: jest.fn().mockResolvedValue(found ? { id: "r" } : null) },
  });

  it("no returnKey: never queried (a plain merge replay onto an order with earlier returns is fine)", async () => {
    const d = db(true);
    await expect(assertReplayCarriesReturnKey(d, undefined, "o1")).resolves.toBeUndefined();
    expect(d.return.findFirst).not.toHaveBeenCalled();
  });

  it("a returnKey the replayed order does not carry: 409", async () => {
    await expect(
      assertReplayCarriesReturnKey(db(false), { returnKey: "k9" }, "o1"),
    ).rejects.toThrow(ConflictException);
  });

  it("reserveEditReturnNumber skips ONLY a same-return replay (null): a $0 preflight still reserves (SA-292)", async () => {
    for (const [total, expected] of [
      [null, 0],
      [0, 1],
      [25, 1],
    ] as const) {
      const svc = svcStub();
      const p = await prepareInlineReturn(svc as any, LINES, STAFF);
      p!.preflightTotal = total;
      await reserveEditReturnNumber(p);
      expect(svc.reserveCreditNoteNumber).toHaveBeenCalledTimes(expected);
    }
  });

  it("the edit tx never reserves a CN counter (the RETURN counter still reserves in-tx): the number reserved ahead is what the in-tx capture is handed, even when the preflight priced $0", async () => {
    const svc = svcStub();
    const p = await prepareInlineReturn(svc as any, LINES, STAFF);
    p!.preflightTotal = 0; // the stale-price race: dry-run 0, in-tx > 0
    await reserveEditReturnNumber(p);
    await applyInlineReturnInTx({}, p, { customerId: "c1", orderId: "o1", user: STAFF });
    expect(svc.reserveCreditNoteNumber).toHaveBeenCalledTimes(1); // once, ahead of the tx
    expect(svc.captureAndIssueInTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      STAFF,
      expect.objectContaining({ creditNoteNumber: "CN-2026-0001" }),
    );
  });
});

describe("preflightInlineReturn (Opus R1)", () => {
  it("no inline return: nothing is touched", async () => {
    await expect(
      preflightInlineReturn(null, { id: "o", customerId: "c", routeRunId: null }, STAFF),
    ).resolves.toBeUndefined();
  });

  it("derives customer and order from the order, and hands the run to the driver check", async () => {
    const svc = { ...svcStub(), preflightCapture: jest.fn().mockResolvedValue(undefined) };
    const p = await prepareInlineReturn(svc as any, { ...LINES, customerId: "evil" }, STAFF);
    await preflightInlineReturn(
      p,
      { id: "ord-1", customerId: "cust-1", routeRunId: "run-1" },
      STAFF,
    );
    expect(svc.preflightCapture).toHaveBeenCalledWith(
      { ...LINES, customerId: "cust-1", orderId: "ord-1" },
      STAFF,
      { routeRunId: "run-1" },
      {}, // #2178: willRevert defaults to false, so no revertOrderId
    );
  });
});

describe("W-3747: a return beside a new price in one save", () => {
  const order = { id: "o1", customerId: "c1", routeRunId: null } as any;
  const refusing = (code: string, Refusal = ConflictException) => ({
    ...svcStub(),
    preflightCapture: jest.fn().mockRejectedValue(new Refusal({ code, message: "no" })),
  });
  const run = async (svc: any, willRevert: boolean) => {
    const p = await prepareInlineReturn(svc, LINES, STAFF);
    await preflightInlineReturn(p, order, STAFF, willRevert);
    return p;
  };

  it.each([
    ["RETURN_REFUND_OVER_LINE_HEADROOM", ConflictException],
    ["RETURN_CREDIT_OVER_CAP", BadRequestException],
  ])(
    "%s at the old prices: a delivered order's own save decides, any other order is refused here",
    async (code, Refusal) => {
      const svc = refusing(code, Refusal as typeof ConflictException);
      const p = await run(svc, false);
      await reserveEditReturnNumber(p);
      expect(p!.creditNoteNumber).toBe("CN-2026-0001");
      await expect(run(svc, true)).rejects.toThrow(Refusal);
    },
  );

  it("any other refusal stands", async () => {
    await expect(run(refusing("INLINE_RETURN_PACK_UNKNOWN"), false)).rejects.toThrow(
      ConflictException,
    );
  });

  it("a preview: only staff, only with a return, and no credit memo number is taken", async () => {
    const svc = refusing("INLINE_RETURN_PACK_UNKNOWN");
    const ask = { previewReturn: true };
    const p = await prepareInlineReturn(svc as any, LINES, STAFF, ask);
    await preflightInlineReturn(p, order, STAFF, false);
    await reserveEditReturnNumber(p);
    expect(svc.reserveCreditNoteNumber).not.toHaveBeenCalled();
    await expect(prepareInlineReturn(svc as any, undefined, STAFF, ask)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      prepareInlineReturn(svc as any, LINES, { ...STAFF, role: "DRIVER" }, ask),
    ).rejects.toThrow(ForbiddenException);
  });
});
