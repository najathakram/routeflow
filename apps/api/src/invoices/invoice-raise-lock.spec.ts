import { assertRaiseKeyCurrent, lockRaiseCredit } from "./invoice-raise-lock";

/** W-2009: the raise's credit key, judged on the customer read inside the transaction (unit, fake tx). */
const block = { stored: "block", applied: true, mode: "block" } as any;
const watch = { stored: "watch", applied: true, mode: "watch" } as any;
const fakeTx = (creditLimit: string | null) => ({
  customer: { findFirst: jest.fn().mockResolvedValue({ creditLimit }) },
  $executeRaw: jest.fn().mockResolvedValue(1),
});

describe("lockRaiseCredit / assertRaiseKeyCurrent (W-2009)", () => {
  it("takes the lock for a draft pre-read (a stale status cannot skip it)", async () => {
    const tx = fakeTx("100.00");
    const inv = { customerId: "c1", status: "DRAFT" } as any;
    expect(await lockRaiseCredit(tx, block, "t1", inv)).toBe("c1");
    expect(tx.$executeRaw).toHaveBeenCalled();
  });

  it("with no limit takes no lock but still keys the raise, so a move to a limited customer conflicts", async () => {
    const tx = fakeTx(null);
    const key = await lockRaiseCredit(tx, block, "t1", { customerId: "c1" });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(key).toBe("c1");
    expect(() => assertRaiseKeyCurrent(key, "c2")).toThrow(); // removing the check fails this
    expect(() => assertRaiseKeyCurrent(key, "c1")).not.toThrow();
  });

  it("unset, off and watch key nothing: no lock, no conflict", async () => {
    for (const check of [undefined, false, true, watch]) {
      const tx = fakeTx("100.00");
      const key = await lockRaiseCredit(tx, check as any, "t1", { customerId: "c1" });
      expect(key).toBeNull();
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      expect(() => assertRaiseKeyCurrent(key, "c2")).not.toThrow();
    }
  });
});
