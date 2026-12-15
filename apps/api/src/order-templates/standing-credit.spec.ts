import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { StandingCredit } from "./standing-credit";

const over = () =>
  new ConflictException({
    code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
    message: "over",
    limit: 100,
    exposure: 120,
  });

/** A gate that passes and hands over a hold whose in-transaction judge answers `inTx`. */
const judged = (unattended: boolean, inTx: () => Promise<void>) =>
  StandingCredit.judge(
    { creditGate: async (_s, p) => void p.lock?.({ inTx, session: async (run) => run() }) },
    { customerId: "c1", total: 60, unattended, isStaffRole: true },
  );

describe("StandingCredit.inTx: refused in the transaction (W-2191)", () => {
  it("the unattended cron holds the order, with the figures", async () => {
    const credit = await judged(true, async () => {
      throw over();
    });
    await credit.inTx({});
    expect(credit.held).toEqual({ limit: 100, exposure: 120 });
  });

  it("an attended caller's refusal propagates as the 409", async () => {
    const credit = await judged(false, async () => {
      throw over();
    });
    await expect(credit.inTx({})).rejects.toMatchObject({ status: 409 });
    expect(credit.held).toBeUndefined();
  });

  it("an error that is not a credit refusal is never held, even on the cron", async () => {
    const credit = await judged(true, async () => {
      throw new Error("boom");
    });
    await expect(credit.inTx({})).rejects.toThrow("boom");
  });

  it("a judge that passes holds nothing", async () => {
    const inTx = jest.fn().mockResolvedValue(undefined);
    const credit = await judged(true, inTx);
    await credit.inTx({});
    expect(inTx).toHaveBeenCalledTimes(1);
    expect(credit.held).toBeUndefined();
  });
});
